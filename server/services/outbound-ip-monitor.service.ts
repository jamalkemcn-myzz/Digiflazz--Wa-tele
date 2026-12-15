import { isIP } from 'node:net';
import { config } from '../config/env';
import { getDb } from '../database/connection';
import { logger } from '../logging/logger';
import {
  emitServiceLogToGroups,
  enqueueNotification,
  formatGroupLogTimestamp,
} from './notification.service';

export type OutboundIpSource = 'POLL' | 'DIGIFLAZZ_RC45' | 'MANUAL_DIAGNOSTIC';

export interface OutboundIpHistoryEntry {
  ip: string;
  firstSeenAt: string;
  lastSeenAt: string;
  hitCount: number;
}

export interface OutboundIpMonitorState {
  currentIp: string | null;
  previousIp: string | null;
  knownIps: OutboundIpHistoryEntry[];
  lastCheckedAt: string | null;
  lastChangedAt: string | null;
  lastError: string | null;
  changeCount: number;
}

const SETTING_KEY = 'outbound_ip_monitor_state';
const MAX_KNOWN_IPS = 25;

const IP_ECHO_ENDPOINTS = [
  'https://api.ipify.org?format=json',
  'https://checkip.amazonaws.com',
  'https://ifconfig.me/ip',
] as const;

function defaultState(): OutboundIpMonitorState {
  return {
    currentIp: null,
    previousIp: null,
    knownIps: [],
    lastCheckedAt: null,
    lastChangedAt: null,
    lastError: null,
    changeCount: 0,
  };
}

function normalizeValidIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 64);
  if (!trimmed || isIP(trimmed) === 0) return null;
  return trimmed;
}

export function getOutboundIpMonitorState(): OutboundIpMonitorState {
  try {
    const db = getDb();
    const row = db
      .prepare('SELECT setting_value FROM settings WHERE setting_key = ?')
      .get(SETTING_KEY) as { setting_value: string } | undefined;

    if (!row?.setting_value) {
      return defaultState();
    }

    const parsed = JSON.parse(row.setting_value) as Partial<OutboundIpMonitorState>;
    const knownIps: OutboundIpHistoryEntry[] = Array.isArray(parsed.knownIps)
      ? parsed.knownIps
          .filter(
            (entry): entry is OutboundIpHistoryEntry =>
              Boolean(entry) &&
              typeof entry.ip === 'string' &&
              isIP(entry.ip) !== 0 &&
              typeof entry.firstSeenAt === 'string' &&
              typeof entry.lastSeenAt === 'string'
          )
          .map((entry) => ({
            ip: entry.ip,
            firstSeenAt: entry.firstSeenAt,
            lastSeenAt: entry.lastSeenAt,
            hitCount:
              typeof entry.hitCount === 'number' && Number.isFinite(entry.hitCount) && entry.hitCount >= 1
                ? Math.floor(entry.hitCount)
                : 1,
          }))
          .slice(0, MAX_KNOWN_IPS)
      : [];

    return {
      currentIp: normalizeValidIp(parsed.currentIp),
      previousIp: normalizeValidIp(parsed.previousIp),
      knownIps,
      lastCheckedAt: typeof parsed.lastCheckedAt === 'string' ? parsed.lastCheckedAt : null,
      lastChangedAt: typeof parsed.lastChangedAt === 'string' ? parsed.lastChangedAt : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      changeCount:
        typeof parsed.changeCount === 'number' && Number.isFinite(parsed.changeCount) && parsed.changeCount >= 0
          ? Math.floor(parsed.changeCount)
          : 0,
    };
  } catch {
    return defaultState();
  }
}

function saveOutboundIpMonitorState(state: OutboundIpMonitorState, nowIso: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO settings (setting_key, setting_value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
  ).run(SETTING_KEY, JSON.stringify(state), nowIso);
}

export async function fetchPublicOutboundIp(
  customFetcher: typeof fetch = fetch
): Promise<string | null> {
  for (const endpoint of IP_ECHO_ENDPOINTS) {
    try {
      const res = await customFetcher(endpoint, {
        method: 'GET',
        headers: { Accept: 'application/json, text/plain' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) continue;

      const rawText = (await res.text()).trim();
      if (!rawText || rawText.length > 256) continue;

      if (rawText.startsWith('{')) {
        try {
          const parsed = JSON.parse(rawText) as { ip?: unknown };
          const validJsonIp = normalizeValidIp(parsed?.ip);
          if (validJsonIp) return validJsonIp;
        } catch {
          // ignore malformed JSON and try next endpoint
        }
      } else {
        const firstLine = rawText.split(/\s+/)[0];
        const validPlainIp = normalizeValidIp(firstLine);
        if (validPlainIp) return validPlainIp;
      }
    } catch {
      // try fallback IP echo endpoint
    }
  }
  return null;
}

export function extractIpFromDigiflazzRejection(message?: string | null): string | null {
  if (!message || typeof message !== 'string') return null;
  const ipv4Matches = message.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g);
  if (ipv4Matches) {
    for (const candidate of ipv4Matches) {
      if (isIP(candidate) === 4) {
        return candidate;
      }
    }
  }
  return null;
}

function resolveAdminTelegramRecipientIds(): string[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT DISTINCT ai.platform_user_id
       FROM admin_identities ai
       JOIN admins a ON a.id = ai.admin_id
       WHERE ai.platform = 'TELEGRAM'
         AND a.status = 'ACTIVE'
         AND a.role IN ('OWNER', 'ADMIN')`
    )
    .all() as Array<{ platform_user_id: string }>;

  const ids = new Set<string>();
  for (const row of rows) {
    const clean = (row.platform_user_id || '').trim();
    if (/^\d{1,30}$/.test(clean)) {
      ids.add(clean);
    }
  }

  const ownerTg = (config.auth.ownerTelegramId || '').trim();
  if (/^\d{1,30}$/.test(ownerTg)) {
    ids.add(ownerTg);
  }

  return Array.from(ids);
}

function formatKnownIpSummaryLines(knownIps: OutboundIpHistoryEntry[], activeIp: string | null): string[] {
  const display = knownIps.slice(0, 12);
  const lines = display.map((entry) => {
    const activeBadge = entry.ip === activeIp ? ' • aktif' : '';
    return `• \`${entry.ip}\` (${entry.hitCount}x${activeBadge})`;
  });
  if (knownIps.length > display.length) {
    lines.push(`• ...dan ${knownIps.length - display.length} IP lainnya`);
  }
  return lines;
}

function formatOutboundIpAlertMessage(params: {
  source: OutboundIpSource;
  observedIp: string;
  previousIp: string | null;
  isBaseline: boolean;
  wasKnownBefore: boolean;
  state: OutboundIpMonitorState;
  timestamp: string;
}): string {
  const waktu = formatGroupLogTimestamp(params.timestamp);
  let header = '🛰️ INFO IP KELUAR SERVER';
  let statusText = 'Baseline IP awal tercatat';

  if (params.source === 'DIGIFLAZZ_RC45') {
    header = '🚨 DIGIFLAZZ MENOLAK IP SERVER (RC 45)';
    statusText = params.wasKnownBefore
      ? 'IP pernah tercatat sebelumnya, namun ditolak Digiflazz'
      : 'IP BARU — belum masuk Whitelist Digiflazz';
  } else if (params.isBaseline) {
    header = '🛰️ BASELINE IP KELUAR SERVER TERDETEKSI';
    statusText = 'Pemantauan IP keluar otomatis mulai aktif';
  } else if (!params.wasKnownBefore) {
    header = '🚨 IP KELUAR SERVER BERUBAH (IP BARU)';
    statusText = 'IP BARU — belum pernah muncul sebelumnya';
  } else {
    header = '🔄 IP KELUAR SERVER BERPINDAH';
    statusText = 'Berpindah ke IP yang sudah pernah tercatat';
  }

  const lines: string[] = [
    header,
    '',
    `• IP Sekarang : \`${params.observedIp}\``,
    ...(params.previousIp && params.previousIp !== params.observedIp
      ? [`• IP Lama     : \`${params.previousIp}\``]
      : []),
    `• Status      : ${statusText}`,
    `• Pergantian  : ${params.state.changeCount}x tercatat`,
    `• Waktu       : ${waktu}`,
  ];

  if (params.state.knownIps.length > 0) {
    lines.push('', `📋 *Daftar IP Tercatat (${params.state.knownIps.length}):*`);
    lines.push(...formatKnownIpSummaryLines(params.state.knownIps, params.observedIp));
  }

  lines.push(
    '',
    '👉 Tap alamat IP di atas untuk menyalin, lalu pastikan sudah terdaftar di Digiflazz (*Atur Koneksi → API → Whitelist IP*).'
  );

  return lines.join('\n');
}

export function recordObservedOutboundIp(
  rawIp: string,
  options?: {
    source?: OutboundIpSource;
    notifyBaseline?: boolean;
    timestamp?: string;
  }
): {
  recorded: boolean;
  changed: boolean;
  isBaseline: boolean;
  wasKnownBefore: boolean;
  notifiedCount: number;
  state: OutboundIpMonitorState;
} {
  const observedIp = normalizeValidIp(rawIp);
  const currentState = getOutboundIpMonitorState();

  if (!observedIp) {
    return {
      recorded: false,
      changed: false,
      isBaseline: false,
      wasKnownBefore: false,
      notifiedCount: 0,
      state: currentState,
    };
  }

  const nowIso = options?.timestamp || new Date().toISOString();
  const source: OutboundIpSource = options?.source ?? 'POLL';
  const previousIp = currentState.currentIp;
  const isBaseline = previousIp === null;
  const changed = previousIp !== null && previousIp !== observedIp;

  const existingIdx = currentState.knownIps.findIndex((e) => e.ip === observedIp);
  const wasKnownBefore = existingIdx >= 0;

  let nextKnownIps: OutboundIpHistoryEntry[];
  if (wasKnownBefore) {
    const existing = currentState.knownIps[existingIdx];
    const updatedEntry: OutboundIpHistoryEntry = {
      ip: existing.ip,
      firstSeenAt: existing.firstSeenAt,
      lastSeenAt: nowIso,
      hitCount: existing.hitCount + 1,
    };
    nextKnownIps = [
      updatedEntry,
      ...currentState.knownIps.filter((_, idx) => idx !== existingIdx),
    ].slice(0, MAX_KNOWN_IPS);
  } else {
    nextKnownIps = [
      {
        ip: observedIp,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        hitCount: 1,
      },
      ...currentState.knownIps,
    ].slice(0, MAX_KNOWN_IPS);
  }

  const nextState: OutboundIpMonitorState = {
    currentIp: observedIp,
    previousIp: changed ? previousIp : currentState.previousIp,
    knownIps: nextKnownIps,
    lastCheckedAt: nowIso,
    lastChangedAt: changed || isBaseline ? nowIso : currentState.lastChangedAt,
    lastError: null,
    changeCount: changed ? currentState.changeCount + 1 : currentState.changeCount,
  };

  saveOutboundIpMonitorState(nextState, nowIso);

  const shouldNotify =
    changed ||
    (isBaseline && Boolean(options?.notifyBaseline)) ||
    (source === 'DIGIFLAZZ_RC45' && !wasKnownBefore);

  let notifiedCount = 0;

  if (shouldNotify) {
    const summaryParts = [
      `IP Baru: ${observedIp}`,
      ...(previousIp && previousIp !== observedIp ? [`IP Lama: ${previousIp}`] : []),
      `Sumber: ${source}`,
      `Status: ${wasKnownBefore ? 'IP tercatat sebelumnya' : 'IP BARU'}`,
      `Total IP: ${nextState.knownIps.length}`,
    ];

    emitServiceLogToGroups(
      `ipmon-${source.toLowerCase()}-${observedIp}-${Date.now()}`,
      changed
        ? 'Perubahan IP Keluar Server'
        : source === 'DIGIFLAZZ_RC45'
          ? 'Penolakan IP Digiflazz (RC 45)'
          : 'Baseline IP Keluar Server',
      summaryParts.join(' | ')
    );

    const alertText = formatOutboundIpAlertMessage({
      source,
      observedIp,
      previousIp,
      isBaseline,
      wasKnownBefore,
      state: nextState,
      timestamp: nowIso,
    });

    const recipientIds = resolveAdminTelegramRecipientIds();
    const dedupeBucket = `${source}-${observedIp}-${nextState.changeCount}`;
    for (const tgId of recipientIds) {
      enqueueNotification({
        dedupeKey: `ip-alert-tg-${dedupeBucket}-${tgId}`,
        platform: 'TELEGRAM',
        recipientId: tgId,
        messageType: 'OUTBOUND_IP_ALERT',
        payload: { text: alertText },
        urgent: true,
      });
      notifiedCount++;
    }

    logger.warn('Outbound server IP change/alert recorded', {
      service: 'outbound-ip-monitor',
      details: {
        source,
        observedIp,
        previousIp,
        wasKnownBefore,
        notifiedCount,
        totalKnownIps: nextState.knownIps.length,
      },
    });
  }

  return {
    recorded: true,
    changed,
    isBaseline,
    wasKnownBefore,
    notifiedCount,
    state: nextState,
  };
}

export async function checkOutboundIpChange(options?: {
  fetcher?: typeof fetch;
  source?: OutboundIpSource;
  notifyBaseline?: boolean;
}): Promise<{
  ok: boolean;
  ip: string | null;
  changed: boolean;
  isBaseline: boolean;
  notifiedCount: number;
  state: OutboundIpMonitorState;
  error?: string;
}> {
  const nowIso = new Date().toISOString();
  const ip = await fetchPublicOutboundIp(options?.fetcher);

  if (!ip) {
    const prev = getOutboundIpMonitorState();
    const nextState: OutboundIpMonitorState = {
      ...prev,
      lastCheckedAt: nowIso,
      lastError: 'Gagal mendeteksi IP keluar publik',
    };
    try {
      saveOutboundIpMonitorState(nextState, nowIso);
    } catch {
      // ignore persistence error in degraded state
    }
    return {
      ok: false,
      ip: null,
      changed: false,
      isBaseline: false,
      notifiedCount: 0,
      state: nextState,
      error: nextState.lastError ?? undefined,
    };
  }

  const res = recordObservedOutboundIp(ip, {
    source: options?.source ?? 'POLL',
    notifyBaseline: options?.notifyBaseline,
    timestamp: nowIso,
  });

  return {
    ok: true,
    ip,
    changed: res.changed,
    isBaseline: res.isBaseline,
    notifiedCount: res.notifiedCount,
    state: res.state,
  };
}

export function reportDigiflazzIpRejection(rc?: string, message?: string | null): void {
  if (String(rc || '').trim() !== '45') return;
  const rejectedIp = extractIpFromDigiflazzRejection(message);
  if (!rejectedIp) return;
  try {
    recordObservedOutboundIp(rejectedIp, { source: 'DIGIFLAZZ_RC45' });
  } catch {
    // Never fail Digiflazz error parsing if monitor persistence throws
  }
}

export function formatOutboundIpStatusReport(
  state: OutboundIpMonitorState = getOutboundIpMonitorState()
): string {
  const checked = state.lastCheckedAt ? formatGroupLogTimestamp(state.lastCheckedAt) : '-';
  const changedAt = state.lastChangedAt ? formatGroupLogTimestamp(state.lastChangedAt) : '-';

  const lines: string[] = [
    '🌐 *MONITOR IP KELUAR SERVER*',
    '',
    `• Status Monitor : ${config.scheduler.outboundIpMonitorEnabled ? '🟢 AKTIF' : '🟡 NONAKTIF'} (tiap ${config.scheduler.outboundIpCheckIntervalSeconds} detik)`,
    `• IP Aktif Kini  : ${state.currentIp ? `\`${state.currentIp}\`` : '_belum terdeteksi_'}`,
    `• IP Sebelumnya  : ${state.previousIp ? `\`${state.previousIp}\`` : '-'}`,
    `• Total Ganti IP : ${state.changeCount}x`,
    `• Ubah Terakhir  : ${changedAt}`,
    `• Cek Terakhir   : ${checked}`,
  ];

  if (state.knownIps.length > 0) {
    lines.push('', `📋 *Riwayat Semua IP Tercatat (${state.knownIps.length}):*`);
    lines.push(...formatKnownIpSummaryLines(state.knownIps, state.currentIp));
  }

  lines.push('', '💡 Tap IP di atas untuk menyalin dan daftarkan di Whitelist IP Digiflazz.');
  return lines.join('\n');
}
