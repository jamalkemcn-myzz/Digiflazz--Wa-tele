import { spawn } from 'node:child_process';
import path from 'node:path';

// ── Types (also stored as lightweight JSON renderSpec inside notification_jobs) ──

export type InfoCardVariant =
  | 'MAINTENANCE_ON'
  | 'MAINTENANCE_OFF'
  | 'PRODUCT_ADDED'
  | 'PRODUCT_RESTORED'
  | 'PRODUCT_UNAVAILABLE'
  | 'CATALOG_UPDATE'
  | 'COUPON_RELEASED'
  | 'TEST_INFO';

export interface InfoCardRow {
  label: string;
  value: string;
  tone?: 'default' | 'good' | 'warn' | 'muted';
}

export interface InfoCardSpec {
  type: 'INFO_CARD';
  variant: InfoCardVariant;
  shopName?: string;
  badgeText: string;
  title: string;
  subtitle: string;
  rows: InfoCardRow[];
  extraNote?: string;
  timestamp: string;
  botHandle: string;
}

export interface PricelistCardItem {
  name: string;
  sellingPrice: number;
}

export interface PricelistCardSpec {
  type: 'PRICELIST_CARD';
  shopName?: string;
  categoryName: string;
  brandName: string;
  seriesName?: string;
  subLabel?: string;
  page: number;
  totalPages: number;
  items: PricelistCardItem[];
  timestamp: string;
  dateShort: string;
  botHandle: string;
}

export interface PricelistIndexCategory {
  name: string;
  productCount: number;
  brandCount: number;
  seriesCount?: number;
}

export interface PricelistIndexCardSpec {
  type: 'PRICELIST_INDEX_CARD';
  shopName?: string;
  totalProducts: number;
  categories: PricelistIndexCategory[];
  timestamp: string;
  dateShort: string;
  botHandle: string;
}

export interface PriceChangeCardItem {
  name: string;
  categoryName?: string | null;
  brand?: string | null;
  oldPrice: number;
  newPrice: number;
}

export interface PriceChangesCardSpec {
  type: 'PRICE_CHANGES_CARD';
  shopName?: string;
  totalChanges: number;
  page: number;
  totalPages: number;
  items: PriceChangeCardItem[];
  timestamp: string;
  timeShort: string;
  botHandle: string;
}

export type ChannelRenderSpec =
  | InfoCardSpec
  | PricelistCardSpec
  | PricelistIndexCardSpec
  | PriceChangesCardSpec;

// ── Isolated Ephemeral Child-Process Runner ──
// IMPORTANT: The main server process NEVER imports satori or @resvg/resvg-js!
// Each card spawns a short-lived worker process that renders the PNG and exits,
// guaranteeing 100% native/WASM memory reclamation by the OS immediately after render.

let renderQueue: Promise<unknown> = Promise.resolve();

function spawnCardWorker(spec: ChannelRenderSpec, timeoutMs = 25_000): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const repoRoot = process.cwd();
    const workerScript = path.join(repoRoot, 'server/services/channel-card-worker.ts');
    const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');

    const child = spawn(process.execPath, [tsxCli, workerScript], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`Card render worker timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const errMsg = Buffer.concat(stderrChunks).toString('utf8').trim() || `exit code ${code}`;
        reject(new Error(`Card render worker failed: ${errMsg}`));
        return;
      }
      const png = Buffer.concat(stdoutChunks);
      if (png.length < 100 || png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) {
        reject(new Error('Card render worker produced invalid PNG output'));
        return;
      }
      resolve(png);
    });

    child.stdin.write(JSON.stringify(spec));
    child.stdin.end();
  });
}

export function renderChannelCardPng(spec: ChannelRenderSpec): Promise<Buffer> {
  // Serialize worker executions so bursts never spike RAM/CPU with parallel workers.
  const task = renderQueue.then(
    () => spawnCardWorker(spec),
    () => spawnCardWorker(spec)
  );
  renderQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}
