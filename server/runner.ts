import type { Db } from './db';
import { allGrounds, claimsForGround } from './store';
import { fieldState, pubsState } from './reconcile';
import {
  BraveSearch,
  ClaudeSearch,
  ParallelSearch,
  buildQueries,
  groundsInScope,
  recordCandidateUrl,
  recordQuery,
  toCtx,
  type SearchProvider,
} from './discover';
import { anthropic, anthropicAuthFailed, anthropicCredentials } from './anthropic';
import { fetchDocument, type DocumentRow } from './fetcher';
import { extractBatch, extractDocumentSync, llmBackend, SYNC_THRESHOLD } from './extract';
import { runAttractionsForGround } from './attractions';
import { GUIDE_FIELDS, type GuideField } from './fields';

export interface RunRow {
  id: number;
  scope: string;
  step: string;
  status: 'queued' | 'running' | 'paused' | 'done' | 'failed';
  counts: string;
  cost_usd: number;
  errors: string;
  created_at: string;
  finished_at: string | null;
}

interface Scope {
  grounds: string[];
  fields?: string[];
  steps?: string[];
}

const SEARCH_DELAY_MS = Number(process.env.SEARCH_DELAY_MS ?? 1100);

function getRun(db: Db, id: number): RunRow {
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow;
}

function setStatus(db: Db, id: number, status: RunRow['status']) {
  db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, id);
}

function setCounts(db: Db, id: number, counts: Record<string, unknown>) {
  db.prepare('UPDATE runs SET counts = ? WHERE id = ?').run(JSON.stringify(counts), id);
}

function addError(db: Db, id: number, msg: string) {
  const run = getRun(db, id);
  const errors = JSON.parse(run.errors) as string[];
  errors.push(msg);
  db.prepare('UPDATE runs SET errors = ? WHERE id = ?').run(JSON.stringify(errors.slice(-20)), id);
}

function addCost(db: Db, id: number, cost: number) {
  db.prepare('UPDATE runs SET cost_usd = cost_usd + ? WHERE id = ?').run(cost, id);
}

function isPaused(db: Db, id: number): boolean {
  return getRun(db, id).status === 'paused';
}

function finish(db: Db, id: number) {
  const run = getRun(db, id);
  if (run.status === 'running') {
    db.prepare("UPDATE runs SET status = 'done', finished_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  }
}

function enqueue(db: Db, step: string, scope: Scope): number {
  const info = db
    .prepare("INSERT INTO runs (scope, step, status) VALUES (?, ?, 'queued')")
    .run(JSON.stringify(scope), step);
  return Number(info.lastInsertRowid);
}

function missingSet(db: Db, groundId: string): Set<GuideField | 'pubs'> {
  const claims = claimsForGround(db, groundId);
  const missing = new Set<GuideField | 'pubs'>();
  for (const f of GUIDE_FIELDS) {
    if (fieldState(claims.filter((c) => c.subject === 'field' && c.field === f), f).state !== 'approved') {
      missing.add(f);
    }
  }
  if (pubsState(claims.filter((c) => c.subject === 'pub')).state !== 'approved') missing.add('pubs');
  return missing;
}

async function runDiscover(db: Db, run: RunRow, scope: Scope, search: SearchProvider): Promise<void> {
  const scopeFields = scope.fields?.length ? new Set(scope.fields as (GuideField | 'pubs')[]) : undefined;
  const counts = { grounds: 0, queries: 0, urls_added: 0, urls_blocked: 0, urls_known: 0 };
  const grounds = groundsInScope(db, scope.grounds);
  for (const ground of grounds) {
    const missing = missingSet(db, ground.wikidata_venue);
    const queries = buildQueries(ground, missing, scopeFields);
    for (const q of queries) {
      if (isPaused(db, run.id)) {
        setCounts(db, run.id, counts);
        return;
      }
      // Resume: skip queries this run already recorded.
      const done = db
        .prepare('SELECT 1 FROM queries WHERE run_id = ? AND ground_id = ? AND text = ?')
        .get(run.id, ground.wikidata_venue, q.text);
      if (done) continue;
      try {
        const results = await search.search(q.text);
        recordQuery(db, run.id, ground.wikidata_venue, q.fields, q.text, results.length);
        counts.queries++;
        for (const r of results) {
          switch (recordCandidateUrl(db, ground, r.url, q.text)) {
            case 'added':
              counts.urls_added++;
              break;
            case 'blocked':
              counts.urls_blocked++;
              break;
            case 'exists':
              counts.urls_known++;
              break;
          }
        }
      } catch (e) {
        addError(db, run.id, `search failed for "${q.text}": ${(e as Error).message}`);
      }
      setCounts(db, run.id, counts);
      await new Promise((r) => setTimeout(r, SEARCH_DELAY_MS));
    }
    counts.grounds++;
    setCounts(db, run.id, counts);
  }
}

async function runFetch(db: Db, run: RunRow, scope: Scope): Promise<void> {
  const counts = { fetched: 0, unchanged: 0, failed: 0, blocked: 0, total: 0 };
  const docs = db
    .prepare(
      `SELECT id FROM documents WHERE status = 'pending' AND ground_id IN (${scope.grounds.map(() => '?').join(',')}) ORDER BY id`,
    )
    .all(...scope.grounds) as { id: number }[];
  counts.total = docs.length;
  for (const { id } of docs) {
    if (isPaused(db, run.id)) {
      setCounts(db, run.id, counts);
      return;
    }
    const out = await fetchDocument(db, id);
    counts[out.status === 'failed' ? 'failed' : out.status === 'blocked' ? 'blocked' : out.status === 'unchanged' ? 'unchanged' : 'fetched']++;
    setCounts(db, run.id, counts);
  }
}

async function runExtract(db: Db, run: RunRow, scope: Scope): Promise<void> {
  const counts: { extracted: number; claims: number; dropped_unverified: number; dropped_invalid: number; errors: number; total: number; backend?: string } = { extracted: 0, claims: 0, dropped_unverified: 0, dropped_invalid: 0, errors: 0, total: 0 };
  const docs = db
    .prepare(
      `SELECT * FROM documents
       WHERE status = 'fetched' AND ground_id IN (${scope.grounds.map(() => '?').join(',')})
         AND (extracted_hash IS NULL OR extracted_hash != hash)
       ORDER BY id`,
    )
    .all(...scope.grounds) as DocumentRow[];
  counts.total = docs.length;
  setCounts(db, run.id, counts);
  const grounds = new Map(groundsInScope(db, scope.grounds).map((g) => [g.wikidata_venue, g]));
  const jobs = docs.flatMap((doc) => {
    const ground = grounds.get(doc.ground_id ?? '');
    return ground ? [{ ground, doc }] : [];
  });

  if (jobs.length === 0) return;
  const backend = llmBackend();
  counts.backend = backend.name;
  // Only Anthropic API keys can use the batches API; OAuth logins and other
  // backends always go sync.
  const canBatch = async () => {
    if (backend.name !== 'anthropic' || jobs.length <= SYNC_THRESHOLD || process.env.EXTRACT_SYNC === '1') {
      return false;
    }
    try {
      return (await anthropic()).kind === 'apiKey';
    } catch {
      return false;
    }
  };
  const runSync = async () => {
    for (const { ground, doc } of jobs) {
      if (isPaused(db, run.id)) {
        setCounts(db, run.id, counts);
        return;
      }
      const out = await extractDocumentSync(db, ground, doc);
      addCost(db, run.id, out.cost);
      if (out.error) {
        counts.errors++;
        addError(db, run.id, `extract doc ${doc.id}: ${out.error}`);
      } else {
        counts.extracted++;
        counts.claims += out.stats.inserted;
        counts.dropped_unverified += out.stats.droppedUnverified + out.stats.droppedUnsupported;
        counts.dropped_invalid += out.stats.droppedInvalid;
      }
      setCounts(db, run.id, counts);
    }
  };
  try {
    if (await canBatch()) {
      const out = await extractBatch(db, jobs, () => isPaused(db, run.id));
      addCost(db, run.id, out.cost);
      if (out.error) addError(db, run.id, out.error);
      counts.extracted = jobs.length;
      counts.claims = out.stats.inserted;
      counts.dropped_unverified = out.stats.droppedUnverified + out.stats.droppedUnsupported;
      counts.dropped_invalid = out.stats.droppedInvalid;
      setCounts(db, run.id, counts);
    } else {
      await runSync();
    }
  } catch (e) {
    // A broke API key with a claude login on the box: swap creds once and
    // retry. OAuth cannot batch, so the retry always goes sync.
    if (backend.name === 'anthropic' && (await anthropicAuthFailed(e))) {
      await runSync();
    } else {
      throw e;
    }
  }
}

const inFlight = new Set<number>();

/** Execute one run to completion (or until paused), then chain the next step. */
export async function executeRun(db: Db, runId: number, search?: SearchProvider): Promise<void> {
  if (inFlight.has(runId)) return;
  inFlight.add(runId);
  try {
    const run = getRun(db, runId);
    if (run.status !== 'queued' && run.status !== 'running') return;
    const scope = JSON.parse(run.scope) as Scope;
    setStatus(db, runId, 'running');
    try {
      switch (run.step) {
        case 'discover': {
          if (!search) {
            const parallel = process.env.PARALLEL_API_KEY;
            const brave = process.env.BRAVE_SEARCH_API_KEY;
            if (parallel) {
              search = new ParallelSearch(parallel);
            } else if (brave) {
              search = new BraveSearch(brave);
            } else if (anthropicCredentials()) {
              search = new ClaudeSearch();
            } else {
              throw new Error(
                'no search provider: set PARALLEL_API_KEY or BRAVE_SEARCH_API_KEY in .env, or add Anthropic credentials to use Claude web search',
              );
            }
          }
          await runDiscover(db, run, scope, search);
          break;
        }
        case 'fetch':
          await runFetch(db, run, scope);
          break;
        case 'extract':
          await runExtract(db, run, scope);
          break;
        case 'attractions': {
          const counts = { candidates: 0, claims: 0, dropped_unverified: 0, errors: 0, grounds: 0 };
          const wanted = new Set(scope.grounds);
          const grounds = allGrounds(db).filter((g) => wanted.has(g.wikidata_venue));
          for (const g of grounds) {
            if (isPaused(db, run.id)) break;
            const r = await runAttractionsForGround(db, g);
            counts.grounds++;
            counts.candidates += r.candidates;
            counts.claims += r.claims;
            counts.dropped_unverified += r.dropped_unverified;
            for (const e of r.errors) {
              counts.errors++;
              addError(db, run.id, `${g.venue_name}: ${e}`);
            }
            addCost(db, run.id, r.cost);
            setCounts(db, run.id, counts);
          }
          break;
        }
        default:
          throw new Error(`unknown step ${run.step}`);
      }
    } catch (e) {
      addError(db, runId, (e as Error).message);
      db.prepare("UPDATE runs SET status = 'failed', finished_at = ? WHERE id = ?").run(new Date().toISOString(), runId);
      return;
    }
    finish(db, runId);
    // Chain the pipeline: discover -> fetch -> extract for the same scope.
    const fresh = getRun(db, runId);
    if (fresh.status === 'done') {
      const next =
        run.step === 'discover' ? 'fetch' : run.step === 'fetch' ? 'extract' : run.step === 'extract' ? 'attractions' : null;
      if (next) {
        const nextId = enqueue(db, next, scope);
        void executeRun(db, nextId, search);
      }
    }
  } finally {
    inFlight.delete(runId);
  }
}

/** Kick the executor for a run. Returns immediately; work continues async. */
export function kick(db: Db, runId: number): void {
  void executeRun(db, runId).catch((e) => addError(db, runId, `runner: ${(e as Error).message}`));
}

export function pauseRun(db: Db, runId: number): void {
  const run = getRun(db, runId);
  if (run.status === 'running' || run.status === 'queued') {
    setStatus(db, runId, 'paused');
  }
}

export function resumeRun(db: Db, runId: number): void {
  const run = getRun(db, runId);
  if (run.status !== 'paused' && run.status !== 'failed') return;
  setStatus(db, runId, 'queued');
  kick(db, runId);
}

/** On boot, pick up runs that were queued or cut off mid-flight. */
export function resumePending(db: Db): void {
  const rows = db.prepare("SELECT id FROM runs WHERE status IN ('queued','running')").all() as { id: number }[];
  for (const { id } of rows) setStatus(db, id, 'queued');
  for (const { id } of rows) kick(db, id);
}
