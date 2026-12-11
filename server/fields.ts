// Shared field and source definitions. Pure TypeScript: imported by the
// server, the React UI and the tests.

export const GUIDE_FIELDS = [
  'home_end',
  'away_section',
  'away_entrance',
  'away_meeting_point',
  'away_meeting_lat',
  'away_meeting_lng',
  'away_transport',
  'holdback_minutes',
  'ticket_format',
  'bag_policy',
  'id_policy',
  'cashless',
  'alcohol_sold',
  'alcohol_in_view',
  'notes',
] as const;

export type GuideField = (typeof GUIDE_FIELDS)[number];

export type FieldType = 'text' | 'int' | 'num' | 'enum';

export interface FieldDef {
  label: string;
  type: FieldType;
  enumValues?: readonly string[];
  /** Months after checked_on before the field is stale. */
  staleMonths: number;
}

// Per spec section 4: meeting points, police transport arrangements, holdbacks
// and alcohol rules change per match, so they refresh after 6 months.
// Everything else refreshes after 12 months.
const SIX_MONTH_FIELDS: ReadonlySet<GuideField> = new Set([
  'away_meeting_point',
  'away_meeting_lat',
  'away_meeting_lng',
  'away_transport',
  'holdback_minutes',
  'alcohol_sold',
  'alcohol_in_view',
]);

const DEFS: Record<GuideField, Omit<FieldDef, 'staleMonths'>> = {
  home_end: { label: 'Home end', type: 'text' },
  away_section: { label: 'Away section', type: 'text' },
  away_entrance: { label: 'Away entrance', type: 'text' },
  away_meeting_point: { label: 'Meeting point', type: 'text' },
  away_meeting_lat: { label: 'Meeting lat', type: 'num' },
  away_meeting_lng: { label: 'Meeting lng', type: 'num' },
  away_transport: { label: 'Transport', type: 'text' },
  holdback_minutes: { label: 'Holdback (min)', type: 'int' },
  ticket_format: { label: 'Ticket format', type: 'text' },
  bag_policy: { label: 'Bag policy', type: 'text' },
  id_policy: { label: 'ID policy', type: 'text' },
  cashless: { label: 'Cashless', type: 'enum', enumValues: ['yes', 'no'] },
  alcohol_sold: { label: 'Alcohol sold', type: 'enum', enumValues: ['yes', 'no', 'low_alcohol'] },
  alcohol_in_view: { label: 'Alcohol in view', type: 'enum', enumValues: ['yes', 'no'] },
  notes: { label: 'Notes', type: 'text' },
};

export const FIELD_DEFS: Record<GuideField, FieldDef> = Object.fromEntries(
  GUIDE_FIELDS.map((f) => [
    f,
    { ...DEFS[f], staleMonths: SIX_MONTH_FIELDS.has(f) ? 6 : 12 },
  ]),
) as Record<GuideField, FieldDef>;

export const PUB_STANCES = ['home', 'away', 'neutral', 'avoid'] as const;
export type PubStance = (typeof PUB_STANCES)[number];

export const ATTRACTION_KINDS = [
  'landmark',
  'museum',
  'park',
  'stadium',
  'former_ground',
  'statue_or_mural',
  'football_site',
  'food_and_drink',
  'other',
] as const;
export type AttractionKind = (typeof ATTRACTION_KINDS)[number];

export const RIVALRY_INTENSITIES = ['fierce', 'strong', 'friendly'] as const;
export type RivalryIntensity = (typeof RIVALRY_INTENSITIES)[number];

export const SOURCE_KINDS = [
  'official_club',
  'police_or_city',
  'uefa',
  'supporters_body',
  'fan_blog',
  'reddit',
  'openstreetmap',
  'wikipedia',
  'wikidata',
  'manual',
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

// Trust tiers from spec section 3. Manual (the reviewer's own knowledge)
// sits with tier 1 because the person approving is the strongest source.
export const SOURCE_TIERS: Record<SourceKind, 1 | 2 | 3> = {
  official_club: 1,
  police_or_city: 1,
  uefa: 1,
  supporters_body: 1,
  fan_blog: 2,
  reddit: 2,
  openstreetmap: 3,
  wikipedia: 2,
  wikidata: 2,
  manual: 1,
};

export type CellState = 'missing' | 'candidate' | 'conflict' | 'approved' | 'stale';

export const CELL_STATES: CellState[] = ['missing', 'candidate', 'conflict', 'approved', 'stale'];

export interface FieldValidation {
  ok: boolean;
  value?: string | number;
  error?: string;
}

/** Coerce and validate a raw value for a guide field. Returns the export-typed value. */
export function validateFieldValue(field: GuideField, raw: unknown): FieldValidation {
  const def = FIELD_DEFS[field];
  if (raw === null || raw === undefined || raw === '') {
    return { ok: false, error: 'empty value' };
  }
  switch (def.type) {
    case 'text': {
      const s = String(raw).trim();
      if (!s) return { ok: false, error: 'empty value' };
      if (s.length > 300) return { ok: false, error: 'value over 300 characters' };
      return { ok: true, value: s };
    }
    case 'int': {
      const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isInteger(n) || n < 0 || n > 240) {
        return { ok: false, error: 'must be a whole number between 0 and 240' };
      }
      return { ok: true, value: n };
    }
    case 'num': {
      const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
      const [min, max] = field === 'away_meeting_lat' ? [-90, 90] : [-180, 180];
      if (!Number.isFinite(n) || n < min || n > max) {
        return { ok: false, error: `must be a number between ${min} and ${max}` };
      }
      return { ok: true, value: n };
    }
    case 'enum': {
      const s = String(raw).trim().toLowerCase();
      if (!def.enumValues!.includes(s)) {
        return { ok: false, error: `must be one of: ${def.enumValues!.join(', ')}` };
      }
      return { ok: true, value: s };
    }
  }
}
