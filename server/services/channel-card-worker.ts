import fs from 'node:fs';
import path from 'node:path';
import satori, { type Font } from 'satori';
import { Resvg } from '@resvg/resvg-js';
import type {
  ChannelRenderSpec,
  InfoCardRow,
  InfoCardSpec,
  InfoCardVariant,
  PriceChangeCardItem,
  PriceChangesCardSpec,
  PricelistCardSpec,
  PricelistIndexCardSpec,
  PricelistIndexCategory,
} from './channel-image.service';

// ── Dark Slate Palette (matched directly to official Pulsa Sync logo #13182C) ──

const PALETTE = {
  canvas: '#13182C',
  card: '#181F36',
  rowAlt: '#1C2440',
  border: '#263152',
  borderSoft: '#1F2947',
  textPrimary: '#F8FAFC',
  textSecondary: '#94A3B8',
  textMuted: '#64748B',
  brandBlue: '#2E76EC',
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
};

// Compact card width: razor-sharp on phones while cutting pixel memory by ~56% vs 1080px
const CARD_WIDTH = 720;
const OUTER_PAD = 20;
const INNER_CARD_WIDTH = CARD_WIDTH - OUTER_PAD * 2;

type SatoriNode = {
  type: string;
  props: Record<string, unknown>;
};

function h(
  type: string,
  style: Record<string, unknown>,
  children?: SatoriNode | string | Array<SatoriNode | string | null | undefined | false>,
  extraProps?: Record<string, unknown>
): SatoriNode {
  const flatChildren = Array.isArray(children)
    ? children.filter((c): c is SatoriNode | string => c !== null && c !== undefined && c !== false)
    : children !== null && children !== undefined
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

// ── Minimal Cached Assets (3 trimmed fonts + 9.9KB resized official logo) ──

let cachedFonts: Font[] | null = null;
let cachedLogoDataUri: string | null = null;

function resolveRepoRoot(): string {
  return process.cwd();
}

function loadFonts(): Font[] {
  if (cachedFonts) return cachedFonts;
  const root = resolveRepoRoot();
  const readFont = (rel: string): Buffer => fs.readFileSync(path.join(root, rel));

  // Trimmed to 3 weights (was 7) to cut HarfBuzz memory & render time nearly in half
  cachedFonts = [
    {
      name: 'Plus Jakarta Sans',
      data: readFont('node_modules/@fontsource/plus-jakarta-sans/files/plus-jakarta-sans-latin-400-normal.woff'),
      weight: 400,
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
          gap: 11,
        },
        [
          logoSrc
            ? h('img', { width: 38, height: 38, borderRadius: 9, objectFit: 'contain' }, undefined, {
                src: logoSrc,
                width: 38,
                height: 38,
              })
            : null,
          h('div', { display: 'flex', flexDirection: 'column', gap: 1 }, [
            h(
              'div',
              {
                display: 'flex',
                fontSize: 18,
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
                fontSize: 11,
                fontWeight: 400,
                color: PALETTE.textMuted,
              },
              'Layanan Digital Otomatis'
            ),
          ]),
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
      width: 12,
      height: 12,
      viewBox: '0 0 16 16',
      fill: 'none',
      style: { display: 'flex' },
      children: [
        {
          type: 'path',
          props: {
            d: 'M3 8H13M13 8L9 4M13 8L9 12',
            stroke: PALETTE.textMuted,
            'stroke-width': 2,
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
      paddingTop: 14,
      borderTop: `1px solid ${PALETTE.border}`,
    },
    [
      h(
        'div',
        {
          display: 'flex',
          fontSize: 12,
          fontWeight: 400,
          color: PALETTE.textMuted,
        },
        leftText
      ),
      h(
        'div',
        {
          display: 'flex',
          fontFamily: 'JetBrains Mono',
          fontSize: 12,
          fontWeight: 700,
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
    case 'COUPON_RELEASED':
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

// ── 1. Compact Info Channel Card (720px) ──

function buildInfoCardTree(spec: InfoCardSpec): { node: SatoriNode; width: number; height: number } {
  const shopName = spec.shopName || 'Pulsa Sync';
  const theme = getInfoVariantTheme(spec.variant);
  const shownRows = spec.rows.slice(0, 6);
  const height = 280 + shownRows.length * 42 + (spec.extraNote ? 30 : 0);

  const badge = h(
    'div',
    {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '5px 12px',
      borderRadius: 6,
      backgroundColor: theme.badgeBg,
      border: `1px solid ${theme.badgeBorder}`,
      fontSize: 10,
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
      padding: OUTER_PAD,
      fontFamily: 'Plus Jakarta Sans',
    },
    [
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          width: INNER_CARD_WIDTH,
          height: height - OUTER_PAD * 2,
          backgroundColor: PALETTE.card,
          border: `1px solid ${PALETTE.border}`,
          borderRadius: 14,
          overflow: 'hidden',
        },
        [
          h('div', {
            display: 'flex',
            width: '100%',
            height: 4,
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
              padding: '22px 28px 20px 28px',
            },
            [
              h('div', { display: 'flex', flexDirection: 'column', width: '100%' }, [
                renderBrandHeader(shopName, badge),
                h(
                  'div',
                  { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 18, width: '100%' },
                  [
                    h(
                      'div',
                      {
                        display: 'flex',
                        fontSize: 25,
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
                        fontSize: 14,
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
                        marginTop: 16,
                        borderRadius: 9,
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
                            padding: '10px 16px',
                            backgroundColor: idx % 2 === 1 ? PALETTE.rowAlt : PALETTE.canvas,
                            borderTop: idx > 0 ? `1px solid ${PALETTE.borderSoft}` : undefined,
                            gap: 14,
                          },
                          [
                            h(
                              'div',
                              {
                                display: 'flex',
                                fontSize: 13,
                                fontWeight: 400,
                                color: PALETTE.textSecondary,
                              },
                              truncateText(row.label, 42)
                            ),
                            h(
                              'div',
                              {
                                display: 'flex',
                                fontFamily: /^Rp\d/.test(row.value) ? 'JetBrains Mono' : 'Plus Jakarta Sans',
                                fontSize: 13,
                                fontWeight: 700,
                                color: resolveRowValueColor(row.tone),
                              },
                              truncateText(row.value, 30)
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
                        marginTop: 12,
                        fontSize: 12,
                        fontWeight: 400,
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

  return { node, width: CARD_WIDTH, height };
}

// ── 2. Compact Price List Card per Category | Brand | Series (720px, max 18 single-line rows) ──

function buildPricelistCardTree(spec: PricelistCardSpec): {
  node: SatoriNode;
  width: number;
  height: number;
} {
  const shopName = spec.shopName || 'Pulsa Sync';
  const items = spec.items.slice(0, 18);
  const rowPadY = items.length > 12 ? 7 : 9;
  const rowHeight = items.length > 12 ? 32 : 36;
  const height = 278 + items.length * rowHeight;

  const hasSeries = Boolean(spec.seriesName && spec.seriesName.trim());
  const breadcrumbParts = [spec.categoryName, spec.brandName];
  if (hasSeries && spec.seriesName) breadcrumbParts.push(spec.seriesName);
  const breadcrumb = breadcrumbParts.map((p) => p.toUpperCase()).join('  |  ');
  const displayTitle = hasSeries && spec.seriesName ? spec.seriesName : spec.brandName;
  const displaySubtitle = hasSeries
    ? `${spec.categoryName} · ${spec.brandName}`
    : spec.subLabel || '';

  const dateBadge = h(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-end',
      gap: 1,
    },
    [
      h(
        'div',
        {
          display: 'flex',
          fontSize: 9,
          fontWeight: 700,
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
          fontSize: 12,
          fontWeight: 700,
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
      padding: OUTER_PAD,
      fontFamily: 'Plus Jakarta Sans',
    },
    [
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          width: INNER_CARD_WIDTH,
          height: height - OUTER_PAD * 2,
          backgroundColor: PALETTE.card,
          border: `1px solid ${PALETTE.border}`,
          borderRadius: 14,
          overflow: 'hidden',
        },
        [
          h('div', {
            display: 'flex',
            width: '100%',
            height: 4,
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
              padding: '20px 28px 18px 28px',
            },
            [
              h('div', { display: 'flex', flexDirection: 'column', width: '100%' }, [
                renderBrandHeader(shopName, dateBadge),
                // Breadcrumb + Title + Page badge
                h(
                  'div',
                  {
                    display: 'flex',
                    flexDirection: 'row',
                    alignItems: 'flex-end',
                    justifyContent: 'space-between',
                    width: '100%',
                    marginTop: 18,
                    paddingBottom: 12,
                    borderBottom: `1px solid ${PALETTE.border}`,
                  },
                  [
                    h('div', { display: 'flex', flexDirection: 'column', gap: 2 }, [
                      h(
                        'div',
                        {
                          display: 'flex',
                          fontSize: 10,
                          fontWeight: 700,
                          letterSpacing: '0.07em',
                          color: PALETTE.blueText,
                        },
                        truncateText(breadcrumb, 56)
                      ),
                      h(
                        'div',
                        {
                          display: 'flex',
                          fontSize: 24,
                          fontWeight: 700,
                          color: PALETTE.textPrimary,
                          letterSpacing: '-0.02em',
                        },
                        truncateText(displayTitle, 32)
                      ),
                      displaySubtitle
                        ? h(
                            'div',
                            {
                              display: 'flex',
                              fontSize: 12,
                              fontWeight: 400,
                              color: PALETTE.textSecondary,
                            },
                            truncateText(displaySubtitle, 42)
                          )
                        : null,
                    ]),
                    spec.totalPages > 1
                      ? h(
                          'div',
                          {
                            display: 'flex',
                            padding: '4px 10px',
                            borderRadius: 6,
                            backgroundColor: PALETTE.canvas,
                            border: `1px solid ${PALETTE.border}`,
                            fontFamily: 'JetBrains Mono',
                            fontSize: 11,
                            fontWeight: 700,
                            color: PALETTE.textSecondary,
                          },
                          `${spec.page}/${spec.totalPages}`
                        )
                      : h(
                          'div',
                          {
                            display: 'flex',
                            padding: '4px 10px',
                            borderRadius: 6,
                            backgroundColor: PALETTE.canvas,
                            border: `1px solid ${PALETTE.border}`,
                            fontFamily: 'JetBrains Mono',
                            fontSize: 11,
                            fontWeight: 700,
                            color: PALETTE.textMuted,
                          },
                          `${items.length} item`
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
                    padding: '9px 14px 6px 14px',
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: '0.07em',
                    color: PALETTE.textMuted,
                  },
                  [h('div', { display: 'flex' }, 'NAMA PRODUK'), h('div', { display: 'flex' }, 'HARGA')]
                ),
                // Single-line compact table rows (zero SKU subtitle!)
                h(
                  'div',
                  {
                    display: 'flex',
                    flexDirection: 'column',
                    width: '100%',
                    borderRadius: 9,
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
                        padding: `${rowPadY}px 14px`,
                        backgroundColor: idx % 2 === 1 ? PALETTE.rowAlt : PALETTE.canvas,
                        borderTop: idx > 0 ? `1px solid ${PALETTE.borderSoft}` : undefined,
                        gap: 12,
                      },
                      [
                        h(
                          'div',
                          {
                            display: 'flex',
                            fontSize: items.length > 12 ? 13 : 14,
                            fontWeight: 400,
                            color: PALETTE.textPrimary,
                            maxWidth: '75%',
                          },
                          truncateText(item.name, 48)
                        ),
                        h(
                          'div',
                          {
                            display: 'flex',
                            fontFamily: 'JetBrains Mono',
                            fontSize: items.length > 12 ? 13 : 14,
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

  return { node, width: CARD_WIDTH, height };
}

// ── 3. Compact Daily Price List Index Card (720px) ──

function buildPricelistIndexCardTree(spec: PricelistIndexCardSpec): {
  node: SatoriNode;
  width: number;
  height: number;
} {
  const shopName = spec.shopName || 'Pulsa Sync';
  const cats = spec.categories.slice(0, 12);
  const rowsCount = Math.ceil(cats.length / 2);
  const height = Math.max(410, 270 + rowsCount * 66);

  const badge = h(
    'div',
    {
      display: 'flex',
      padding: '5px 12px',
      borderRadius: 6,
      backgroundColor: PALETTE.blueBg,
      border: '1px solid #24417A',
      fontFamily: 'JetBrains Mono',
      fontSize: 11,
      fontWeight: 700,
      color: PALETTE.blueText,
    },
    spec.dateShort
  );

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
      padding: OUTER_PAD,
      fontFamily: 'Plus Jakarta Sans',
    },
    [
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          width: INNER_CARD_WIDTH,
          height: height - OUTER_PAD * 2,
          backgroundColor: PALETTE.card,
          border: `1px solid ${PALETTE.border}`,
          borderRadius: 14,
          overflow: 'hidden',
        },
        [
          h('div', {
            display: 'flex',
            width: '100%',
            height: 4,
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
              padding: '22px 28px 20px 28px',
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
                    marginTop: 18,
                    marginBottom: 14,
                  },
                  [
                    h('div', { display: 'flex', flexDirection: 'column', gap: 3 }, [
                      h(
                        'div',
                        {
                          display: 'flex',
                          fontSize: 25,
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
                          fontSize: 13,
                          fontWeight: 400,
                          color: PALETTE.textSecondary,
                        },
                        'Dikelompokkan per kategori, operator, dan seri produk'
                      ),
                    ]),
                    h('div', { display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }, [
                      h(
                        'div',
                        {
                          display: 'flex',
                          fontFamily: 'JetBrains Mono',
                          fontSize: 24,
                          fontWeight: 700,
                          color: PALETTE.tealText,
                        },
                        `${spec.totalProducts}`
                      ),
                      h(
                        'div',
                        {
                          display: 'flex',
                          fontSize: 10,
                          fontWeight: 700,
                          letterSpacing: '0.07em',
                          color: PALETTE.textMuted,
                        },
                        'PRODUK AKTIF'
                      ),
                    ]),
                  ]
                ),
                h(
                  'div',
                  { display: 'flex', flexDirection: 'column', gap: 10, width: '100%' },
                  pairRows.map((pair) =>
                    h(
                      'div',
                      { display: 'flex', flexDirection: 'row', gap: 10, width: '100%' },
                      [0, 1].map((colIdx) => {
                        const cat = pair[colIdx];
                        if (!cat) {
                          return h('div', { display: 'flex', flex: 1 });
                        }
                        const metaText =
                          cat.seriesCount && cat.seriesCount > cat.brandCount
                            ? `${cat.brandCount} operator · ${cat.seriesCount} grup`
                            : `${cat.brandCount} operator`;
                        return h(
                          'div',
                          {
                            display: 'flex',
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            flex: 1,
                            boxSizing: 'border-box',
                            padding: '12px 14px',
                            borderRadius: 9,
                            backgroundColor: PALETTE.canvas,
                            border: `1px solid ${PALETTE.border}`,
                          },
                          [
                            h('div', { display: 'flex', flexDirection: 'column', gap: 2 }, [
                              h(
                                'div',
                                {
                                  display: 'flex',
                                  fontSize: 14,
                                  fontWeight: 700,
                                  color: PALETTE.textPrimary,
                                },
                                truncateText(cat.name, 20)
                              ),
                              h(
                                'div',
                                {
                                  display: 'flex',
                                  fontSize: 11,
                                  fontWeight: 400,
                                  color: PALETTE.textMuted,
                                },
                                metaText
                              ),
                            ]),
                            h(
                              'div',
                              {
                                display: 'flex',
                                fontFamily: 'JetBrains Mono',
                                fontSize: 13,
                                fontWeight: 700,
                                color: PALETTE.blueText,
                              },
                              `${cat.productCount}`
                            ),
                          ]
                        );
                      })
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

  return { node, width: CARD_WIDTH, height };
}

// ── 4. Compact Price Changes Card (720px, max 12 rows) ──

function buildPriceChangesCardTree(spec: PriceChangesCardSpec): {
  node: SatoriNode;
  width: number;
  height: number;
} {
  const shopName = spec.shopName || 'Pulsa Sync';
  const items = spec.items.slice(0, 12);
  const drops = items.filter((i) => i.newPrice < i.oldPrice);
  const rises = items.filter((i) => i.newPrice > i.oldPrice);
  const sectionsCount = (drops.length > 0 ? 1 : 0) + (rises.length > 0 ? 1 : 0);
  const height = 250 + sectionsCount * 36 + items.length * 46;

  const badge = h(
    'div',
    {
      display: 'flex',
      padding: '5px 12px',
      borderRadius: 6,
      backgroundColor: PALETTE.blueBg,
      border: '1px solid #24417A',
      fontFamily: 'JetBrains Mono',
      fontSize: 11,
      fontWeight: 700,
      color: PALETTE.blueText,
    },
    spec.totalPages > 1 ? `${spec.timeShort} · ${spec.page}/${spec.totalPages}` : spec.timeShort
  );

  const renderSection = (title: string, rows: PriceChangeCardItem[], isDrop: boolean): SatoriNode =>
    h('div', { display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }, [
      h(
        'div',
        {
          display: 'flex',
          fontSize: 10,
          fontWeight: 700,
          letterSpacing: '0.07em',
          color: isDrop ? PALETTE.tealText : PALETTE.amberText,
        },
        title
      ),
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          width: '100%',
          borderRadius: 9,
          border: `1px solid ${PALETTE.border}`,
          overflow: 'hidden',
        },
        rows.map((item, idx) => {
          const diff = Math.abs(item.newPrice - item.oldPrice);
          const meta = [item.categoryName, item.brand].filter(Boolean).join(' · ');
          return h(
            'div',
            {
              display: 'flex',
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              boxSizing: 'border-box',
              padding: '9px 14px',
              backgroundColor: idx % 2 === 1 ? PALETTE.rowAlt : PALETTE.canvas,
              borderTop: idx > 0 ? `1px solid ${PALETTE.borderSoft}` : undefined,
              gap: 10,
            },
            [
              h('div', { display: 'flex', flexDirection: 'column', gap: 1, maxWidth: '54%' }, [
                h(
                  'div',
                  {
                    display: 'flex',
                    fontSize: 13,
                    fontWeight: 700,
                    color: PALETTE.textPrimary,
                  },
                  truncateText(item.name, 34)
                ),
                meta
                  ? h(
                      'div',
                      {
                        display: 'flex',
                        fontSize: 10,
                        fontWeight: 400,
                        color: PALETTE.textMuted,
                      },
                      truncateText(meta, 32)
                    )
                  : null,
              ]),
              h(
                'div',
                { display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 },
                [
                  h(
                    'div',
                    {
                      display: 'flex',
                      fontFamily: 'JetBrains Mono',
                      fontSize: 11,
                      fontWeight: 700,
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
                      fontSize: 13,
                      fontWeight: 700,
                      color: PALETTE.textPrimary,
                    },
                    formatRp(item.newPrice)
                  ),
                  h(
                    'div',
                    {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      minWidth: 66,
                      padding: '3px 7px',
                      borderRadius: 5,
                      backgroundColor: isDrop ? PALETTE.tealBg : PALETTE.amberBg,
                      border: `1px solid ${isDrop ? '#164B4A' : '#574118'}`,
                      fontFamily: 'JetBrains Mono',
                      fontSize: 10,
                      fontWeight: 700,
                      color: isDrop ? PALETTE.tealText : PALETTE.amberText,
                    },
                    `${isDrop ? '-' : '+'}${formatRp(diff)}`
                  ),
                ]
              ),
            ]
          );
        })
      ),
    ]);

  const node = h(
    'div',
    {
      display: 'flex',
      flexDirection: 'column',
      width: '100%',
      height: '100%',
      backgroundColor: PALETTE.canvas,
      padding: OUTER_PAD,
      fontFamily: 'Plus Jakarta Sans',
    },
    [
      h(
        'div',
        {
          display: 'flex',
          flexDirection: 'column',
          width: INNER_CARD_WIDTH,
          height: height - OUTER_PAD * 2,
          backgroundColor: PALETTE.card,
          border: `1px solid ${PALETTE.border}`,
          borderRadius: 14,
          overflow: 'hidden',
        },
        [
          h('div', {
            display: 'flex',
            width: '100%',
            height: 4,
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
              padding: '20px 28px 18px 28px',
            },
            [
              h('div', { display: 'flex', flexDirection: 'column', width: '100%' }, [
                renderBrandHeader(shopName, badge),
                h(
                  'div',
                  { display: 'flex', flexDirection: 'column', gap: 3, marginTop: 18, marginBottom: 14 },
                  [
                    h(
                      'div',
                      {
                        display: 'flex',
                        fontSize: 23,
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
                        fontSize: 13,
                        fontWeight: 400,
                        color: PALETTE.textSecondary,
                      },
                      `${spec.totalChanges} produk diperbarui otomatis`
                    ),
                  ]
                ),
                h('div', { display: 'flex', flexDirection: 'column', gap: 14, width: '100%' }, [
                  drops.length > 0 ? renderSection(`HARGA TURUN (${drops.length})`, drops, true) : null,
                  rises.length > 0 ? renderSection(`HARGA NAIK (${rises.length})`, rises, false) : null,
                ]),
              ]),
              renderFooter(`Update ${spec.timestamp}`, spec.botHandle),
            ]
          ),
        ]
      ),
    ]
  );

  return { node, width: CARD_WIDTH, height };
}

export async function renderCardPngInWorker(spec: ChannelRenderSpec): Promise<Buffer> {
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

// ── CLI stdin -> stdout entrypoint (runs in ephemeral child process & exits immediately!) ──

async function main() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const inputRaw = Buffer.concat(chunks).toString('utf8').trim();
  if (!inputRaw) {
    throw new Error('Empty render spec input');
  }
  const spec = JSON.parse(inputRaw) as ChannelRenderSpec;
  const pngBuffer = await renderCardPngInWorker(spec);
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(pngBuffer, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(String(err instanceof Error ? err.stack || err.message : err) + '\n');
  process.exit(1);
});
