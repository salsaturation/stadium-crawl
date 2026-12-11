import type { Db } from './db';
import type { ReviewedClaim } from './reconcile';

export type ClaimSubject = 'field' | 'pub' | 'attraction' | 'shoutout';

export interface ClaimRow extends ReviewedClaim {
  ground_id: string;
  subject: ClaimSubject;
  field: string | null;
  pub_name: string | null;
  quote: string;
  source_url: string;
  source_kind: string;
  source_tier: number | null;
  document_id: number | null;
  model_confidence: number | null;
  quote_verified: number | null;
}

// Latest decision per claim via a correlated subquery; ties break on id so a
// same-timestamp redo behaves predictably.
const CLAIM_SELECT = `
SELECT c.id, c.ground_id, c.subject, c.field, c.pub_name, c.value, c.quote,
       c.source_url, c.source_kind, c.source_tier, c.document_id,
       c.model_confidence, c.quote_verified, c.checked_on, c.created_at,
       d.action AS decision_action, d.value AS decided_value,
       d.decided_by, d.decided_at
FROM claims c
LEFT JOIN decisions d ON d.id = (
  SELECT id FROM decisions WHERE claim_id = c.id ORDER BY decided_at DESC, id DESC LIMIT 1
)`;

export function claimsForGround(db: Db, groundId: string): ClaimRow[] {
  return db
    .prepare(`${CLAIM_SELECT} WHERE c.ground_id = ? ORDER BY c.field, c.id`)
    .all(groundId) as ClaimRow[];
}

export function allClaims(db: Db): ClaimRow[] {
  return db.prepare(`${CLAIM_SELECT} ORDER BY c.ground_id, c.field, c.id`).all() as ClaimRow[];
}

export interface GroundRow {
  wikidata_venue: string;
  venue_name: string;
  city: string | null;
  teams: string;
  competitions: string;
  local_language: string | null;
  lat: number | null;
  lng: number | null;
}

export function allGrounds(db: Db): GroundRow[] {
  return db.prepare('SELECT * FROM grounds ORDER BY venue_name').all() as GroundRow[];
}

export function getGround(db: Db, id: string): GroundRow | undefined {
  return db.prepare('SELECT * FROM grounds WHERE wikidata_venue = ?').get(id) as GroundRow | undefined;
}

export function getSetting(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(db: Db, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    value,
  );
}

export function reviewerName(db: Db): string {
  return getSetting(db, 'reviewer') ?? 'reviewer';
}
