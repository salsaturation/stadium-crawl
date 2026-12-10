import type { Db } from './db';
import type { GuideField } from './fields';
import { classifySource, isBlockedUrl } from './classify';
import { allGrounds, type GroundRow } from './store';

export interface GroundCtx {
  wikidata_venue: string;
  venue_name: string;
  city: string | null;
  teams: string[];
  competitions: string[];
  local_language: string | null;
}

export interface SearchResult {
  url: string;
  title: string;
}

export interface SearchProvider {
  name: string;
  search(query: string): Promise<SearchResult[]>;
}

/** Brave Search. Free tier is about one request a second; the runner paces calls. */
export class BraveSearch implements SearchProvider {
  name = 'brave';
  constructor(private apiKey: string) {}
  async search(query: string): Promise<SearchResult[]> {
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=10&safesearch=off`;
    const res = await fetch(url, {
      headers: { 'X-Subscription-Token': this.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Brave search HTTP ${res.status}`);
    const data = (await res.json()) as { web?: { results?: { url: string; title: string }[] } };
    return (data.web?.results ?? []).map((r) => ({ url: r.url, title: r.title }));
  }
}

interface QueryTemplate {
  /** Guide fields this query can produce, or 'pubs'. */
  fields: GuideField[] | 'pubs';
  /** 'all' runs it for every ground; otherwise only when local_language matches. */
  lang: 'en' | 'local';
  make: (g: GroundCtx) => string;
}

const club = (g: GroundCtx) => g.teams[0] ?? g.venue_name;

// Templates from spec section 4, plus local-language variants for the
// European leagues the target list covers.
const TEMPLATES: QueryTemplate[] = [
  {
    fields: ['away_section', 'away_entrance', 'home_end', 'ticket_format', 'bag_policy', 'id_policy', 'cashless', 'alcohol_sold', 'alcohol_in_view', 'notes'],
    lang: 'en',
    make: (g) => `"${club(g)}" away fans "${g.venue_name}" guide`,
  },
  {
    fields: ['away_transport', 'away_meeting_point', 'away_meeting_lat', 'away_meeting_lng', 'holdback_minutes'],
    lang: 'en',
    make: (g) => `"${club(g)}" away fans "${g.venue_name}" travel turnstiles`,
  },
  { fields: 'pubs', lang: 'en', make: (g) => `"${g.venue_name}" away end pubs` },
  { fields: ['away_section', 'away_entrance', 'away_transport', 'ticket_format'], lang: 'local', make: (g) => de(g) ?? es(g) ?? it(g) ?? fr(g) ?? nl(g) ?? pt(g) ?? `"${club(g)}" away section "${g.venue_name}"` },
  { fields: 'pubs', lang: 'local', make: (g) => dePubs(g) ?? `"${g.venue_name}" away fans pub` },
];

function de(g: GroundCtx) {
  return g.local_language === 'de' ? `"${club(g)}" Gästeblock Anreise "${g.venue_name}"` : null;
}
function es(g: GroundCtx) {
  return g.local_language === 'es' ? `afición visitante "${g.venue_name}"` : null;
}
function it(g: GroundCtx) {
  return g.local_language === 'it' ? `settore ospiti "${g.venue_name}"` : null;
}
function fr(g: GroundCtx) {
  return g.local_language === 'fr' ? `parcage visiteurs "${g.venue_name}"` : null;
}
function nl(g: GroundCtx) {
  return g.local_language === 'nl' ? `uitvak "${g.venue_name}"` : null;
}
function pt(g: GroundCtx) {
  return g.local_language === 'pt' ? `adeptos visitantes "${g.venue_name}"` : null;
}
function dePubs(g: GroundCtx) {
  return g.local_language === 'de' ? `Gästefans Treffpunkt "${g.city ?? g.venue_name}"` : null;
}

export function toCtx(g: GroundRow): GroundCtx {
  return {
    wikidata_venue: g.wikidata_venue,
    venue_name: g.venue_name,
    city: g.city,
    teams: JSON.parse(g.teams) as string[],
    competitions: JSON.parse(g.competitions) as string[],
    local_language: g.local_language,
  };
}

/**
 * Queries worth running for a ground: every English template whose fields
 * intersect the missing set, plus local-language ones when the ground's
 * language is not English. Scope fields narrow what counts as missing.
 */
export function buildQueries(
  ground: GroundCtx,
  missingFields: Set<GuideField | 'pubs'>,
  scopeFields?: Set<GuideField | 'pubs'>,
): { text: string; fields: GuideField[] | 'pubs' }[] {
  const wanted = scopeFields ? new Set([...missingFields].filter((f) => scopeFields.has(f))) : missingFields;
  const out: { text: string; fields: GuideField[] | 'pubs' }[] = [];
  const seen = new Set<string>();
  for (const t of TEMPLATES) {
    if (t.lang === 'local' && (!ground.local_language || ground.local_language === 'en')) continue;
    const hit = t.fields === 'pubs' ? wanted.has('pubs') : t.fields.some((f) => wanted.has(f));
    if (!hit) continue;
    const text = t.make(ground);
    if (seen.has(text)) continue;
    seen.add(text);
    out.push({ text, fields: t.fields });
  }
  return out;
}

export function normaliseUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

export function recordQuery(
  db: Db,
  runId: number,
  groundId: string,
  fields: GuideField[] | 'pubs',
  text: string,
  resultCount: number,
): void {
  db.prepare(
    'INSERT INTO queries (ground_id, field, text, run_at, result_count, run_id) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(groundId, fields === 'pubs' ? 'pubs' : fields.join(','), text, new Date().toISOString(), resultCount, runId);
}

export function recordCandidateUrl(db: Db, ground: GroundCtx, url: string, query: string): 'added' | 'blocked' | 'exists' | 'bad' {
  const clean = normaliseUrl(url);
  if (!clean) return 'bad';
  if (isBlockedUrl(clean)) return 'blocked';
  const { tier } = classifySource(clean, ground.teams);
  const res = db
    .prepare(
      `INSERT INTO documents (url, ground_id, source_tier, status, source_query)
       VALUES (?, ?, ?, 'pending', ?)
       ON CONFLICT(url) DO NOTHING`,
    )
    .run(clean, ground.wikidata_venue, tier, query);
  return res.changes > 0 ? 'added' : 'exists';
}

export function groundsInScope(db: Db, ids: string[]): GroundCtx[] {
  const all = allGrounds(db);
  const wanted = new Set(ids);
  return all.filter((g) => wanted.has(g.wikidata_venue)).map(toCtx);
}
