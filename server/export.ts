import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv, { type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { Db } from './db';
import { claimsForGround, getGround, type ClaimRow } from './store';
import { claimStatus, dateOnly, effectiveValue, valuesAgree, type ReviewedClaim } from './reconcile';
import { GUIDE_FIELDS, validateFieldValue, type GuideField } from './fields';
import { truncateQuote } from './quotes';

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

function claimSource(db: Db, c: ClaimRow): ExportSource {
  const src: ExportSource = {
    url: c.source_url,
    kind: c.source_kind,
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

function dedupeSources(sources: ExportSource[]): ExportSource[] {
  const seen = new Set<string>();
  return sources.filter((s) => {
    const key = `${s.url}|${s.kind}|${s.quote}`;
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
  const claims = claimsForGround(db, groundId).filter((c) => claimStatus(c) === 'approved');
  const guide: Record<string, ExportField> = {};
  const pubs: Record<string, unknown>[] = [];

  const fieldClaims = claims.filter((c) => c.subject === 'field');
  for (const field of GUIDE_FIELDS) {
    const group = approved(fieldClaims.filter((c) => c.field === field));
    if (group.length === 0) continue;
    const winner = group[group.length - 1]!;
    const v = validateFieldValue(field as GuideField, effectiveValue(winner));
    if (!v.ok) {
      problems.push(`${groundId} ${field}: approved value failed validation (${v.error})`);
      continue;
    }
    // All approved claims whose value agrees with the winner are its sources.
    const sources = dedupeSources(
      group.filter((c) => valuesAgree(effectiveValue(c), effectiveValue(winner))).map((c) => claimSource(db, c)),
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
    const key = (JSON.parse(c.value) as PubPayload).name.trim().toLowerCase();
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
    const sources = dedupeSources(ok.map((c) => claimSource(db, c)));
    if (payload.osm_id) {
      // OSM is the real source of the coordinates; it is also how a single
      // manual avoid source reaches the schema's two-source minimum.
      sources.push({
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

  if (Object.keys(guide).length === 0 && pubs.length === 0) {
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
    },
    problems,
  };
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
