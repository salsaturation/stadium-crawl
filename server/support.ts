// Beyond the verbatim check: does the quoted sentence actually say what the
// claim says? A real quote attached to the wrong value is the commonest
// extraction error (entrances reported as blocks, a pub named in passing
// reported as the meeting point, an age limit nobody wrote). These checks are
// deliberately simple and conservative: a claim they reject is dropped, never
// rewritten.
import { normaliseText } from './quotes';

const NUMBER = /\d+(?:[.,:]\d+)?/g;
const PLACE_WORDS = ['block', 'section', 'stand', 'gate', 'entrance', 'turnstile', 'tier', 'concourse', 'end'];
const MEETING_WORDS = ['meet', 'meeting', 'gather', 'assemble', 'coach park', 'coaches', 'drop-off', 'drop off', 'pick-up', 'pick up', 'holding', 'escort', 'muster', 'rendezvous'];
// A notice for one match, not a standing arrangement.
const ONE_OFF = [
  /\bfor (?:this|the|today'?s|sunday'?s|saturday'?s) (?:fixture|match|game)\b/,
  /\bthis (?:weekend|sunday|saturday|monday|tuesday|wednesday|thursday|friday)\b/,
  /\bon (?:sunday|saturday|monday|tuesday|wednesday|thursday|friday)\b/,
  /\bfor (?:this|the) (?:fixture|match) only\b/,
  /\btoday'?s (?:fixture|match|game)\b/,
];
const STANCE_WORDS: Record<string, string[]> = {
  away: ['away', 'visiting', 'both sets', 'opposition', 'all fans', 'mixed'],
  home: ['home fans', 'home supporters', 'home support', 'home only', 'locals', 'regulars', 'home end'],
  neutral: ['both sets', 'mixed', 'all fans', 'neutral', 'everyone', 'either set'],
  avoid: ['avoid', 'home only', 'home fans only', 'no away', 'not welcome', 'ultras', 'trouble', 'colours', 'stay away', 'refuse', 'refused'],
};

function words(s: string): string {
  return ` ${normaliseText(s).replace(/[^\p{L}\p{N}' -]/gu, ' ').replace(/\s+/g, ' ')} `;
}

/** Every number in the value is in the quote: "under 16" needs a 16 in the sentence. */
export function numbersSupported(value: string, quote: string): boolean {
  const q = normaliseText(quote);
  return (String(value).match(NUMBER) ?? []).every((n) => q.includes(n));
}

/** Words naming a kind of place ("blocks", "gate") in the value are in the quote too. */
export function placeWordsSupported(value: string, quote: string): boolean {
  const v = words(value);
  const q = words(quote);
  return PLACE_WORDS.every((w) => {
    const re = new RegExp(` ${w}s? `);
    return !re.test(v) || re.test(q);
  });
}

export function isOneOffNotice(quote: string): boolean {
  const q = normaliseText(quote);
  return ONE_OFF.some((re) => re.test(q));
}

/** Why a field claim's quote does not back its value, or null when it does. */
export function fieldSupportProblem(field: string, value: string | number, quote: string): string | null {
  const v = String(value);
  if (field === 'away_meeting_lat' || field === 'away_meeting_lng') return null;
  if (!numbersSupported(v, quote)) return 'a number in the value is not in the quote';
  if (!placeWordsSupported(v, quote)) return 'the value names a block, gate or entrance the quote does not';
  if (field === 'away_meeting_point') {
    const q = normaliseText(quote);
    if (!MEETING_WORDS.some((w) => q.includes(w))) return 'the quote does not say anyone meets there';
  }
  return null;
}

/** Why a pub claim's quote does not back its stance, or null when it does. */
export function pubSupportProblem(stance: string, quote: string): string | null {
  if (isOneOffNotice(quote)) return 'a notice for one match, not a standing arrangement';
  const q = normaliseText(quote);
  const needed = STANCE_WORDS[stance] ?? [];
  if (needed.length && !needed.some((w) => q.includes(w))) return `the quote does not say the pub is ${stance}`;
  return null;
}
