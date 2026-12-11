import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'csv-parse/sync';
import { SOURCE_TIERS, type SourceKind } from './fields';

// Domains the tool must not use (AGENTS.md + spec section 3): login-walled
// social and other guide sites' compiled data.
const BLOCKED_HOST_PARTS = [
  'facebook.com',
  'fb.com',
  'instagram.com',
  'tiktok.com',
  'stadianity',
  'footballgroundguide',
  'awayend',
  'stadiumguide',
  'groundhopping',
];

export function isBlockedUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return true;
  }
  return BLOCKED_HOST_PARTS.some((p) => host.includes(p));
}

const SUPPORTERS_BODY_HOSTS = [
  'thefsa',
  'fsa.org',
  'fansnetwork',
  'supportersdirect',
  'fse.',
  'footballsupporters',
  'supporterstrust',
  'supporters-trust',
  'supportersassociation',
];
// Matched against whole host labels, so "mancity.com" is never a city council.
const POLICE_CITY_LABELS = new Set(['police', 'gov', 'council', 'stadt', 'gemeente', 'comune', 'ayuntamiento', 'mairie']);
const POLICE_CITY_PARTS = ['police', 'council', 'cityof', 'gov.uk'];

// Two-label public suffixes, so the registrable name of "www.merseyside.police.uk"
// and "thefsa.co.uk" is found correctly.
const SECOND_LEVEL = new Set(['co', 'org', 'ac', 'gov', 'com', 'net', 'ltd', 'plc', 'me', 'police', 'nhs', 'sch']);

// Hosting and CDN domains: the domain says nothing about who published the
// file, so the file name has to.
const CDN_HOSTS = ['ctfassets.net', 'cloudfront.net', 'amazonaws.com', 'azureedge.net', 'googleusercontent.com', 'imgix.net', 'cdn.'];
const OFFICIAL_FILE_HINTS = ['visiting fans', 'away fans', 'away supporters', 'visiting supporters', 'supporter information', 'fans guide', 'matchday guide'];

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TARGETS_CSV = path.join(ROOT, 'data', 'targets', 'ground-guides.csv');

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const GENERIC_TEAM_TOKENS = new Set(['fc', 'afc', 'cf', 'sc', 'sv', 'ac', 'bc', 'fk', 'united', 'city', 'town', 'club', 'football', 'the', 'de', 'real', 'sporting', 'athletic', 'and', 'of']);
// What a club's own domain may add around its name: liverpoolfc, burnleyfootballclub, officialfulham.
const CLUB_DOMAIN_PREFIXES = ['', 'the', 'official', 'my'];
const CLUB_DOMAIN_SUFFIXES = ['', 'fc', 'afc', 'cf', 'football', 'footballclub', 'official', 'uk'];

/** The name a domain is registered under: "backend.liverpoolfc.com" is liverpoolfc, "thefsa.co.uk" is thefsa. */
export function registrableLabel(host: string): string {
  const labels = host.replace(/^www\./, '').split('.').filter(Boolean);
  if (labels.length < 2) return labels[0] ?? '';
  const second = labels[labels.length - 2]!;
  const tld = labels[labels.length - 1]!;
  if (labels.length >= 3 && tld.length === 2 && SECOND_LEVEL.has(second)) return labels[labels.length - 3]!;
  return second;
}

function tokensOf(name: string): string[] {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** The ways a club's name is written as a domain: "Tottenham Hotspur FC" is tottenhamhotspur or tottenham. */
function domainNames(club: string): string[] {
  const all = tokensOf(club);
  const distinctive = all.filter((t) => !GENERIC_TEAM_TOKENS.has(t));
  const names = new Set<string>();
  if (distinctive.length) {
    names.add(distinctive.join(''));
    if (distinctive[0]!.length > 3) names.add(distinctive[0]!);
  }
  const full = all.filter((t) => !['fc', 'afc', 'cf', 'the'].includes(t)).join('');
  if (full.length > 3) names.add(full);
  return [...names];
}

let knownClubs: string[] | null = null;
/** Every club in the targets list: an away club's own site is as official as the home club's. */
export function allTargetClubs(): string[] {
  if (knownClubs) return knownClubs;
  try {
    const rows = parse(fs.readFileSync(TARGETS_CSV, 'utf8'), { columns: true, skip_empty_lines: true }) as Record<string, string>[];
    knownClubs = [...new Set(rows.flatMap((r) => (r.teams ?? '').split(',').map((t) => t.trim()).filter(Boolean)))];
  } catch {
    knownClubs = [];
  }
  return knownClubs;
}

function isClubDomain(label: string, clubs: string[]): boolean {
  for (const club of clubs) {
    for (const name of domainNames(club)) {
      for (const pre of CLUB_DOMAIN_PREFIXES) {
        for (const suf of CLUB_DOMAIN_SUFFIXES) {
          if (label === `${pre}${name}${suf}`) return true;
        }
      }
    }
  }
  return false;
}

/** A club's own document on a CDN: its file name names the club and says it is for visiting fans. */
function isClubFileOnCdn(url: string, host: string, clubs: string[]): boolean {
  if (!CDN_HOSTS.some((h) => host.includes(h))) return false;
  let file = '';
  try {
    file = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
  } catch {
    return false;
  }
  const words = ` ${tokensOf(file.replace(/\.[a-z0-9]+$/i, '')).join(' ')} `;
  if (!OFFICIAL_FILE_HINTS.some((h) => words.includes(` ${h} `) || words.includes(` ${h}`))) return false;
  return clubs.some((club) => domainNames(club).some((n) => words.includes(` ${n} `)));
}

/**
 * Guess a source kind from the URL. A club's official site is one whose
 * registrable domain is the club's name (backend.liverpoolfc.com,
 * burnleyfootballclub.com), for any club in the targets list, not only the
 * home club; a club's visiting-fans booklet on a CDN counts too. Conservative:
 * unknown hosts become fan_blog (tier 2).
 */
export function classifySource(url: string, teamNames: string[] = []): { kind: SourceKind; tier: number } {
  const host = hostOf(url).replace(/^www\./, '');
  const label = registrableLabel(host);
  const labels = new Set(host.split('.'));
  const clubs = [...new Set([...teamNames, ...allTargetClubs()])];
  let kind: SourceKind = 'fan_blog';
  if (host.includes('reddit.com')) kind = 'reddit';
  else if (host.includes('uefa.com') || host.includes('uefa.org')) kind = 'uefa';
  else if (host.endsWith('wikipedia.org')) kind = 'wikipedia';
  else if (host.endsWith('wikidata.org')) kind = 'wikidata';
  else if (host.endsWith('openstreetmap.org')) kind = 'openstreetmap';
  else if (SUPPORTERS_BODY_HOSTS.some((h) => host.includes(h))) kind = 'supporters_body';
  else if ([...labels].some((l) => POLICE_CITY_LABELS.has(l)) || POLICE_CITY_PARTS.some((h) => host.includes(h))) {
    kind = 'police_or_city';
  } else if (isClubDomain(label, clubs) || isClubFileOnCdn(url, host, clubs)) kind = 'official_club';
  return { kind, tier: SOURCE_TIERS[kind] };
}

/** Kinds a person or a structured source set: never guessed again from the URL. */
const FIXED_KINDS = new Set<string>(['manual', 'openstreetmap', 'wikidata']);

/** The kind a stored source should carry now: an older guess is redone with today's rules. */
export function reclassify(url: string, stored: string, teamNames: string[] = []): string {
  if (FIXED_KINDS.has(stored) || url.startsWith('urn:')) return stored;
  return classifySource(url, teamNames).kind;
}

const TRACKING_PARAM = /^(utm_|lfm_|fbclid$|gclid$|mc_|ref$|ref_src$)/i;

/** One spelling per page: https, no www, no tracking parameters, no fragment, no trailing slash. */
export function canonicalUrl(url: string): string {
  if (url.startsWith('urn:')) return url;
  try {
    const u = new URL(url);
    u.protocol = 'https:';
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
    let out = u.toString();
    if (out.endsWith('/') && u.pathname !== '/') out = out.slice(0, -1);
    return out;
  } catch {
    return url;
  }
}
