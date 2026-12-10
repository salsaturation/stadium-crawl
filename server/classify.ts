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

const SUPPORTERS_BODY_HOSTS = ['thefsa', 'fsa.org', 'fansnetwork', 'supportersdirect', 'fse.', 'footballsupporters'];
const POLICE_CITY_HINTS = ['police', '.gov', 'gov.uk', 'council', 'city', 'stadt', 'gemeente', 'comune', 'municip'];

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const GENERIC_TEAM_TOKENS = new Set(['fc', 'afc', 'cf', 'sc', 'sv', 'ac', 'bc', 'fk', 'united', 'city', 'town', 'club', 'football', 'the', 'de', 'real', 'sporting', 'athletic']);

/**
 * Guess a source kind from the URL. Official club detection: the host contains
 * a distinctive token from the team's name (liverpoolfc.com matches
 * "Liverpool FC"). Conservative: unknown hosts become fan_blog (tier 2).
 */
export function classifySource(url: string, teamNames: string[] = []): { kind: SourceKind; tier: number } {
  const host = hostOf(url).replace(/^www\./, '');
  let kind: SourceKind = 'fan_blog';
  if (host.includes('reddit.com')) kind = 'reddit';
  else if (host.includes('uefa.com') || host.includes('uefa.org')) kind = 'uefa';
  else if (SUPPORTERS_BODY_HOSTS.some((h) => host.includes(h))) kind = 'supporters_body';
  else if (POLICE_CITY_HINTS.some((h) => host.includes(h))) kind = 'police_or_city';
  else {
    const bare = host.split('.')[0] ?? '';
    for (const name of teamNames) {
      const tokens = name
        .toLowerCase()
        .replace(/[^a-z0-9 ]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length > 3 && !GENERIC_TEAM_TOKENS.has(t));
      if (tokens.some((t) => bare.includes(t))) {
        kind = 'official_club';
        break;
      }
    }
  }
  return { kind, tier: SOURCE_TIERS[kind] };
}
