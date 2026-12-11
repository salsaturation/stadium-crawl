import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv, { type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { Db } from './db';
import { claimsForGround, getGround, type ClaimRow } from './store';
import { claimStatus, dateOnly, effectiveValue, valuesAgree, type ReviewedClaim } from './reconcile';
import { GUIDE_FIELDS, SOURCE_TIERS, validateFieldValue, type GuideField, type SourceKind } from './fields';
import { truncateQuote } from './quotes';
import { canonicalUrl, reclassify } from './classify';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const GROUNDS_DIR = path.join(ROOT, 'data', 'grounds');
export const SCHEMA_PATH = path.join(ROOT, 'schema', 'ground.schema.json');

export interface ExportSource {
  url: string;
  kind: string;
  quote: string;
  published?: string;
  fetched: string;
}

interface ExportField {
  value: string | number;
  sources: ExportSource[];
  checked_on: string;
  approved_by: string;
}

interface PubPayload {
  name: string;
  stance: string;
  address?: string;
  lat?: number;
  lng?: number;
  walk_minutes?: number;
  note?: string;
  osm_id?: string;
}

interface AttractionPayload {
  name: string;
  kind: string;
  lat: number;
  lng: number;
  distance_m: number;
  walk_minutes?: number;
  blurb: string;
  wikidata?: string;
  osm_id?: string;
  rivalry?: {
    home_team: string;
    rival_team: string;
    derby: string;
    intensity: string;
    quote?: string;
    source_url?: string;
  };
}

interface ShoutoutPayload {
  attraction?: string;
  audience: string;
  line: string;
  written_by?: string;
}

function normKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** A pub's name as a key: "The Tollington Arms" and "Tollington Arms" are one pub. */
export function pubKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[’'.,]/g, '')
    .replace(/^\s*the\s+/, '')
    .replace(/\s+(pub|bar|inn)$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ExportReport {
  written: string[];
  skipped: { ground: string; reason: string }[];
  errors: string[];
}

let validator: ValidateFunction | null = null;
export function getValidator(): ValidateFunction {
  if (!validator) {
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    validator = ajv.compile(JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8')));
  }
  return validator;
}

function approved<T extends ReviewedClaim>(claims: T[]): T[] {
  return claims
    .filter((c) => claimStatus(c) === 'approved')
    .sort((a, b) => (a.decided_at ?? '').localeCompare(b.decided_at ?? '') || a.id - b.id);
}

function claimSource(db: Db, c: ClaimRow, teams: string[] = []): ExportSource {
  const src: ExportSource = {
    url: c.source_url,
    kind: reclassify(c.source_url, c.source_kind, teams),
    quote: truncateQuote(c.quote),
    fetched: dateOnly(c.decided_at ?? c.created_at),
  };
  if (c.document_id) {
    const doc = db
      .prepare('SELECT fetched_at, published FROM documents WHERE id = ?')
      .get(c.document_id) as { fetched_at: string | null; published: string | null } | undefined;
    if (doc?.fetched_at) src.fetched = dateOnly(doc.fetched_at);
    if (doc?.published) src.published = doc.published;
  }
  return src;
}

/**
 * The approved claim whose value a field exports. A value a person typed
 * (an edit) is their word and wins, latest first. Otherwise the value backed
 * by the most trusted source wins, then the one more pages agree on, then the
 * latest decision: an official club page beats a ticket resale site even when
 * the resale site was approved later.
 */
export function pickWinner<T extends ClaimRow & ReviewedClaim>(group: T[], teams: string[] = []): T {
  const edited = group.filter((c) => c.decided_value != null && c.decided_value !== '');
  if (edited.length) return edited[edited.length - 1]!;
  const tierOf = (c: T) => SOURCE_TIERS[reclassify(c.source_url, c.source_kind, teams) as SourceKind] ?? 3;
  let best = group[group.length - 1]!;
  let bestScore: [number, number] = [9, 0];
  for (const c of group) {
    const agreeing = group.filter((o) => valuesAgree(effectiveValue(o), effectiveValue(c)));
    const score: [number, number] = [Math.min(...agreeing.map(tierOf)), agreeing.length];
    const better = score[0] < bestScore[0] || (score[0] === bestScore[0] && score[1] >= bestScore[1]);
    if (better) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}

/** Adds a structured source (OSM, Wikidata) unless the same page is there already. */
function addSource(sources: ExportSource[], source: ExportSource): void {
  if (!sources.some((s) => canonicalUrl(s.url) === canonicalUrl(source.url))) sources.push(source);
}

/**
 * One source per page and quote: http and https, www and tracking parameters
 * are the same page. A quoted copy wins over a bare one of the same page.
 */
export function dedupeSources(sources: ExportSource[]): ExportSource[] {
  const quoted = new Set(sources.filter((s) => s.quote.trim()).map((s) => canonicalUrl(s.url)));
  const seen = new Set<string>();
  return sources.filter((s) => {
    const page = canonicalUrl(s.url);
    if (!s.quote.trim() && quoted.has(page)) return false;
    const key = `${page}|${s.quote.trim()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Build the export object for one ground from its approved claims.
 * Returns null when the ground has nothing approved.
 */
export function buildGroundExport(
  db: Db,
  groundId: string,
  now = new Date(),
): { data: Record<string, unknown> | null; problems: string[] } {
  const ground = getGround(db, groundId);
  if (!ground) return { data: null, problems: [`unknown ground ${groundId}`] };
  const problems: string[] = [];
  const teams = parseTeams(ground.teams);
  const claims = claimsForGround(db, groundId).filter((c) => claimStatus(c) === 'approved');
  const guide: Record<string, ExportField> = {};
  const pubs: Record<string, unknown>[] = [];

  const fieldClaims = claims.filter((c) => c.subject === 'field');
  for (const field of GUIDE_FIELDS) {
    const group = approved(fieldClaims.filter((c) => c.field === field));
    if (group.length === 0) continue;
    const winner = pickWinner(group, teams);
    const v = validateFieldValue(field as GuideField, effectiveValue(winner));
    if (!v.ok) {
      problems.push(`${groundId} ${field}: approved value failed validation (${v.error})`);
      continue;
    }
    // All approved claims whose value agrees with the winner are its sources.
    const sources = dedupeSources(
      group.filter((c) => valuesAgree(effectiveValue(c), effectiveValue(winner))).map((c) => claimSource(db, c, teams)),
    );
    if (sources.length === 0) {
      problems.push(`${groundId} ${field}: no agreeing sources`);
      continue;
    }
    guide[field] = {
      value: v.value!,
      sources,
      checked_on: winner.checked_on ?? dateOnly(winner.decided_at!),
      approved_by: winner.decided_by!,
    };
  }

  // Pubs: group approved claims by pub name; the latest decision wins the
  // record, all approved claims contribute sources.
  const pubClaims = claims.filter((c) => c.subject === 'pub');
  const byName = new Map<string, ClaimRow[]>();
  for (const c of pubClaims) {
    const key = pubKey((JSON.parse(c.value) as PubPayload).name);
    byName.set(key, [...(byName.get(key) ?? []), c]);
  }
  for (const group of byName.values()) {
    const ok = approved(group);
    if (ok.length === 0) continue;
    const winner = ok[ok.length - 1]!;
    let payload: PubPayload;
    try {
      payload = JSON.parse(effectiveValue(winner)) as PubPayload;
    } catch {
      problems.push(`${groundId} pub ${winner.pub_name}: bad JSON payload`);
      continue;
    }
    const sources = dedupeSources(ok.map((c) => claimSource(db, c, teams)));
    if (payload.osm_id) {
      // OSM is the real source of the coordinates; it is also how a single
      // manual avoid source reaches the schema's two-source minimum.
      addSource(sources, {
        url: `https://www.openstreetmap.org/${payload.osm_id}`,
        kind: 'openstreetmap',
        quote: '',
        fetched: winner.checked_on ?? dateOnly(winner.decided_at!),
      });
    }
    if (payload.stance === 'avoid') {
      if (!payload.note?.trim()) {
        problems.push(`${groundId} pub ${payload.name}: avoid pub has no note saying why`);
        continue;
      }
      // Reviewer knowledge recorded as a manual source satisfies the
      // two-source rule per spec; the schema still wants two items, so the
      // approving decision itself is recorded as the second manual source.
      if (sources.length < 2 && sources.some((s) => s.kind === 'manual')) {
        sources.push({
          url: `urn:manual:${winner.decided_by}`,
          kind: 'manual',
          quote: '',
          fetched: winner.checked_on ?? dateOnly(winner.decided_at!),
        });
      }
      if (sources.length < 2) {
        problems.push(`${groundId} pub ${payload.name}: avoid pub needs two sources or reviewer knowledge`);
        continue;
      }
    }
    const pub: Record<string, unknown> = {
      name: payload.name,
      stance: payload.stance,
      sources,
      checked_on: winner.checked_on ?? dateOnly(winner.decided_at!),
      approved_by: winner.decided_by!,
    };
    for (const key of ['address', 'lat', 'lng', 'walk_minutes', 'note', 'osm_id'] as const) {
      if (payload[key] !== undefined && payload[key] !== '') pub[key] = payload[key];
    }
    pubs.push(pub);
  }

  // Attractions: group approved claims by name; shoutout claims attach to the
  // attraction whose name they reference. A rivalry block ships only when at
  // least one shoutout is approved, since the schema wants >= 1 line.
  const attrClaims = claims.filter((c) => c.subject === 'attraction');
  const shoutoutClaims = claims.filter((c) => c.subject === 'shoutout');
  const attractions: Record<string, unknown>[] = [];
  const attrByName = new Map<string, ClaimRow[]>();
  for (const c of attrClaims) {
    let key = c.pub_name ?? '';
    try {
      key = (JSON.parse(c.value) as AttractionPayload).name ?? key;
    } catch {
      /* keep pub_name */
    }
    const k = normKey(key);
    attrByName.set(k, [...(attrByName.get(k) ?? []), c]);
  }
  for (const group of attrByName.values()) {
    const ok = approved(group);
    if (ok.length === 0) continue;
    const winner = ok[ok.length - 1]!;
    let payload: AttractionPayload;
    try {
      payload = JSON.parse(effectiveValue(winner)) as AttractionPayload;
    } catch {
      problems.push(`${groundId} attraction ${winner.pub_name}: bad JSON payload`);
      continue;
    }
    if (!payload.blurb || !payload.kind || payload.lat == null || payload.lng == null) {
      problems.push(`${groundId} attraction ${payload.name}: missing required fields`);
      continue;
    }
    const sources = dedupeSources(ok.map((c) => claimSource(db, c, teams)));
    if (payload.wikidata) {
      addSource(sources, {
        url: `https://www.wikidata.org/wiki/${payload.wikidata}`,
        kind: 'wikidata',
        quote: '',
        fetched: winner.checked_on ?? dateOnly(winner.decided_at!),
      });
    }
    if (payload.osm_id) {
      addSource(sources, {
        url: `https://www.openstreetmap.org/${payload.osm_id}`,
        kind: 'openstreetmap',
        quote: '',
        fetched: winner.checked_on ?? dateOnly(winner.decided_at!),
      });
    }
    const attraction: Record<string, unknown> = {
      name: payload.name,
      kind: payload.kind,
      lat: payload.lat,
      lng: payload.lng,
      distance_m: payload.distance_m,
      blurb: payload.blurb,
      sources,
      checked_on: winner.checked_on ?? dateOnly(winner.decided_at!),
      approved_by: winner.decided_by!,
    };
    if (payload.walk_minutes != null) attraction.walk_minutes = payload.walk_minutes;
    if (payload.wikidata) attraction.wikidata = payload.wikidata;
    if (payload.osm_id) attraction.osm_id = payload.osm_id;
    if (payload.rivalry) {
      const approvedShoutouts = shoutoutClaims
        .filter((c) => claimStatus(c) === 'approved')
        .map((c) => ({ c, payload: safeJson<ShoutoutPayload>(effectiveValue(c)) }))
        .filter((x) => x.payload && normKey(x.payload.attraction ?? '') === normKey(payload.name))
        .map((x) => ({
          audience: x.payload!.audience,
          line: x.payload!.line,
          written_by: x.c.decided_value ? 'person' : (x.payload!.written_by ?? 'claude'),
        }));
      if (approvedShoutouts.length > 0) {
        const rivalrySources: ExportSource[] = payload.rivalry.source_url
          ? [
              {
                url: payload.rivalry.source_url,
                kind: payload.rivalry.source_url.includes('wikipedia') ? 'wikipedia' : 'wikidata',
                quote: truncateQuote(payload.rivalry.quote ?? ''),
                fetched: winner.checked_on ?? dateOnly(winner.decided_at!),
              },
            ]
          : sources.slice(0, 1);
        attraction.rivalry = {
          home_team: payload.rivalry.home_team,
          rival_team: payload.rivalry.rival_team,
          derby: payload.rivalry.derby ?? '',
          intensity: payload.rivalry.intensity,
          shoutouts: approvedShoutouts,
          sources: rivalrySources,
        };
      }
    }
    attractions.push(attraction);
  }

  if (Object.keys(guide).length === 0 && pubs.length === 0 && attractions.length === 0) {
    return { data: null, problems };
  }
  return {
    data: {
      schema: 1,
      wikidata_venue: groundId,
      venue_name: ground.venue_name,
      exported_at: now.toISOString(),
      guide,
      pubs,
      attractions,
    },
    problems,
  };
}

function parseTeams(teams: unknown): string[] {
  if (Array.isArray(teams)) return teams.map(String);
  if (typeof teams === 'string') {
    try {
      const parsed = JSON.parse(teams) as unknown;
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function safeJson<T>(s: string): T | null {
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

/** Validate one export object against the schema. Returns error strings. */
export function validateGroundJson(data: unknown): string[] {
  const validate = getValidator();
  if (validate(data)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
}

/** Export every ground with approved facts. Returns a report; writes files. */
export function exportGrounds(
  db: Db,
  outDir: string = GROUNDS_DIR,
  opts: { ground?: string; now?: Date } = {},
): ExportReport {
  const report: ExportReport = { written: [], skipped: [], errors: [] };
  fs.mkdirSync(outDir, { recursive: true });
  const now = opts.now ?? new Date();
  const ids = opts.ground
    ? [opts.ground]
    : (db.prepare('SELECT DISTINCT ground_id FROM claims').all() as { ground_id: string }[]).map(
        (r) => r.ground_id,
      );
  for (const id of ids) {
    const { data, problems } = buildGroundExport(db, id, now);
    report.errors.push(...problems);
    if (!data) {
      if (problems.length) report.skipped.push({ ground: id, reason: problems.join('; ') });
      continue;
    }
    const errors = validateGroundJson(data);
    if (errors.length) {
      report.skipped.push({ ground: id, reason: `schema: ${errors.join('; ')}` });
      continue;
    }
    fs.writeFileSync(path.join(outDir, `${id}.json`), `${JSON.stringify(data, null, 2)}\n`);
    report.written.push(id);
  }
  return report;
}

/** Validate every file in data/grounds against the schema. Used by npm run validate. */
export function validateGroundDir(dir: string = GROUNDS_DIR): { file: string; errors: string[] }[] {
  const results: { file: string; errors: string[] }[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const full = path.join(dir, name);
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (e) {
      results.push({ file: name, errors: [`invalid JSON: ${(e as Error).message}`] });
      continue;
    }
    const errors = validateGroundJson(data);
    if (errors.length) results.push({ file: name, errors });
  }
  return results;
}
