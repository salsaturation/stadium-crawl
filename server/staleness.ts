import { FIELD_DEFS, type GuideField } from './fields';

export const PUB_STALE_MONTHS = 12;

function monthsAgo(months: number, now: Date): Date {
  const d = new Date(now.getTime());
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

export function parseDateOnly(s: string): Date {
  // YYYY-MM-DD, interpreted as UTC so comparisons are timezone safe.
  return new Date(`${s}T00:00:00Z`);
}

/** A field is stale when checked_on is more than its staleMonths ago. */
export function isFieldStale(field: GuideField, checkedOn: string, now: Date = new Date()): boolean {
  return parseDateOnly(checkedOn) < monthsAgo(FIELD_DEFS[field].staleMonths, now);
}

export function isPubStale(checkedOn: string, now: Date = new Date()): boolean {
  return parseDateOnly(checkedOn) < monthsAgo(PUB_STALE_MONTHS, now);
}
