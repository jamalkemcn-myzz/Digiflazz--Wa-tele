import { getDb, withTransaction } from '../database/connection';

export interface GuideRow {
  id: number;
  slug: string;
  title: string;
  summary: string;
  content: string;
  icon: string;
  sort_order: number;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export function normalizeGuideSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function listGuides(onlyActive = true): GuideRow[] {
  const db = getDb();
  const where = onlyActive ? 'WHERE is_active = 1' : '';
  return db
    .prepare(
      `SELECT * FROM guides
       ${where}
       ORDER BY sort_order ASC, id ASC`
    )
    .all() as GuideRow[];
}

export function getGuideBySlugOrId(slugOrId: string | number): GuideRow | null {
  const db = getDb();
  const raw = String(slugOrId).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const byId = db.prepare('SELECT * FROM guides WHERE id = ?').get(Number(raw)) as GuideRow | undefined;
    if (byId) return byId;
  }
  const bySlug = db
    .prepare('SELECT * FROM guides WHERE LOWER(slug) = LOWER(?)')
    .get(raw) as GuideRow | undefined;
  return bySlug ?? null;
}

export function upsertGuide(params: {
  slug: string;
  title: string;
  summary: string;
  content: string;
  icon?: string;
  sortOrder?: number;
  isActive?: boolean;
}): GuideRow {
  const cleanSlug = normalizeGuideSlug(params.slug);
  if (!cleanSlug) {
    throw new Error('Slug panduan tidak boleh kosong.');
  }
  const now = new Date().toISOString();
  const icon = (params.icon || '').trim() || '📘';
  const sortOrder = Number.isFinite(params.sortOrder) ? Math.floor(params.sortOrder!) : 100;
  const isActive = params.isActive === false ? 0 : 1;

  return withTransaction((txDb) => {
    txDb
      .prepare(
        `INSERT INTO guides (slug, title, summary, content, icon, sort_order, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           title = excluded.title,
           summary = excluded.summary,
           content = excluded.content,
           icon = excluded.icon,
           sort_order = excluded.sort_order,
           is_active = excluded.is_active,
           updated_at = excluded.updated_at`
      )
      .run(
        cleanSlug,
        params.title.trim(),
        params.summary.trim(),
        params.content.trim(),
        icon,
        sortOrder,
        isActive,
        now,
        now
      );

    return txDb.prepare('SELECT * FROM guides WHERE slug = ?').get(cleanSlug) as GuideRow;
  });
}

export function setGuideActive(slugOrId: string | number, active: boolean): GuideRow | null {
  const existing = getGuideBySlugOrId(slugOrId);
  if (!existing) return null;
  const now = new Date().toISOString();
  return withTransaction((txDb) => {
    txDb
      .prepare('UPDATE guides SET is_active = ?, updated_at = ? WHERE id = ?')
      .run(active ? 1 : 0, now, existing.id);
    return txDb.prepare('SELECT * FROM guides WHERE id = ?').get(existing.id) as GuideRow;
  });
}

export function deleteGuide(slugOrId: string | number): boolean {
  const existing = getGuideBySlugOrId(slugOrId);
  if (!existing) return false;
  return withTransaction((txDb) => {
    const res = txDb.prepare('DELETE FROM guides WHERE id = ?').run(existing.id);
    return res.changes > 0;
  });
}
