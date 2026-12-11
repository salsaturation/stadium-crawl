import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'csv-parse/sync';
import type { Db } from './db';
import { GUIDE_FIELDS, validateFieldValue, PUB_STANCES, type GuideField } from './fields';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const GUIDES_CSV = path.join(ROOT, 'data', 'targets', 'ground-guides.csv');
export const PUBS_CSV = path.join(ROOT, 'data', 'targets', 'ground-pubs.csv');

// Local language per competition, used later for discovery templates.
// Champions League grounds take the language of their other competition.
const COMP_LANGUAGE: Record<string, string> = {
  premier_league: 'en',
  championship: 'en',
  league_one: 'en',
  league_two: 'en',
  scottish_premiership: 'en',
  bundesliga: 'de',
  la_liga: 'es',
  serie_a: 'it',
  ligue_1: 'fr',
  eredivisie: 'nl',
  primeira_liga: 'pt',
};

function localLanguage(competitions: string[]): string | null {
  for (const c of competitions) {
    const lang = COMP_LANGUAGE[c];
    if (lang) return lang;
  }
  return null;
}

export function readCsv(file: string): Record<string, string>[] {
  if (!fs.existsSync(file)) return [];
  return parse(fs.readFileSync(file, 'utf8'), {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    bom: true,
  }) as Record<string, string>[];
}

/** Load the 219 target grounds from the CSV into the grounds table. */
export function loadTargets(db: Db, csvPath: string = GUIDES_CSV): number {
  const rows = readCsv(csvPath);
  const upsert = db.prepare(`
    INSERT INTO grounds (wikidata_venue, venue_name, city, teams, competitions, local_language, lat, lng)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(wikidata_venue) DO UPDATE SET
      venue_name = excluded.venue_name,
      city = excluded.city,
      teams = excluded.teams,
      competitions = excluded.competitions,
      local_language = excluded.local_language,
      lat = excluded.lat,
      lng = excluded.lng
  `);
  const tx = db.transaction((rows: Record<string, string>[]) => {
    for (const r of rows) {
      const competitions = (r.competitions ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const teams = (r.teams ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      upsert.run(
        r.wikidata_venue,
        r.venue_name,
        r.city || null,
        JSON.stringify(teams),
        JSON.stringify(competitions),
        localLanguage(competitions),
        r.lat ? Number(r.lat) : null,
        r.lng ? Number(r.lng) : null,
      );
    }
  });
  tx(rows);
  return rows.length;
}

export interface ImportReport {
  guideClaims: number;
  pubClaims: number;
  skipped: { row: string; reason: string }[];
}

const MANUAL_URN = 'urn:manual:csv-import';

function insertClaim(
  db: Db,
  c: {
    ground_id: string;
    subject: 'field' | 'pub';
    field?: string;
    pub_name?: string;
    value: string;
    quote?: string;
    source_url: string;
    source_kind?: string;
    checked_on?: string | null;
  },
): boolean {
  // Dedupe on identity so re-importing an unchanged sheet is a no-op.
  const res = db
    .prepare(
      `INSERT INTO claims (ground_id, subject, field, pub_name, value, quote, source_url, source_kind, source_tier, checked_on)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM claims
         WHERE ground_id = ? AND subject = ?
           AND COALESCE(field, '') = COALESCE(?, '')
           AND COALESCE(pub_name, '') = COALESCE(?, '')
           AND value = ? AND source_url = ?
       )`,
    )
    .run(
      c.ground_id,
      c.subject,
      c.field ?? null,
      c.pub_name ?? null,
      c.value,
      c.quote ?? '',
      c.source_url,
      c.source_kind ?? 'manual',
      1,
      c.checked_on ?? null,
      c.ground_id,
      c.subject,
      c.field ?? null,
      c.pub_name ?? null,
      c.value,
      c.source_url,
    );
  return res.changes > 0;
}

function firstUrl(cell: string | undefined): string {
  const urls = (cell ?? '')
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return urls[0] ?? MANUAL_URN;
}

/**
 * Import hand-filled cells from the two target sheets as manual candidates.
 * Nothing is auto-approved: each becomes a pending claim the reviewer
 * confirms in the UI.
 */
export function importCsvFacts(
  db: Db,
  guidesCsv: string = GUIDES_CSV,
  pubsCsv: string = PUBS_CSV,
): ImportReport {
  const report: ImportReport = { guideClaims: 0, pubClaims: 0, skipped: [] };
  const known = new Set(
    (db.prepare('SELECT wikidata_venue FROM grounds').all() as { wikidata_venue: string }[]).map(
      (r) => r.wikidata_venue,
    ),
  );

  for (const r of readCsv(guidesCsv)) {
    const gid = r.wikidata_venue;
    if (!gid || !known.has(gid)) {
      if (gid) report.skipped.push({ row: `${gid} ${r.venue_name}`, reason: 'unknown ground' });
      continue;
    }
    for (const field of GUIDE_FIELDS) {
      const raw = (r[field] ?? '').trim();
      if (!raw) continue;
      const v = validateFieldValue(field as GuideField, raw);
      if (!v.ok) {
        report.skipped.push({ row: `${gid} ${field}`, reason: v.error! });
        continue;
      }
      if (
        insertClaim(db, {
          ground_id: gid,
          subject: 'field',
          field,
          value: String(v.value),
          source_url: firstUrl(r.source_urls),
          checked_on: r.checked_on || null,
        })
      ) {
        report.guideClaims++;
      }
    }
  }

  for (const r of readCsv(pubsCsv)) {
    const gid = r.wikidata_venue;
    if (!gid || !known.has(gid) || !r.name?.trim()) {
      if (gid) report.skipped.push({ row: `${gid} ${r.name ?? ''}`, reason: 'unknown ground or empty name' });
      continue;
    }
    const stance = (r.stance ?? '').trim().toLowerCase();
    if (!PUB_STANCES.includes(stance as never)) {
      report.skipped.push({ row: `${gid} ${r.name}`, reason: `bad stance "${r.stance}"` });
      continue;
    }
    const payload: Record<string, unknown> = { name: r.name.trim(), stance };
    if (r.address) payload.address = r.address.trim();
    if (r.note) payload.note = r.note.trim();
    if (r.osm_id) payload.osm_id = r.osm_id.trim();
    for (const [key, col] of [
      ['lat', 'lat'],
      ['lng', 'lng'],
      ['walk_minutes', 'walk_minutes'],
    ] as const) {
      const rawNum = (r[col] ?? '').trim();
      if (!rawNum) continue;
      const n = Number(rawNum);
      if (!Number.isFinite(n)) {
        report.skipped.push({ row: `${gid} ${r.name}`, reason: `bad ${col} "${rawNum}"` });
        continue;
      }
      payload[key] = n;
    }
    if (
      insertClaim(db, {
        ground_id: gid,
        subject: 'pub',
        pub_name: r.name.trim(),
        value: JSON.stringify(payload),
        source_url: firstUrl(r.source_url),
        checked_on: r.checked_on || null,
      })
    ) {
      report.pubClaims++;
    }
  }
  return report;
}
