// Minimal robots.txt checker, enough to honour the spec's polite-fetching rule.

interface Rule {
  agent: string;
  disallow: string[];
  allow: string[];
}

interface ParsedRobots {
  rules: Rule[];
  crawlDelay: number | null;
}

export function parseRobots(text: string): ParsedRobots {
  const rules: Rule[] = [];
  let current: Rule | null = null;
  let crawlDelay: number | null = null;
  let lastField = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) {
      if (lastField === 'user-agent') current = null;
      continue;
    }
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    lastField = field;
    if (field === 'user-agent') {
      const agent = value.toLowerCase();
      const existing = rules.find((r) => r.agent === agent);
      current = existing ?? { agent, disallow: [], allow: [] };
      if (!existing) rules.push(current);
    } else if (current && field === 'disallow') {
      if (value) current.disallow.push(value);
    } else if (current && field === 'allow') {
      if (value) current.allow.push(value);
    } else if (field === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n)) crawlDelay = n;
    }
  }
  return { rules, crawlDelay };
}

function bestRule(rules: Rule[], ua: string): Rule | null {
  const name = ua.toLowerCase().split(/[\s/(:]/)[0] ?? '';
  const specific = rules
    .filter((r) => r.agent !== '*' && name.includes(r.agent))
    .sort((a, b) => b.agent.length - a.agent.length)[0];
  return specific ?? rules.find((r) => r.agent === '*') ?? null;
}

/** Longest-match wins; Allow beats Disallow on a tie. RFC 9309 semantics. */
export function isPathAllowed(parsed: ParsedRobots, pathname: string, ua: string): boolean {
  const rule = bestRule(parsed.rules, ua);
  if (!rule) return true;
  let best = 0;
  let allowed = true;
  for (const p of rule.disallow) {
    if (pathname.startsWith(p) && p.length >= best) {
      best = p.length;
      allowed = false;
    }
  }
  for (const p of rule.allow) {
    if (pathname.startsWith(p) && p.length >= best) {
      best = p.length;
      allowed = true;
    }
  }
  return allowed;
}

const cache = new Map<string, { parsed: ParsedRobots; at: number }>();
const ROBOTS_TTL = 60 * 60 * 1000;

export function clearRobotsCache(): void {
  cache.clear();
}

/** Fetch and cache robots.txt for an origin. Unreachable robots.txt means allow. */
export async function robotsFor(
  origin: string,
  ua: string,
  fetchFn: typeof fetch = fetch,
): Promise<ParsedRobots> {
  const hit = cache.get(origin);
  if (hit && Date.now() - hit.at < ROBOTS_TTL) return hit.parsed;
  let parsed: ParsedRobots = { rules: [], crawlDelay: null };
  try {
    const res = await fetchFn(`${origin}/robots.txt`, {
      headers: { 'User-Agent': ua },
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) parsed = parseRobots(await res.text());
  } catch {
    // Unreachable robots.txt: proceed.
  }
  cache.set(origin, { parsed, at: Date.now() });
  return parsed;
}

export async function crawlDelayFor(origin: string, ua: string): Promise<number | null> {
  return (await robotsFor(origin, ua)).crawlDelay;
}
