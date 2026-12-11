import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DB_PATH = process.env.DB_PATH ?? path.join(ROOT, 'data', 'stadium-crawl.sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS grounds (
  wikidata_venue TEXT PRIMARY KEY,
  venue_name TEXT NOT NULL,
  city TEXT,
  teams TEXT NOT NULL DEFAULT '[]',
  competitions TEXT NOT NULL DEFAULT '[]',
  local_language TEXT,
  lat REAL,
  lng REAL
);
CREATE TABLE IF NOT EXISTS queries (
  id INTEGER PRIMARY KEY,
  ground_id TEXT NOT NULL,
  field TEXT,
  text TEXT NOT NULL,
  run_at TEXT NOT NULL,
  result_count INTEGER NOT NULL DEFAULT 0,
  run_id INTEGER
);
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  ground_id TEXT,
  source_tier INTEGER,
  fetched_at TEXT,
  text TEXT,
  hash TEXT,
  language TEXT,
  http_status INTEGER,
  published TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  source_query TEXT,
  error TEXT,
  extracted_hash TEXT,
  checked_at TEXT
);
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY,
  ground_id TEXT NOT NULL REFERENCES grounds(wikidata_venue),
  subject TEXT NOT NULL CHECK (subject IN ('field','pub','attraction','shoutout')),
  field TEXT,
  pub_name TEXT,
  value TEXT NOT NULL,
  quote TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_tier INTEGER,
  document_id INTEGER REFERENCES documents(id),
  model_confidence REAL,
  quote_verified INTEGER,
  checked_on TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_claims_ground ON claims(ground_id, subject, field);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY,
  claim_id INTEGER NOT NULL REFERENCES claims(id),
  action TEXT NOT NULL CHECK (action IN ('approved','rejected')),
  value TEXT,
  reason TEXT,
  decided_by TEXT NOT NULL,
  decided_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_decisions_claim ON decisions(claim_id, decided_at);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL,
  step TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','paused','done','failed')),
  counts TEXT NOT NULL DEFAULT '{}',
  cost_usd REAL NOT NULL DEFAULT 0,
  errors TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export type Db = Database.Database;

function ensureColumn(db: Db, table: string, column: string, ddl: string): void {
  const cols = db.pragma(`table_info(${table})`) as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

export function openDb(dbPath: string = DB_PATH): Db {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  // Migrations for databases created before the fetch pipeline existed.
  ensureColumn(db, 'documents', 'status', "status TEXT NOT NULL DEFAULT 'pending'");
  ensureColumn(db, 'documents', 'source_query', 'source_query TEXT');
  ensureColumn(db, 'documents', 'error', 'error TEXT');
  ensureColumn(db, 'documents', 'extracted_hash', 'extracted_hash TEXT');
  ensureColumn(db, 'documents', 'checked_at', 'checked_at TEXT');
  ensureColumn(db, 'queries', 'run_id', 'run_id INTEGER');
  ensureColumn(db, 'grounds', 'lat', 'lat REAL');
  ensureColumn(db, 'grounds', 'lng', 'lng REAL');
  widenClaimsSubjectCheck(db);
  return db;
}

// SQLite cannot alter a CHECK constraint; rebuild the table when an older
// schema lacks 'attraction' in the subject list.
function widenClaimsSubjectCheck(db: Db): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'claims'")
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'attraction'")) return;
  db.pragma('foreign_keys = OFF');
  db.exec(`
    BEGIN;
    CREATE TABLE claims_new (
      id INTEGER PRIMARY KEY,
      ground_id TEXT NOT NULL REFERENCES grounds(wikidata_venue),
      subject TEXT NOT NULL CHECK (subject IN ('field','pub','attraction','shoutout')),
      field TEXT,
      pub_name TEXT,
      value TEXT NOT NULL,
      quote TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_tier INTEGER,
      document_id INTEGER REFERENCES documents(id),
      model_confidence REAL,
      quote_verified INTEGER,
      checked_on TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    INSERT INTO claims_new SELECT * FROM claims;
    DROP TABLE claims;
    ALTER TABLE claims_new RENAME TO claims;
    CREATE INDEX IF NOT EXISTS idx_claims_ground ON claims(ground_id, subject, field);
    COMMIT;
  `);
  db.pragma('foreign_keys = ON');
}
