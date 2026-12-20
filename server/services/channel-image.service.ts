import fs from 'node:fs';
import path from 'node:path';
import satori, { type Font } from 'satori';
import { Resvg } from '@resvg/resvg-js';
import { config } from '../config/env';

// ── Types (also stored as lightweight JSON renderSpec inside notification_jobs) ──

export type InfoCardVariant =
  | 'MAINTENANCE_ON'
  | 'MAINTENANCE_OFF'
  | 'PRODUCT_ADDED'
  | 'PRODUCT_RESTORED'
  | 'PRODUCT_UNAVAILABLE'
  | 'CATALOG_UPDATE'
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
  sku?: string;
  sellingPrice: number;
}

export interface PricelistCardSpec {
  type: 'PRICELIST_CARD';
  shopName?: string;
  categoryName: string;
  brandName: string;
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

// ── Dark Slate Palette (harmonized directly with official Pulsa Sync logo #13182C) ──

const PALETTE = {
  canvas: '#13182C',      // Exact match to official logo background
  card: '#181F36',        // Clean elevated surface
  rowAlt: '#1C2440',      // Subtle alternating table row
  border: '#263152',      // Crisp hairline border
  borderSoft: '#1F2947',  // Subtle divider between rows
  textPrimary: '#F8FAFC',
  textSecondary: '#94A3B8',
  textMuted: '#64748B',
  brandBlue: '#2E76EC',   // Dominant left arrow hue in official logo
  brandViolet: '#8359D9', // Dominant right arrow hue in official logo (sparingly)
  teal: '#14B8A6',
  tealBg: '#0F2A2D',
  tealText: '#5EEAD4',
  blueBg: '#162749',
  blueText: '#93C5FD',
  amber: '#F59E0B',
  amberBg: '#2D2414',
  amberText: '#FCD34D',
  slateBg: '#202940',
  slateText: '#CBD5E1',
  emerald: '#10B981',
  emeraldBg: '#0F2922',
  emeraldText: '#6EE7B7',
} as const;

// ── Minimal Satori VNode Helper (no JSX required in server .ts) ──

type SatoriChild = SatoriNode | string | null | undefined | false;
interface SatoriNode {
  type: string;
  props: Record<string, unknown>;
}

function h(
  type: string,
  style: Record<string, string | number | undefined>,
  children?: SatoriChild | SatoriChild[],
  extraProps?: Record<string, unknown>
): SatoriNode {
  const flatChildren = Array.isArray(children)
    ? children.filter((c): c is SatoriNode | string => c !== null && c !== undefined && c !== false)
    : children !== null && children !== undefined && children !== false
      ? children
      : undefined;

  return {
    type,
    props: {
      ...(extraProps || {}),
      style,
      ...(flatChildren !== undefined ? { children: flatChildren } : {}),
    },
  };
}

function formatRp(amount: number): string {
  return `Rp${Math.round(amount).toLocaleString('id-ID')}`;
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

// ── Cached Local Assets (Fonts + Official Pulsa Sync Logo) ──

let cachedFonts: Font[] | null = null;
let cachedLogoDataUri: string | null = null;

function resolveRepoRoot(): string {
  return process.cwd();
}

function loadFonts(): Font[] {
  if (cachedFonts) return cachedFonts;
  const root = resolveRepoRoot();
  const readFont = (rel: string): Buffer => fs.readFileSync(path.join(root, rel));

  cachedFonts = [
    {
      name: 'Plus Jakarta Sans',
      data: readFont('node_modules/@fontsource/plus-jakarta-sans/files/plus-jakarta-sans-latin-400-normal.woff'),
      weight: 400,
      style: 'normal',
    },
    {
      name: 'Plus Jakarta Sans',
      data: readFont('node_modules/@fontsource/plus-jakarta-sans/files/plus-jakarta-sans-latin-500-normal.woff'),
      weight: 500,
      style: 'normal',
    },
    {
      name: 'Plus Jakarta Sans',
      data: readFont('node_modules/@fontsource/plus-jakarta-sans/files/plus-jakarta-sans-latin-600-normal.woff'),
      weight: 600,
      style: 'normal',
    },
    {
      name: 'Plus Jakarta Sans',
      data: readFont('node_modules/@fontsource/plus-jakarta-sans/files/plus-jakarta-sans-latin-700-normal.woff'),
      weight: 700,
      style: 'normal',
    },
    {
      name: 'JetBrains Mono',
      data: readFont('node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff'),
      weight: 500,
      style: 'normal',
    },
    {
      name: 'JetBrains Mono',
      data: readFont('node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-600-normal.woff'),
      weight: 600,
      style: 'normal',
    },
    {
      name: 'JetBrains Mono',
      data: readFont('node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-700-normal.woff'),
      weight: 700,
      style: 'normal',
    },
  ];
  return cachedFonts;
}

function loadOfficialLogoDataUri(): string | null {
  if (cachedLogoDataUri !== null) return cachedLogoDataUri || null;
  const root = resolveRepoRoot();
  const candidates = [
    path.join(root, 'server/assets/pulsa-sync-logo.png'),
    path.join(root, 'public/assets/aistudio/Screenshot_2026_1220_150903_da73fb0f.png'),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const b64 = fs.readFileSync(file).toString('base64');
        cachedLogoDataUri = `data:image/png;base64,${b64}`;
        return cachedLogoDataUri;
      }
    } catch {
      // Try next candidate
    }
  }
  cachedLogoDataUri = '';
  return null;
}

function renderBrandHeader(shopName: string, rightSlot: SatoriNode): SatoriNode {
  const logoSrc = loadOfficialLogoDataUri();
  return h(
    'div',
    {
      display: 'flex',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      width: '100%',
    },
    [
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          gap: 16,
        },
        [
          logoSrc
            ? h('img', { width: 56, height: 56, borderRadius: 12, objectFit: 'contain' }, undefined, {
                src: logoSrc,
                width: 56,
                height: 56,
              })
            : null,
          h(
            'div',
            { display: 'flex', flexDirection: 'column', gap: 2 },
            [
              h(
                'div',
                {
                  display: 'flex',
                  fontSize: 26,
                  fontWeight: 700,
                  color: PALETTE.textPrimary,
                  letterSpacing: '-0.02em',
                },
                shopName
              ),
              h(
                'div',
                {
                  display: 'flex',
                  fontSize: 15,
                  fontWeight: 500,
                  color: PALETTE.textMuted,
                  letterSpacing: '0.02em',
                },
                'Layanan Digital Otomatis'
              ),
            ]
          ),
        ]
      ),
      rightSlot,
    ]
  );
}

function renderArrowSvg(): SatoriNode {
  return {
    type: 'svg',
    props: {
      width: 16,
      height: 16,
      viewBox: '0 0 16 16',
      fill: 'none',
      style: { display: 'flex' },
      children: [
        {
          type: 'path',
          props: {
            d: 'M3 8H13M13 8L9 4M13 8L9 12',
            stroke: PALETTE.textMuted,
            'stroke-width': 1.8,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          },
        },
      ],
    },
  };
}

function renderFooter(leftText: string, botHandle: string): SatoriNode {
  return h(
    'div',
    {
      display: 'flex',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      width: '100%',
      paddingTop: 20,
      borderTop: `1px solid ${PALETTE.border}`,
    },
    [
      h(
        'div',
        {
          display: 'flex',
          fontSize: 18,
          fontWeight: 500,
          color: PALETTE.textMuted,
        },
        leftText
      ),
      h(
        'div',
        {
          display: 'flex',
          fontFamily: 'JetBrains Mono',
          fontSize: 19,
          fontWeight: 600,
          color: PALETTE.blueText,
        },
        botHandle
      ),
    ]
  );
}

function getInfoVariantTheme(variant: InfoCardVariant): {
  accentBar: string;
  badgeBg: string;
  badgeText: string;
  badgeBorder: string;
} {
  switch (variant) {
    case 'MAINTENANCE_ON':
      return {
        accentBar: PALETTE.amber,
        badgeBg: PALETTE.amberBg,
        badgeText: PALETTE.amberText,
        badgeBorder: '#574118',
      };
    case 'MAINTENANCE_OFF':
    case 'PRODUCT_RESTORED':
      return {
        accentBar: PALETTE.teal,
        badgeBg: PALETTE.tealBg,
        badgeText: PALETTE.tealText,
        badgeBorder: '#164B4A',
      };
    case 'PRODUCT_UNAVAILABLE':
      return {
        accentBar: PALETTE.textMuted,
        badgeBg: PALETTE.slateBg,
        badgeText: PALETTE.slateText,
        badgeBorder: '#33415C',
      };
    case 'PRODUCT_ADDED':
    case 'CATALOG_UPDATE':
    case 'TEST_INFO':
    default:
      return {
        accentBar: PALETTE.brandBlue,
        badgeBg: PALETTE.blueBg,
        badgeText: PALETTE.blueText,
        badgeBorder: '#24417A',
      };
  }
}

function resolveRowValueColor(tone?: InfoCardRow['tone']): string {
  switch (tone) {
    case 'good':
      return PALETTE.tealText;
    case 'warn':
      return PALETTE.amberText;
    case 'muted':
      return PALETTE.textSecondary;
    default:
      return PALETTE.textPrimary;
  }
}

// ── 1. Info Channel Card (1080 × 700, or dynamic up to 840 when showing more rows) ──

function buildInfoCardTree(spec: InfoCardSpec): { node: SatoriNode; width: number; height: number } {
  const shopName = spec.shopName || config.shopName || 'Pulsa Sync';
  const theme = getInfoVariantTheme(spec.variant);
  const shownRows = spec.rows.slice(0, 6);
  const width = 1080;
  const height = 430 + shownRows.length * 64 + (spec.extraNote ? 48 : 0);

  const badge = h(
    'div',
    {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '8px 18px',
      borderRadius: 8,
      backgroundColor: theme.badgeBg,
      border: `1px solid ${theme.badgeBorder}`,
      fontSize: 15,
      fontWeight: 700,
      letterSpacing: '0.06em',
      color: theme.badgeText,
    },
    spec.badgeText.toUpperCase()
  );

  const node = h(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      width: '100%',
      height: '100%',
      backgroundColor: PALETTE.canvas,
      padding: 36,
      fontFamily: 'Plus Jakarta Sans',
    },
    [
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          width: width - 72,
          height: height - 72,
          backgroundColor: PALETTE.card,
          border: `1px solid ${PALETTE.border}`,
          borderRadius: 20,
          overflow: 'hidden',
        },
        [
          // Crisp solid accent bar (zero glow/gradient)
          h('div', {
            display: 'flex',
            width: '100%',
            height: 6,
            backgroundColor: theme.accentBar,
          }),
          h(
            'div',
            {
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              flex: 1,
              boxSizing: 'border-box',
              padding: '34px 44px 30px 44px',
            },
            [
              h('div', { display: 'flex', flexDirection: 'column', width: '100%' }, [
                renderBrandHeader(shopName, badge),
                h(
                  'div',
                  { display: 'flex', flexDirection: 'column', gap: 10, marginTop: 28, width: '100%' },
                  [
                    h(
                      'div',
                      {
                        display: 'flex',
                        fontSize: 40,
                        fontWeight: 700,
                        color: PALETTE.textPrimary,
                        letterSpacing: '-0.02em',
                        lineHeight: 1.15,
                      },
                      truncateText(spec.title, 46)
                    ),
                    h(
                      'div',
                      {
                        display: 'flex',
                        fontSize: 22,
                        fontWeight: 400,
                        color: PALETTE.textSecondary,
                        lineHeight: 1.35,
                      },
                      truncateText(spec.subtitle, 84)
                    ),
                  ]
                ),
                shownRows.length > 0
                  ? h(
                      'div',
                      {
                        display: 'flex',
                        flexDirection: 'column',
                        width: '100%',
                        marginTop: 26,
                        borderRadius: 12,
                        border: `1px solid ${PALETTE.border}`,
                        backgroundColor: PALETTE.canvas,
                        overflow: 'hidden',
                      },
                      shownRows.map((row, idx) =>
                        h(
                          'div',
                          {
                            display: 'flex',
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            boxSizing: 'border-box',
                            padding: '15px 24px',
                            backgroundColor: idx % 2 === 1 ? PALETTE.rowAlt : PALETTE.canvas,
                            borderTop: idx > 0 ? `1px solid ${PALETTE.borderSoft}` : undefined,
                            gap: 20,
                          },
                          [
                            h(
                              'div',
                              {
                                display: 'flex',
                                fontSize: 20,
                                fontWeight: 500,
                                color: PALETTE.textSecondary,
                              },
                              truncateText(row.label, 42)
                            ),
                            h(
                              'div',
                              {
                                display: 'flex',
                                fontFamily: /^Rp\d/.test(row.value) ? 'JetBrains Mono' : 'Plus Jakarta Sans',
                                fontSize: 20,
                                fontWeight: 600,
                                color: resolveRowValueColor(row.tone),
                              },
                              truncateText(row.value, 32)
                            ),
                          ]
                        )
                      )
                    )
                  : null,
                spec.extraNote
                  ? h(
                      'div',
                      {
                        display: 'flex',
                        marginTop: 18,
                        fontSize: 17,
                        fontWeight: 500,
                        color: PALETTE.textMuted,
                      },
                      truncateText(spec.extraNote, 76)
                    )
                  : null,
              ]),
              renderFooter(spec.timestamp, spec.botHandle),
            ]
          ),
        ]
      ),
    ]
  );

  return { node, width, height };
}

// ── 2. Price List Card per Category & Brand (1080 × 1350, max 14 rows) ──

function buildPricelistCardTree(spec: PricelistCardSpec): { node: SatoriNode; width: number; height: number } {
  const shopName = spec.shopName || config.shopName || 'Pulsa Sync';
  const items = spec.items.slice(0, 14);
  const width = 1080;
  const rowStep = items.length > 10 ? 70 : 76;
  const height = 430 + items.length * rowStep + (spec.subLabel ? 26 : 0);

  const dateBadge = h(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-end',
      gap: 2,
    },
    [
      h(
        'div',
        {
          display: 'flex',
          fontSize: 14,
          fontWeight: 600,
          letterSpacing: '0.08em',
          color: PALETTE.textMuted,
        },
        'DAFTAR HARGA'
      ),
      h(
        'div',
        {
          display: 'flex',
          fontFamily: 'JetBrains Mono',
          fontSize: 18,
          fontWeight: 600,
          color: PALETTE.textSecondary,
        },
        spec.dateShort
      ),
    ]
  );

  const node = h(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      width: '100%',
      height: '100%',
      backgroundColor: PALETTE.canvas,
      padding: 36,
      fontFamily: 'Plus Jakarta Sans',
    },
    [
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          width: width - 72,
          height: height - 72,
          backgroundColor: PALETTE.card,
          border: `1px solid ${PALETTE.border}`,
          borderRadius: 22,
          overflow: 'hidden',
        },
        [
          h('div', {
            display: 'flex',
            width: '100%',
            height: 6,
            backgroundColor: PALETTE.brandBlue,
          }),
          h(
            'div',
            {
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              flex: 1,
              boxSizing: 'border-box',
              padding: '34px 44px 30px 44px',
            },
            [
              h('div', { display: 'flex', flexDirection: 'column', width: '100%' }, [
                renderBrandHeader(shopName, dateBadge),
                // Category Eyebrow + Brand Title + Page pill
                h(
                  'div',
                  {
                    display: 'flex',
                    flexDirection: 'row',
                    alignItems: 'flex-end',
                    justifyContent: 'space-between',
                    width: '100%',
                    marginTop: 26,
                    paddingBottom: 18,
                    borderBottom: `1px solid ${PALETTE.border}`,
                  },
                  [
                    h('div', { display: 'flex', flexDirection: 'column', gap: 4 }, [
                      h(
                        'div',
                        {
                          display: 'flex',
                          fontSize: 15,
                          fontWeight: 700,
                          letterSpacing: '0.08em',
                          color: PALETTE.blueText,
                        },
                        spec.categoryName.toUpperCase()
                      ),
                      h(
                        'div',
                        {
                          display: 'flex',
                          fontSize: 38,
                          fontWeight: 700,
                          color: PALETTE.textPrimary,
                          letterSpacing: '-0.02em',
                        },
                        truncateText(spec.brandName, 26)
                      ),
                      spec.subLabel
                        ? h(
                            'div',
                            {
                              display: 'flex',
                              fontSize: 17,
                              fontWeight: 500,
                              color: PALETTE.textSecondary,
                            },
                            truncateText(spec.subLabel, 40)
                          )
                        : null,
                    ]),
                    h(
                      'div',
                      {
                        display: 'flex',
                        padding: '6px 14px',
                        borderRadius: 8,
                        backgroundColor: PALETTE.canvas,
                        border: `1px solid ${PALETTE.border}`,
                        fontFamily: 'JetBrains Mono',
                        fontSize: 17,
                        fontWeight: 600,
                        color: PALETTE.textSecondary,
                      },
                      `${spec.page} / ${spec.totalPages}`
                    ),
                  ]
                ),
                // Table header
                h(
                  'div',
                  {
                    display: 'flex',
                    flexDirection: 'row',
                    justifyContent: 'space-between',
                    boxSizing: 'border-box',
                    padding: '14px 22px 10px 22px',
                    fontSize: 14,
                    fontWeight: 700,
                    letterSpacing: '0.08em',
                    color: PALETTE.textMuted,
                  },
                  [h('div', { display: 'flex' }, 'PRODUK'), h('div', { display: 'flex' }, 'HARGA')]
                ),
                // Table rows
                h(
                  'div',
                  {
                    display: 'flex',
                    flexDirection: 'column',
                    width: '100%',
                    borderRadius: 12,
                    border: `1px solid ${PALETTE.border}`,
                    overflow: 'hidden',
                  },
                  items.map((item, idx) =>
                    h(
                      'div',
                      {
                        display: 'flex',
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        boxSizing: 'border-box',
                        padding: items.length > 10 ? '12px 22px' : '15px 22px',
                        backgroundColor: idx % 2 === 1 ? PALETTE.rowAlt : PALETTE.canvas,
                        borderTop: idx > 0 ? `1px solid ${PALETTE.borderSoft}` : undefined,
                        gap: 16,
                      },
                      [
                        h('div', { display: 'flex', flexDirection: 'column', gap: 2, maxWidth: '72%' }, [
                          h(
                            'div',
                            {
                              display: 'flex',
                              fontSize: items.length > 10 ? 21 : 23,
                              fontWeight: 600,
                              color: PALETTE.textPrimary,
                            },
                            truncateText(item.name, 42)
                          ),
                          item.sku
                            ? h(
                                'div',
                                {
                                  display: 'flex',
                                  fontFamily: 'JetBrains Mono',
                                  fontSize: 13,
                                  fontWeight: 500,
                                  color: PALETTE.textMuted,
                                },
                                item.sku
                              )
                            : null,
                        ]),
                        h(
                          'div',
                          {
                            display: 'flex',
                            fontFamily: 'JetBrains Mono',
                            fontSize: items.length > 10 ? 22 : 24,
                            fontWeight: 700,
                            color: PALETTE.textPrimary,
                          },
                          formatRp(item.sellingPrice)
                        ),
                      ]
                    )
                  )
                ),
              ]),
              renderFooter('Harga dapat berubah sewaktu-waktu', spec.botHandle),
            ]
          ),
        ]
      ),
    ]
  );

  return { node, width, height };
}

// ── 3. Daily Price List Index Card (1080 × dynamic) ──

function buildPricelistIndexCardTree(spec: PricelistIndexCardSpec): {
  node: SatoriNode;
  width: number;
  height: number;
} {
  const shopName = spec.shopName || config.shopName || 'Pulsa Sync';
  const cats = spec.categories.slice(0, 10);
  const width = 1080;
  const rowsCount = Math.ceil(cats.length / 2);
  const height = Math.max(660, 420 + rowsCount * 92);

  const badge = h(
    'div',
    {
      display: 'flex',
      padding: '8px 18px',
      borderRadius: 8,
      backgroundColor: PALETTE.blueBg,
      border: '1px solid #24417A',
      fontFamily: 'JetBrains Mono',
      fontSize: 16,
      fontWeight: 600,
      color: PALETTE.blueText,
    },
    spec.dateShort
  );

  // Build 2-column rows manually for Satori flexbox
  const pairRows: PricelistIndexCategory[][] = [];
  for (let i = 0; i < cats.length; i += 2) {
    pairRows.push(cats.slice(i, i + 2));
  }

  const node = h(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      width: '100%',
      height: '100%',
      backgroundColor: PALETTE.canvas,
      padding: 36,
      fontFamily: 'Plus Jakarta Sans',
    },
    [
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          width: width - 72,
          height: height - 72,
          backgroundColor: PALETTE.card,
          border: `1px solid ${PALETTE.border}`,
          borderRadius: 20,
          overflow: 'hidden',
        },
        [
          h('div', {
            display: 'flex',
            width: '100%',
            height: 6,
            backgroundColor: PALETTE.brandBlue,
          }),
          h(
            'div',
            {
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              flex: 1,
              boxSizing: 'border-box',
              padding: '34px 44px 30px 44px',
            },
            [
              h('div', { display: 'flex', flexDirection: 'column', width: '100%' }, [
                renderBrandHeader(shopName, badge),
                h(
                  'div',
                  {
                    display: 'flex',
                    flexDirection: 'row',
                    alignItems: 'flex-end',
                    justifyContent: 'space-between',
                    width: '100%',
                    marginTop: 28,
                    marginBottom: 22,
                  },
                  [
                    h('div', { display: 'flex', flexDirection: 'column', gap: 6 }, [
                      h(
                        'div',
                        {
                          display: 'flex',
                          fontSize: 40,
                          fontWeight: 700,
                          color: PALETTE.textPrimary,
                          letterSpacing: '-0.02em',
                        },
                        'Daftar Harga Terbaru'
                      ),
                      h(
                        'div',
                        {
                          display: 'flex',
                          fontSize: 20,
                          fontWeight: 400,
                          color: PALETTE.textSecondary,
                        },
                        'Ringkasan kategori aktif yang tersedia hari ini'
                      ),
                    ]),
                    h(
                      'div',
                      { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 },
                      [
                        h(
                          'div',
                          {
                            display: 'flex',
                            fontFamily: 'JetBrains Mono',
                            fontSize: 36,
                            fontWeight: 700,
                            color: PALETTE.textPrimary,
                          },
                          String(spec.totalProducts)
                        ),
                        h(
                          'div',
                          {
                            display: 'flex',
                            fontSize: 15,
                            fontWeight: 500,
                            color: PALETTE.textMuted,
                          },
                          'Produk aktif'
                        ),
                      ]
                    ),
                  ]
                ),
                h(
                  'div',
                  { display: 'flex', flexDirection: 'column', gap: 14, width: '100%' },
                  pairRows.map((pair) =>
                    h(
                      'div',
                      { display: 'flex', flexDirection: 'row', gap: 14, width: '100%' },
                      [
                        ...pair.map((cat) =>
                          h(
                            'div',
                            {
                              display: 'flex',
                              flexDirection: 'row',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              flex: 1,
                              padding: '18px 22px',
                              borderRadius: 12,
                              backgroundColor: PALETTE.canvas,
                              border: `1px solid ${PALETTE.border}`,
                            },
                            [
                              h('div', { display: 'flex', flexDirection: 'column', gap: 2 }, [
                                h(
                                  'div',
                                  {
                                    display: 'flex',
                                    fontSize: 22,
                                    fontWeight: 600,
                                    color: PALETTE.textPrimary,
                                  },
                                  truncateText(cat.name, 20)
                                ),
                                h(
                                  'div',
                                  {
                                    display: 'flex',
                                    fontSize: 15,
                                    fontWeight: 500,
                                    color: PALETTE.textMuted,
                                  },
                                  `${cat.brandCount} operator/brand`
                                ),
                              ]),
                              h(
                                'div',
                                {
                                  display: 'flex',
                                  fontFamily: 'JetBrains Mono',
                                  fontSize: 22,
                                  fontWeight: 700,
                                  color: PALETTE.blueText,
                                },
                                String(cat.productCount)
                              ),
                            ]
                          )
                        ),
                        pair.length === 1
                          ? h('div', { display: 'flex', flex: 1 })
                          : null,
                      ]
                    )
                  )
                ),
              ]),
              renderFooter(`Update ${spec.timestamp}`, spec.botHandle),
            ]
          ),
        ]
      ),
    ]
  );

  return { node, width, height };
}

// ── 4. Real-Time Price Changes Card (1080 × dynamic) ──

function buildPriceChangesCardTree(spec: PriceChangesCardSpec): {
  node: SatoriNode;
  width: number;
  height: number;
} {
  const shopName = spec.shopName || config.shopName || 'Pulsa Sync';
  const items = spec.items.slice(0, 10);
  const drops = items.filter((i) => i.newPrice < i.oldPrice);
  const rises = items.filter((i) => i.newPrice > i.oldPrice);
  const width = 1080;
  const sectionsHeight =
    (drops.length > 0 ? 44 + drops.length * 80 : 0) +
    (rises.length > 0 ? 44 + rises.length * 80 : 0) +
    (drops.length > 0 && rises.length > 0 ? 22 : 0);
  const height = Math.max(660, 420 + sectionsHeight);

  const badge = h(
    'div',
    {
      display: 'flex',
      padding: '8px 16px',
      borderRadius: 8,
      backgroundColor: PALETTE.slateBg,
      border: '1px solid #33415C',
      fontFamily: 'JetBrains Mono',
      fontSize: 16,
      fontWeight: 600,
      color: PALETTE.slateText,
    },
    `${spec.timeShort}${spec.totalPages > 1 ? ` · ${spec.page}/${spec.totalPages}` : ''}`
  );

  const renderSection = (
    heading: string,
    list: PriceChangeCardItem[],
    isDrop: boolean
  ): SatoriNode =>
    h(
      'div',
      { display: 'flex', flexDirection: 'column', width: '100%', gap: 10 },
      [
        h(
          'div',
          {
            display: 'flex',
            fontSize: 15,
            fontWeight: 700,
            letterSpacing: '0.08em',
            color: isDrop ? PALETTE.emeraldText : PALETTE.amberText,
          },
          heading
        ),
        h(
          'div',
          {
            display: 'flex',
            flexDirection: 'column',
            width: '100%',
            borderRadius: 12,
            border: `1px solid ${PALETTE.border}`,
            overflow: 'hidden',
          },
          list.map((item, idx) => {
            const diff = item.newPrice - item.oldPrice;
            const deltaLabel = `${diff < 0 ? '-' : '+'}${formatRp(Math.abs(diff))}`;
            const metaParts = [item.categoryName, item.brand].filter(Boolean);
            return h(
              'div',
              {
                display: 'flex',
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                boxSizing: 'border-box',
                padding: '15px 20px',
                backgroundColor: idx % 2 === 1 ? PALETTE.rowAlt : PALETTE.canvas,
                borderTop: idx > 0 ? `1px solid ${PALETTE.borderSoft}` : undefined,
                gap: 16,
              },
              [
                h('div', { display: 'flex', flexDirection: 'column', gap: 2, maxWidth: '46%' }, [
                  h(
                    'div',
                    {
                      display: 'flex',
                      fontSize: 21,
                      fontWeight: 600,
                      color: PALETTE.textPrimary,
                    },
                    truncateText(item.name, 32)
                  ),
                  metaParts.length > 0
                    ? h(
                        'div',
                        {
                          display: 'flex',
                          fontSize: 14,
                          fontWeight: 500,
                          color: PALETTE.textMuted,
                        },
                        truncateText(metaParts.join(' · '), 32)
                      )
                    : null,
                ]),
                h(
                  'div',
                  {
                    display: 'flex',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 14,
                  },
                  [
                    h(
                      'div',
                      { display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 },
                      [
                        h(
                          'div',
                          {
                            display: 'flex',
                            fontFamily: 'JetBrains Mono',
                            fontSize: 17,
                            fontWeight: 500,
                            color: PALETTE.textMuted,
                            textDecoration: 'line-through',
                          },
                          formatRp(item.oldPrice)
                        ),
                        renderArrowSvg(),
                        h(
                          'div',
                          {
                            display: 'flex',
                            fontFamily: 'JetBrains Mono',
                            fontSize: 21,
                            fontWeight: 700,
                            color: PALETTE.textPrimary,
                          },
                          formatRp(item.newPrice)
                        ),
                      ]
                    ),
                    h(
                      'div',
                      {
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        minWidth: 96,
                        padding: '5px 11px',
                        borderRadius: 7,
                        backgroundColor: isDrop ? PALETTE.emeraldBg : PALETTE.amberBg,
                        fontFamily: 'JetBrains Mono',
                        fontSize: 16,
                        fontWeight: 700,
                        color: isDrop ? PALETTE.emeraldText : PALETTE.amberText,
                      },
                      deltaLabel
                    ),
                  ]
                ),
              ]
            );
          })
        ),
      ]
    );

  const node = h(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      width: '100%',
      height: '100%',
      backgroundColor: PALETTE.canvas,
      padding: 36,
      fontFamily: 'Plus Jakarta Sans',
    },
    [
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          width: width - 72,
          height: height - 72,
          backgroundColor: PALETTE.card,
          border: `1px solid ${PALETTE.border}`,
          borderRadius: 22,
          overflow: 'hidden',
        },
        [
          h('div', {
            display: 'flex',
            width: '100%',
            height: 6,
            backgroundColor: drops.length > 0 && rises.length === 0 ? PALETTE.emerald : PALETTE.brandBlue,
          }),
          h(
            'div',
            {
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              flex: 1,
              boxSizing: 'border-box',
              padding: '34px 44px 30px 44px',
            },
            [
              h('div', { display: 'flex', flexDirection: 'column', width: '100%' }, [
                renderBrandHeader(shopName, badge),
                h(
                  'div',
                  { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 26, marginBottom: 22 },
                  [
                    h(
                      'div',
                      {
                        display: 'flex',
                        fontSize: 38,
                        fontWeight: 700,
                        color: PALETTE.textPrimary,
                        letterSpacing: '-0.02em',
                      },
                      'Update Perubahan Harga'
                    ),
                    h(
                      'div',
                      {
                        display: 'flex',
                        fontSize: 20,
                        fontWeight: 400,
                        color: PALETTE.textSecondary,
                      },
                      `${spec.totalChanges} produk diperbarui otomatis`
                    ),
                  ]
                ),
                h(
                  'div',
                  { display: 'flex', flexDirection: 'column', gap: 20, width: '100%' },
                  [
                    drops.length > 0 ? renderSection(`HARGA TURUN (${drops.length})`, drops, true) : null,
                    rises.length > 0 ? renderSection(`HARGA NAIK (${rises.length})`, rises, false) : null,
                  ]
                ),
              ]),
              renderFooter(`Update ${spec.timestamp}`, spec.botHandle),
            ]
          ),
        ]
      ),
    ]
  );

  return { node, width, height };
}

// ── Public Render Entrypoint ──

export async function renderChannelCardPng(spec: ChannelRenderSpec): Promise<Buffer> {
  const fonts = loadFonts();
  let built: { node: SatoriNode; width: number; height: number };

  switch (spec.type) {
    case 'INFO_CARD':
      built = buildInfoCardTree(spec);
      break;
    case 'PRICELIST_CARD':
      built = buildPricelistCardTree(spec);
      break;
    case 'PRICELIST_INDEX_CARD':
      built = buildPricelistIndexCardTree(spec);
      break;
    case 'PRICE_CHANGES_CARD':
      built = buildPriceChangesCardTree(spec);
      break;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svg = await satori(built.node as any, {
    width: built.width,
    height: built.height,
    fonts,
  });

  const resvg = new Resvg(svg, {
    fitTo: {
      mode: 'width',
      value: built.width,
    },
  });
  const rendered = resvg.render();
  return Buffer.from(rendered.asPng());
}
