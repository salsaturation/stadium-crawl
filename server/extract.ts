import Anthropic from '@anthropic-ai/sdk';
import { anthropic, anthropicAuthFailed, anthropicCredentials } from './anthropic';
import type { Db } from './db';
import type { DocumentRow } from './fetcher';
import type { GroundCtx } from './discover';
import { classifySource } from './classify';
import { verifyQuote } from './quotes';
import { fieldSupportProblem, pubSupportProblem } from './support';
import { GUIDE_FIELDS, PUB_STANCES, validateFieldValue, type GuideField } from './fields';

export const EXTRACTION_MODEL = process.env.ANTHROPIC_MODEL ?? 'claude-opus-5-5';
// Only the opus line supports output_config.effort today.
const EFFORT = EXTRACTION_MODEL.includes('opus') ? ('low' as const) : undefined;
const BATCH_POLL_MS = 15000;
const BATCH_TIMEOUT_MS = 30 * 60 * 1000;
/** Small scopes use sync calls so single-ground tuning returns quickly. */
export const SYNC_THRESHOLD = Number(process.env.EXTRACT_SYNC_THRESHOLD ?? 5);
const MAX_PAGE_CHARS = 30000;

// Rough per-million-token pricing for cost display (spec section 7).
// Input/output for Opus-class models; batches are half price; cached reads
// are a tenth of input.
const PRICE_PER_MTOK = { input: 4, output: 20, cacheRead: 0.4 };
const BATCH_DISCOUNT = 0.5;

const EXTRACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['language', 'claims', 'pubs'],
  properties: {
    language: { type: 'string', description: 'Main page language, BCP-47 code like en or de' },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field', 'value', 'quote', 'confidence'],
        properties: {
          field: { type: 'string', enum: [...GUIDE_FIELDS] },
          value: { type: ['string', 'integer', 'number'] },
          quote: { type: 'string', description: 'The exact sentence from the page text that proves this fact, verbatim' },
          confidence: { type: 'number', description: '0 to 1' },
          published: { type: 'string', description: 'Page publish or update date YYYY-MM-DD if visible' },
        },
      },
    },
    pubs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'stance', 'quote', 'confidence'],
        properties: {
          name: { type: 'string' },
          stance: { type: 'string', enum: [...PUB_STANCES] },
          quote: { type: 'string', description: 'The exact sentence from the page text supporting the stance' },
          note: { type: 'string', description: 'Short practical note, under 100 characters' },
          confidence: { type: 'number', description: '0 to 1' },
        },
      },
    },
  },
} as const;

const SYSTEM_PROMPT = `You extract away-day facts for a football ground from a web page's text.

Rules:
- Report only facts that are literally on this page about this specific ground.
- For every claim, "quote" must be the exact sentence from the page text, copied verbatim. If you cannot quote it, do not claim it.
- Fields: ${GUIDE_FIELDS.join(', ')}. Skip any field the page does not mention. Never guess.
- cashless, alcohol_sold, alcohol_in_view take only their enum values. holdback_minutes is a whole number. away_meeting_lat/lng are decimal degrees.
- Pubs: name pubs or bars the page mentions in relation to this ground, with stance away (welcomes away fans), home (home fans' pub), neutral (mixed) or avoid (an away fan should not go in, e.g. home ultras' bar). Only label "avoid" when the page clearly says so.
- The value must say only what the quote says: keep the page's own words for places (an entrance is not a block), add no numbers, ages or limits the quote does not contain.
- away_meeting_point is only a place the page says visiting fans meet, gather or are escorted from; a pub that is merely popular is a pub, not a meeting point.
- A pub's quote must itself say whose pub it is (away, home, mixed, avoid). Skip notices for a single match ("for this fixture", "on Sunday"): they are not standing arrangements.
- Facts only, in plain short English. If the page is not about this ground, return empty lists.`;

interface ExtractedClaim {
  field: string;
  value: string | number;
  quote: string;
  confidence: number;
  published?: string;
}
interface ExtractedPub {
  name: string;
  stance: string;
  quote: string;
  note?: string;
  confidence: number;
}
export interface ExtractionResult {
  language: string;
  claims: ExtractedClaim[];
  pubs: ExtractedPub[];
}

export interface ClaimInsert {
  inserted: number;
  droppedUnverified: number;
  droppedInvalid: number;
  /** Quote is on the page but does not say what the claim says. */
  droppedUnsupported: number;
}

/**
 * Turn a parsed extraction into claims rows. The quote check is the guard:
 * any fact whose quote is not verbatim in the page text is dropped, never
 * stored. Exported as a pure function for tests.
 */
export function extractionToClaims(parsed: ExtractionResult, pageText: string): {
  fieldClaims: { field: GuideField; value: string; quote: string; confidence: number; published?: string }[];
  pubClaims: { name: string; stance: string; note?: string; quote: string; confidence: number }[];
  stats: ClaimInsert;
} {
  const stats: ClaimInsert = { inserted: 0, droppedUnverified: 0, droppedInvalid: 0, droppedUnsupported: 0 };
  const fieldClaims: ReturnType<typeof extractionToClaims>['fieldClaims'] = [];
  const pubClaims: ReturnType<typeof extractionToClaims>['pubClaims'] = [];

  for (const c of parsed.claims ?? []) {
    const field = c.field as GuideField;
    if (!GUIDE_FIELDS.includes(field)) {
      stats.droppedInvalid++;
      continue;
    }
    const v = validateFieldValue(field, c.value);
    if (!v.ok) {
      stats.droppedInvalid++;
      continue;
    }
    if (!verifyQuote(c.quote ?? '', pageText)) {
      stats.droppedUnverified++;
      continue;
    }
    if (fieldSupportProblem(field, v.value!, c.quote)) {
      stats.droppedUnsupported++;
      continue;
    }
    fieldClaims.push({ field, value: String(v.value), quote: c.quote, confidence: c.confidence, published: c.published });
    stats.inserted++;
  }

  for (const p of parsed.pubs ?? []) {
    if (!p.name?.trim() || !PUB_STANCES.includes(p.stance as never)) {
      stats.droppedInvalid++;
      continue;
    }
    if (!verifyQuote(p.quote ?? '', pageText)) {
      stats.droppedUnverified++;
      continue;
    }
    if (pubSupportProblem(p.stance, p.quote)) {
      stats.droppedUnsupported++;
      continue;
    }
    pubClaims.push({
      name: p.name.trim(),
      stance: p.stance,
      note: p.note?.slice(0, 100),
      quote: p.quote,
      confidence: p.confidence,
    });
    stats.inserted++;
  }
  return { fieldClaims, pubClaims, stats };
}

/**
 * Merge several phrasings of the same fact into one suggested value. The
 * result is a draft for a human to approve - it is never stored or exported
 * on its own, because merged text has no single verbatim quote.
 */
export async function mergeFactValues(
  fieldLabel: string,
  items: { value: string; quote: string }[],
): Promise<{ merged: string; cost: number }> {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['merged'],
    properties: {
      merged: { type: 'string', description: 'One value combining the facts, under 240 characters' },
    },
  };
  const msg = await betaCreateWithRetry({
    model: EXTRACTION_MODEL,
    max_tokens: 300,
    betas: ['structured-outputs-2025-11-13'],
    system:
      `You merge several phrasings of the SAME fact for a ground-guide field (${fieldLabel}) into one accurate value. ` +
      'Use only facts present in the candidates and their quotes - never add, infer or drop a qualifier. ' +
      'Prefer the most complete phrasing; fold in extra detail only when another candidate states it. ' +
      'UK English, plain short words, no dashes.',
    messages: [
      {
        role: 'user',
        content: items
          .map((i, n) => `Candidate ${n + 1}: "${i.value}"\nQuote: "${i.quote || 'none'}"`)
          .join('\n\n'),
      },
    ],
    output_config: { format: { type: 'json_schema', schema } },
  });
  let merged = '';
  try {
    merged = ((JSON.parse(textOf(msg)) as { merged?: string }).merged ?? '').trim().slice(0, 240);
  } catch {
    /* empty draft */
  }
  return { merged, cost: usageCost(msg.usage, false) };
}

/** Beta messages.create with 429 backoff and one credential swap on auth errors. */
export async function betaCreateWithRetry(params: unknown): Promise<Anthropic.Message> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return (await (await anthropic()).client.beta.messages.create(params as never)) as unknown as Anthropic.Message;
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 429 && attempt < 3) {
        const retryAfter = Number(
          (e as { headers?: { get?: (k: string) => string | null } }).headers?.get?.('retry-after'),
        );
        const waitMs = Math.min(Math.max(retryAfter || 0, 15), 90) * 1000;
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      if (await anthropicAuthFailed(e)) continue;
      throw e;
    }
  }
  throw new Error('extraction retries exhausted');
}

const anthropicBackend: LlmBackend = {
  name: 'anthropic',
  async call(ground, doc) {
    const msg = await betaCreateWithRetry(requestParams(ground, doc));
    return { parsed: parseExtraction(textOf(msg)), cost: usageCost(msg.usage, false) };
  },
};

function userContent(ground: GroundCtx, doc: DocumentRow): string {
  return [
    `Ground: ${ground.venue_name} in ${ground.city ?? 'unknown city'}, home of ${ground.teams.join(', ') || 'unknown'} (${ground.wikidata_venue}).`,
    `Page URL: ${doc.url}`,
    '',
    'PAGE TEXT:',
    (doc.text ?? '').slice(0, MAX_PAGE_CHARS),
  ].join('\n');
}

function requestParams(ground: GroundCtx, doc: DocumentRow) {
  return {
    model: EXTRACTION_MODEL,
    max_tokens: 4096,
    betas: ['structured-outputs-2025-11-13'],
    system: [
      {
        type: 'text' as const,
        text: SYSTEM_PROMPT,
        cache_control: { type: 'ephemeral' as const },
      },
    ],
    output_config: {
      ...(EFFORT ? { effort: EFFORT } : {}),
      format: { type: 'json_schema' as const, schema: EXTRACTION_SCHEMA },
    },
    messages: [{ role: 'user' as const, content: userContent(ground, doc) }],
  };
}

function textOf(message: Anthropic.Message): string {
  return message.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function usageCost(u: Anthropic.Usage, batched: boolean): number {
  const m = batched ? BATCH_DISCOUNT : 1;
  return (
    ((u.input_tokens ?? 0) * PRICE_PER_MTOK.input +
      (u.cache_read_input_tokens ?? 0) * PRICE_PER_MTOK.cacheRead +
      (u.output_tokens ?? 0) * PRICE_PER_MTOK.output) /
    1e6
  ) * m;
}

function parseExtraction(text: string): ExtractionResult | null {
  try {
    const data = JSON.parse(text) as ExtractionResult;
    if (!Array.isArray(data.claims) || !Array.isArray(data.pubs)) return null;
    return data;
  } catch {
    // Fall back to the first JSON object in the text.
    const m = /\{[\s\S]*\}/.exec(text);
    if (!m) return null;
    try {
      return JSON.parse(m[0]) as ExtractionResult;
    } catch {
      return null;
    }
  }
}

function storeExtraction(
  db: Db,
  ground: GroundCtx,
  doc: DocumentRow,
  parsed: ExtractionResult,
): ClaimInsert {
  const { fieldClaims, pubClaims, stats } = extractionToClaims(parsed, doc.text ?? '');
  const { kind, tier } = classifySource(doc.url, ground.teams);
  const insert = db.prepare(
    `INSERT INTO claims (ground_id, subject, field, pub_name, value, quote, source_url, source_kind, source_tier, document_id, model_confidence, quote_verified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  for (const c of fieldClaims) {
    insert.run(ground.wikidata_venue, 'field', c.field, null, c.value, c.quote, doc.url, kind, tier, doc.id, c.confidence);
  }
  for (const p of pubClaims) {
    insert.run(
      ground.wikidata_venue,
      'pub',
      null,
      p.name,
      JSON.stringify({ name: p.name, stance: p.stance, ...(p.note ? { note: p.note } : {}) }),
      p.quote,
      doc.url,
      kind,
      tier,
      doc.id,
      p.confidence,
    );
  }
  db.prepare('UPDATE documents SET extracted_hash = ?, language = COALESCE(?, language), published = COALESCE(?, published) WHERE id = ?').run(
    doc.hash,
    parsed.language ?? null,
    parsed.claims?.find((c) => c.published)?.published ?? null,
    doc.id,
  );
  return stats;
}

export interface ExtractOutcome {
  stats: ClaimInsert;
  cost: number;
  error?: string;
}

interface LlmCallResult {
  parsed: ExtractionResult | null;
  cost: number;
  error?: string;
}

export interface LlmBackend {
  name: string;
  call(ground: GroundCtx, doc: DocumentRow): Promise<LlmCallResult>;
}

const GEMINI_MODEL = process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';

/** Gemini's responseSchema accepts only a subset of JSON Schema keys. */
function geminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(geminiSchema);
  if (node && typeof node === 'object') {
    const ALLOWED = new Set(['type', 'format', 'description', 'nullable', 'enum', 'required', 'properties', 'items']);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (ALLOWED.has(k)) out[k] = geminiSchema(v);
    }
    return out;
  }
  return node;
}

const geminiBackend: LlmBackend = {
  name: 'gemini',
  async call(ground, doc) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) return { parsed: null, cost: 0, error: 'GEMINI_API_KEY is not set' };
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: 'POST',
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ role: 'user', parts: [{ text: userContent(ground, doc) }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: geminiSchema(EXTRACTION_SCHEMA),
          },
        }),
        signal: AbortSignal.timeout(120000),
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { parsed: null, cost: 0, error: `Gemini HTTP ${res.status} ${body.slice(0, 200)}` };
    }
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (!text) return { parsed: null, cost: 0, error: 'empty Gemini response' };
    return { parsed: parseExtraction(text), cost: 0 };
  },
};

export function llmBackend(): LlmBackend {
  const want = process.env.EXTRACT_PROVIDER;
  if (want === 'gemini') return geminiBackend;
  if (want === 'anthropic') return anthropicBackend;
  // Default: anthropic when it has credentials, otherwise gemini if a key exists.
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || anthropicCredentials()) {
    return anthropicBackend;
  }
  return process.env.GEMINI_API_KEY ? geminiBackend : anthropicBackend;
}

export async function extractDocumentSync(db: Db, ground: GroundCtx, doc: DocumentRow): Promise<ExtractOutcome> {
  const empty = { inserted: 0, droppedUnverified: 0, droppedInvalid: 0, droppedUnsupported: 0 };
  try {
    const r = await llmBackend().call(ground, doc);
    if (r.error) return { stats: empty, cost: r.cost, error: r.error };
    if (!r.parsed) return { stats: empty, cost: r.cost, error: 'unparseable response' };
    return { stats: storeExtraction(db, ground, doc, r.parsed), cost: r.cost };
  } catch (e) {
    return { stats: empty, cost: 0, error: (e as Error).message };
  }
}

/**
 * Extract a batch of documents via the Message Batches API (half price).
 * shouldStop is checked between polls; when it fires the batch is cancelled
 * and the documents stay un-extracted for the next run.
 */
export async function extractBatch(
  db: Db,
  jobs: { ground: GroundCtx; doc: DocumentRow }[],
  shouldStop: () => boolean,
): Promise<{ stats: ClaimInsert; cost: number; error?: string }> {
  const stats: ClaimInsert = { inserted: 0, droppedUnverified: 0, droppedInvalid: 0, droppedUnsupported: 0 };
  let cost = 0;
  const client = (await anthropic()).client;
  const batch = await client.beta.messages.batches.create({
    betas: ['structured-outputs-2025-11-13'],
    requests: jobs.map(({ ground, doc }) => ({
      custom_id: `doc-${doc.id}`,
      params: requestParams(ground, doc) as never,
    })),
  });
  const deadline = Date.now() + BATCH_TIMEOUT_MS;
  let status = batch.processing_status;
  while (status !== 'ended') {
    if (shouldStop()) {
      await client.beta.messages.batches.cancel(batch.id).catch(() => {});
      return { stats, cost, error: 'batch cancelled on pause' };
    }
    if (Date.now() > deadline) {
      await client.beta.messages.batches.cancel(batch.id).catch(() => {});
      return { stats, cost, error: 'batch timed out' };
    }
    await new Promise((r) => setTimeout(r, BATCH_POLL_MS));
    status = (await client.beta.messages.batches.retrieve(batch.id)).processing_status;
  }
  const byId = new Map<string, { ground: GroundCtx; doc: DocumentRow }>(
    jobs.map(({ ground, doc }) => [`doc-${doc.id}`, { ground, doc }]),
  );
  for await (const item of await client.beta.messages.batches.results(batch.id)) {
    const job = byId.get(item.custom_id);
    if (!job) continue;
    if (item.result.type === 'succeeded') {
      const msg = item.result.message as unknown as Anthropic.Message;
      cost += usageCost(msg.usage, true);
      const parsed = parseExtraction(textOf(msg));
      if (!parsed) {
        stats.droppedInvalid++;
        continue;
      }
      const s = storeExtraction(db, job.ground, job.doc, parsed);
      stats.inserted += s.inserted;
      stats.droppedUnverified += s.droppedUnverified;
      stats.droppedUnsupported += s.droppedUnsupported;
      stats.droppedInvalid += s.droppedInvalid;
    } else {
      stats.droppedInvalid++;
    }
  }
  return { stats, cost };
}
