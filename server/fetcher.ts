import crypto from 'node:crypto';
import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import type { Db } from './db';
import { isPathAllowed, robotsFor } from './robots';

export const USER_AGENT =
  'stadium-crawl/0.1 (+https://github.com/salsaturation/stadium-crawl) local research tool';

const HOST_DELAY_MS = Number(process.env.FETCH_DELAY_MS ?? 2000);
const FETCH_TIMEOUT_MS = 20000;
const MAX_TEXT_CHARS = 40000;

const lastHit = new Map<string, number>();

async function waitTurn(host: string, extraDelay: number | null): Promise<void> {
  const minGap = Math.max(HOST_DELAY_MS, (extraDelay ?? 0) * 1000);
  const prev = lastHit.get(host) ?? 0;
  const wait = prev + minGap - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastHit.set(host, Date.now());
}

export interface DocumentRow {
  id: number;
  url: string;
  ground_id: string | null;
  source_tier: number | null;
  status: string;
  http_status: number | null;
  text: string | null;
  hash: string | null;
  language: string | null;
  published: string | null;
  fetched_at: string | null;
  checked_at: string | null;
  extracted_hash: string | null;
  source_query: string | null;
  error: string | null;
}

export function stripHtml(html: string): string {
  const { document } = parseHTML(html);
  document.querySelectorAll('script,style,noscript,svg,iframe,form,nav,footer,header').forEach((el) => el.remove());
  const text = (document.documentElement?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return text;
}

/** Text out of a PDF (club booklets and police notices are usually PDFs). */
export async function pdfToText(buf: Uint8Array): Promise<string> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await getDocument({ data: buf }).promise;
  const parts: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    parts.push(tc.items.map((it) => ('str' in it ? it.str : '')).join(' '));
    if (parts.join(' ').length >= MAX_TEXT_CHARS) break;
  }
  return parts
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

/** Main-content text via Readability, with a blunt strip as fallback. */
export function htmlToText(html: string, url: string): string {
  try {
    const { document } = parseHTML(html);
    const article = new Readability(document, { charThreshold: 200 }).parse();
    const text = (article?.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text.length > 200) return text.slice(0, MAX_TEXT_CHARS);
  } catch {
    // fall through to the blunt strip
  }
  return stripHtml(html).slice(0, MAX_TEXT_CHARS);
}

export interface FetchOutcome {
  status: 'fetched' | 'unchanged' | 'failed' | 'blocked';
  httpStatus?: number;
  error?: string;
  changed?: boolean;
}

const ok = (r: { status: number }) => r.status >= 200 && r.status < 300;

/**
 * Fetch one pending document row politely: robots.txt first, one request at a
 * time per host, plain user agent, cache by content hash so unchanged pages
 * are skipped on re-runs.
 */
export async function fetchDocument(
  db: Db,
  docId: number,
  fetchFn: typeof fetch = fetch,
): Promise<FetchOutcome> {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId) as DocumentRow | undefined;
  if (!doc) return { status: 'failed', error: 'unknown document' };

  const now = () => new Date().toISOString();
  const mark = (fields: Record<string, unknown>) => {
    const sets = Object.keys(fields)
      .map((k) => `${k} = ?`)
      .join(', ');
    db.prepare(`UPDATE documents SET ${sets} WHERE id = ?`).run(...Object.values(fields), docId);
  };

  let url: URL;
  try {
    url = new URL(doc.url);
  } catch {
    mark({ status: 'failed', error: 'bad url', checked_at: now() });
    return { status: 'failed', error: 'bad url' };
  }

  const robots = await robotsFor(url.origin, USER_AGENT, fetchFn);
  if (!isPathAllowed(robots, url.pathname + url.search, USER_AGENT)) {
    mark({ status: 'blocked', error: 'robots.txt disallows', checked_at: now() });
    return { status: 'blocked' };
  }

  await waitTurn(url.host, robots.crawlDelay);

  let res: Response;
  try {
    res = await fetchFn(doc.url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,text/plain' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    mark({ status: 'failed', error: (e as Error).message.slice(0, 300), checked_at: now() });
    return { status: 'failed', error: (e as Error).message };
  }

  if (!ok(res)) {
    mark({ status: 'failed', http_status: res.status, error: `HTTP ${res.status}`, checked_at: now() });
    return { status: 'failed', httpStatus: res.status };
  }

  const type = res.headers.get('content-type') ?? '';
  const isPdf = type.includes('application/pdf') || url.pathname.toLowerCase().endsWith('.pdf');
  if (!/html|text\/plain/.test(type) && !isPdf) {
    mark({
      status: 'failed',
      http_status: res.status,
      error: `non-text content-type ${type.split(';')[0]}`,
      checked_at: now(),
    });
    return { status: 'failed', httpStatus: res.status, error: 'non-text content' };
  }

  let text = '';
  if (isPdf) {
    try {
      text = await pdfToText(new Uint8Array(await res.arrayBuffer()));
    } catch (e) {
      mark({ status: 'failed', http_status: res.status, error: `pdf parse: ${(e as Error).message.slice(0, 200)}`, checked_at: now() });
      return { status: 'failed', httpStatus: res.status, error: 'pdf parse failed' };
    }
  } else {
    const body = await res.text();
    text = type.includes('text/plain') ? body.slice(0, MAX_TEXT_CHARS) : htmlToText(body, doc.url);
  }
  if (!text) {
    mark({ status: 'failed', http_status: res.status, error: 'no readable text', checked_at: now() });
    return { status: 'failed', httpStatus: res.status, error: 'no readable text' };
  }
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  const unchanged = doc.hash === hash;
  mark({
    status: 'fetched',
    http_status: res.status,
    text,
    hash,
    fetched_at: now(),
    checked_at: now(),
    error: null,
    ...(unchanged ? {} : { extracted_hash: null }),
  });
  return { status: unchanged ? 'unchanged' : 'fetched', httpStatus: res.status, changed: !unchanged };
}
