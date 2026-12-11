import { Router, type Request, type Response } from 'express';
import type { Db } from './db';
import {
  allClaims,
  allGrounds,
  claimsForGround,
  getGround,
  getSetting,
  reviewerName,
  setSetting,
  type ClaimRow,
  type GroundRow,
} from './store';
import { fieldState, pubsState, claimStatus, type ReviewedClaim } from './reconcile';
import { GUIDE_FIELDS, FIELD_DEFS, PUB_STANCES, validateFieldValue, type GuideField, type CellState } from './fields';
import { loadTargets, importCsvFacts } from './csv';
import { exportGrounds, GROUNDS_DIR } from './export';
import { kick, pauseRun, resumeRun } from './runner';
import { classifySource, isBlockedUrl } from './classify';
import { normaliseUrl, toCtx } from './discover';
import { createShoutoutClaims } from './attractions';
import { mergeFactValues } from './extract';

function parseGround(g: GroundRow) {
  return {
    wikidata_venue: g.wikidata_venue,
    venue_name: g.venue_name,
    city: g.city,
    teams: JSON.parse(g.teams) as string[],
    competitions: JSON.parse(g.competitions) as string[],
    local_language: g.local_language,
  };
}

interface CellInfo {
  state: CellState;
  pending: number;
  approvedValue?: string | null;
}

function gridRows(db: Db) {
  const grounds = allGrounds(db);
  const byGround = new Map<string, ClaimRow[]>();
  for (const c of allClaims(db)) {
    byGround.set(c.ground_id, [...(byGround.get(c.ground_id) ?? []), c]);
  }
  return grounds.map((g) => {
    const claims = byGround.get(g.wikidata_venue) ?? [];
    const fieldClaims = claims.filter((c) => c.subject === 'field');
    const pubClaims = claims.filter((c) => c.subject === 'pub');
    const cells: Record<string, CellInfo> = {};
    for (const f of GUIDE_FIELDS) {
      const s = fieldState(
        fieldClaims.filter((c) => c.field === f),
        f,
      );
      cells[f] = { state: s.state, pending: s.pending, approvedValue: s.approvedValue };
    }
    const ps = pubsState(pubClaims);
    const as = pubsState(claims.filter((c) => c.subject === 'attraction'));
    return {
      ...parseGround(g),
      cells,
      pubs: { state: ps.state, pending: ps.pending, approved: ps.approved },
      attractions: { state: as.state, pending: as.pending, approved: as.approved },
    };
  });
}

function claimJson(c: ClaimRow) {
  return {
    id: c.id,
    value: c.value,
    quote: c.quote,
    source_url: c.source_url,
    source_kind: c.source_kind,
    source_tier: c.source_tier,
    model_confidence: c.model_confidence,
    quote_verified: c.quote_verified === null ? null : Boolean(c.quote_verified),
    checked_on: c.checked_on,
    created_at: c.created_at,
    pub_name: c.pub_name,
    status: claimStatus(c),
    decided_value: c.decided_value,
    decided_by: c.decided_by,
    decided_at: c.decided_at,
  };
}

export function createApi(db: Db): Router {
  const api = Router();

  api.get('/summary', (_req, res) => {
    const rows = gridRows(db);
    const byLeague = new Map<string, typeof rows>();
    for (const r of rows) {
      for (const league of r.competitions) {
        byLeague.set(league, [...(byLeague.get(league) ?? []), r]);
      }
    }
    const leagues = [...byLeague.entries()].map(([league, rs]) => {
      const total = rs.length * GUIDE_FIELDS.length;
      const done = rs.reduce(
        (n, r) => n + GUIDE_FIELDS.filter((f) => r.cells[f]!.state === 'approved' || r.cells[f]!.state === 'stale').length,
        0,
      );
      return { league, grounds: rs.length, pct: total ? Math.round((done / total) * 100) : 0 };
    });
    const fields = GUIDE_FIELDS.map((f) => {
      const done = rows.filter((r) => r.cells[f]!.state === 'approved' || r.cells[f]!.state === 'stale').length;
      return { field: f, pct: rows.length ? Math.round((done / rows.length) * 100) : 0 };
    });
    res.json({ grounds: rows.length, leagues, fields });
  });

  api.get('/grounds', (req, res) => {
    let rows = gridRows(db);
    const { league, team, status } = req.query as Record<string, string | undefined>;
    if (league) rows = rows.filter((r) => r.competitions.includes(league));
    if (team) {
      const t = team.toLowerCase();
      rows = rows.filter(
        (r) => r.teams.some((x) => x.toLowerCase().includes(t)) || r.venue_name.toLowerCase().includes(t),
      );
    }
    if (status) {
      rows = rows.filter((r) =>
        GUIDE_FIELDS.some((f) => r.cells[f]!.state === status) || r.pubs.state === status,
      );
    }
    res.json(rows);
  });

  api.get('/grounds/:q', (req, res) => {
    const g = getGround(db, req.params.q);
    if (!g) return res.status(404).json({ error: 'unknown ground' });
    const claims = claimsForGround(db, req.params.q);
    const fieldClaims = claims.filter((c) => c.subject === 'field');
    const fields: Record<string, unknown> = {};
    for (const f of GUIDE_FIELDS) {
      const group = fieldClaims.filter((c) => c.field === f);
      const s = fieldState(group, f);
      fields[f] = {
        state: s.state,
        approvedValue: s.approvedValue,
        checked_on: s.checkedOn,
        approved_by: s.approvedBy,
        candidates: group.map(claimJson),
      };
    }
    // Pub claims grouped by pub name, each group a candidate pub.
    const pubGroups = new Map<string, { name: string; claims: ReturnType<typeof claimJson>[] }>();
    for (const c of claims.filter((x) => x.subject === 'pub')) {
      const payload = JSON.parse(c.value) as { name?: string };
      const key = (payload.name ?? c.pub_name ?? '').trim().toLowerCase();
      const entry = pubGroups.get(key) ?? { name: payload.name ?? c.pub_name ?? '', claims: [] };
      entry.claims.push(claimJson(c));
      pubGroups.set(key, entry);
    }
    // Attractions grouped by name, with their shoutout candidates attached.
    const attrGroups = new Map<string, { name: string; claims: ReturnType<typeof claimJson>[]; shoutouts: ReturnType<typeof claimJson>[] }>();
    for (const c of claims.filter((x) => x.subject === 'attraction')) {
      const payload = JSON.parse(c.value) as { name?: string };
      const key = (payload.name ?? c.pub_name ?? '').trim().toLowerCase();
      const entry = attrGroups.get(key) ?? { name: payload.name ?? c.pub_name ?? '', claims: [], shoutouts: [] };
      entry.claims.push(claimJson(c));
      attrGroups.set(key, entry);
    }
    for (const c of claims.filter((x) => x.subject === 'shoutout')) {
      const key = (c.pub_name ?? '').trim().toLowerCase();
      const entry = attrGroups.get(key);
      if (entry) entry.shoutouts.push(claimJson(c));
    }
    const documents = db
      .prepare(
        'SELECT id, url, status, http_status, source_query, fetched_at, error FROM documents WHERE ground_id = ? ORDER BY id DESC LIMIT 200',
      )
      .all(req.params.q);
    res.json({ ground: parseGround(g), fields, pubs: [...pubGroups.values()], attractions: [...attrGroups.values()], documents });
  });

  api.post('/grounds/:q/documents', (req, res) => {
    const g = getGround(db, req.params.q);
    if (!g) return res.status(404).json({ error: 'unknown ground' });
    const url = normaliseUrl(String(req.body?.url ?? ''));
    if (!url) return res.status(400).json({ error: 'bad url' });
    if (isBlockedUrl(url)) return res.status(400).json({ error: 'that source is blocked by the tool rules' });
    const { tier } = classifySource(url, JSON.parse(g.teams));
    const info = db
      .prepare(
        `INSERT INTO documents (url, ground_id, source_tier, status, source_query)
         VALUES (?, ?, ?, 'pending', 'manual') ON CONFLICT(url) DO NOTHING`,
      )
      .run(url, req.params.q, tier);
    if (info.changes === 0) return res.json({ id: null, note: 'already known' });
    res.json({ id: info.lastInsertRowid });
  });

  api.post('/claims', (req, res) => {
    const { ground_id, subject, field, value, quote, source_url, source_kind, pub } = req.body ?? {};
    const g = getGround(db, ground_id);
    if (!g) return res.status(400).json({ error: 'unknown ground' });
    if (subject === 'field') {
      if (!GUIDE_FIELDS.includes(field)) return res.status(400).json({ error: `unknown field ${field}` });
      const v = validateFieldValue(field as GuideField, value);
      if (!v.ok) return res.status(400).json({ error: v.error });
      const info = db
        .prepare(
          `INSERT INTO claims (ground_id, subject, field, value, quote, source_url, source_kind, source_tier)
           VALUES (?, 'field', ?, ?, ?, ?, ?, ?)`,
        )
        .run(ground_id, field, String(v.value), quote ?? '', source_url || `urn:manual:${reviewerName(db)}`, source_kind ?? 'manual', 1);
      return res.json({ id: info.lastInsertRowid });
    }
    if (subject === 'pub') {
      if (!pub?.name?.trim() || !PUB_STANCES.includes(pub.stance)) {
        return res.status(400).json({ error: 'pub needs a name and a valid stance' });
      }
      const payload: Record<string, unknown> = { name: pub.name.trim(), stance: pub.stance };
      for (const k of ['address', 'note', 'osm_id'] as const) {
        if (pub[k]) payload[k] = String(pub[k]).trim();
      }
      for (const k of ['lat', 'lng', 'walk_minutes'] as const) {
        if (pub[k] !== undefined && pub[k] !== '') {
          const n = Number(pub[k]);
          if (!Number.isFinite(n)) return res.status(400).json({ error: `bad ${k}` });
          payload[k] = n;
        }
      }
      const info = db
        .prepare(
          `INSERT INTO claims (ground_id, subject, pub_name, value, quote, source_url, source_kind, source_tier)
           VALUES (?, 'pub', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ground_id,
          payload.name as string,
          JSON.stringify(payload),
          quote ?? '',
          source_url || `urn:manual:${reviewerName(db)}`,
          source_kind ?? 'manual',
          1,
        );
      return res.json({ id: info.lastInsertRowid });
    }
    res.status(400).json({ error: 'subject must be field or pub' });
  });

  api.post('/claims/:id/decision', (req, res) => {
    const claim = db.prepare('SELECT * FROM claims WHERE id = ?').get(req.params.id) as { id: number; subject: string; field: string | null; ground_id: string } | undefined;
    if (!claim) return res.status(404).json({ error: 'unknown claim' });
    const { action, value, reason } = req.body ?? {};
    if (action !== 'approved' && action !== 'rejected') {
      return res.status(400).json({ error: 'action must be approved or rejected' });
    }
    let decidedValue: string | null = null;
    if (action === 'approved' && value !== undefined && value !== null && value !== '') {
      if (claim.subject === 'field') {
        const v = validateFieldValue(claim.field as GuideField, value);
        if (!v.ok) return res.status(400).json({ error: v.error });
        decidedValue = String(v.value);
      } else {
        decidedValue = typeof value === 'string' ? value : JSON.stringify(value);
      }
    }
    db.prepare('INSERT INTO decisions (claim_id, action, value, reason, decided_by) VALUES (?, ?, ?, ?, ?)').run(
      claim.id,
      action,
      decidedValue,
      reason ?? null,
      req.body?.decided_by || reviewerName(db),
    );
    // Approved a rivalry attraction? Have Claude draft shoutouts in the
    // background; each still needs approval like everything else.
    if (claim.subject === 'attraction' && action === 'approved') {
      void createShoutoutClaims(db, claim.ground_id, claim.id).catch((e) =>
        console.warn(`shoutout drafting failed for claim ${claim.id}:`, (e as Error).message),
      );
    }
    res.json({ ok: true });
  });

  // "Three more options" for an attraction's shoutouts.
  // Merge several same-fact claim phrasings into one suggested value. A
  // draft only - the reviewer still approves or edits it before it counts.
  api.post('/claims/merge', async (req, res) => {
    const ids = req.body?.ids as number[] | undefined;
    if (!Array.isArray(ids) || ids.length < 2) {
      return res.status(400).json({ error: 'need at least two claim ids' });
    }
    const rows = db
      .prepare(`SELECT * FROM claims WHERE id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids) as { id: number; field: string | null; value: string; quote: string | null }[];
    if (rows.length !== ids.length) return res.status(404).json({ error: 'unknown claim' });
    const label = rows[0]!.field ? (FIELD_DEFS[rows[0]!.field as GuideField]?.label ?? rows[0]!.field) : 'fact';
    try {
      const r = await mergeFactValues(
        label,
        rows.map((r2) => ({ value: r2.value, quote: r2.quote ?? '' })),
      );
      res.json(r);
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  api.post('/grounds/:q/claims/:id/more-shoutouts', async (req, res) => {
    try {
      const r = await createShoutoutClaims(db, req.params.q, Number(req.params.id));
      res.json(r);
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  // Find attractions for one ground on demand.
  api.post('/grounds/:q/attractions', (req, res) => {
    const g = getGround(db, req.params.q);
    if (!g) return res.status(404).json({ error: 'unknown ground' });
    const info = db
      .prepare("INSERT INTO runs (scope, step, status) VALUES (?, 'attractions', 'queued')")
      .run(JSON.stringify({ grounds: [req.params.q] }));
    const runId = Number(info.lastInsertRowid);
    kick(db, runId);
    res.json({ run: runId });
  });

  api.post('/grounds/:q/refetch', (req, res) => {
    const g = getGround(db, req.params.q);
    if (!g) return res.status(404).json({ error: 'unknown ground' });
    const n = db
      .prepare("UPDATE documents SET status = 'pending', error = NULL WHERE ground_id = ? AND status = 'failed'")
      .run(req.params.q).changes;
    const info = db
      .prepare("INSERT INTO runs (scope, step, status) VALUES (?, 'fetch', 'queued')")
      .run(JSON.stringify({ grounds: [req.params.q] }));
    const runId = Number(info.lastInsertRowid);
    kick(db, runId);
    res.json({ reset: n, run: runId });
  });

  api.post('/grounds/:q/approve-all', (req, res) => {
    const pending = claimsForGround(db, req.params.q).filter((c) => claimStatus(c) === 'pending');
    const insert = db.prepare(
      'INSERT INTO decisions (claim_id, action, decided_by) VALUES (?, \'approved\', ?)',
    );
    const who = req.body?.decided_by || reviewerName(db);
    const tx = db.transaction(() => {
      for (const c of pending) insert.run(c.id, who);
    });
    tx();
    res.json({ approved: pending.length });
  });

  api.post('/import', (_req, res) => {
    const loaded = loadTargets(db);
    const report = importCsvFacts(db);
    recordRun(db, 'import', { step: 'import' }, 'done', { grounds: loaded, ...report });
    res.json({ grounds: loaded, ...report });
  });

  api.post('/export', (req, res) => {
    const report = exportGrounds(db, GROUNDS_DIR, { ground: req.body?.ground });
    recordRun(db, 'export', { step: 'export', ground: req.body?.ground }, 'done', {
      written: report.written.length,
      skipped: report.skipped.length,
      errors: report.errors.length,
    });
    res.json(report);
  });

  api.get('/runs', (_req, res) => {
    res.json(db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 100').all());
  });

  api.post('/runs', (req, res) => {
    // Queue a research run for the selected scope and kick the executor.
    // discover chains into fetch and extract for the same scope.
    const scope = { grounds: req.body?.grounds ?? [], fields: req.body?.fields ?? [] };
    const info = db
      .prepare('INSERT INTO runs (scope, step, status) VALUES (?, ?, \'queued\')')
      .run(JSON.stringify(scope), 'discover');
    const id = Number(info.lastInsertRowid);
    kick(db, id);
    res.json({ id });
  });

  api.post('/runs/:id/pause', (req, res) => {
    pauseRun(db, Number(req.params.id));
    res.json({ ok: true });
  });

  api.post('/runs/:id/resume', (req, res) => {
    resumeRun(db, Number(req.params.id));
    res.json({ ok: true });
  });

  api.get('/settings/:key', (req, res) => {
    res.json({ value: getSetting(db, req.params.key) });
  });
  api.put('/settings/:key', (req, res) => {
    setSetting(db, req.params.key, String(req.body?.value ?? ''));
    res.json({ ok: true });
  });

  api.use((err: Error, _req: Request, res: Response, _next: () => void) => {
    res.status(500).json({ error: err.message });
  });

  return api;
}

function recordRun(db: Db, step: string, scope: unknown, status: string, counts: unknown) {
  db.prepare('INSERT INTO runs (scope, step, status, counts, finished_at) VALUES (?, ?, ?, ?, ?)').run(
    JSON.stringify(scope),
    step,
    status,
    JSON.stringify(counts),
    new Date().toISOString(),
  );
}
