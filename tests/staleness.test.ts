import { describe, expect, it } from 'vitest';
import { isFieldStale, isPubStale } from '../server/staleness';

const NOW = new Date('2026-12-10T00:00:00Z');

describe('isFieldStale', () => {
  it('regular fields go stale after 12 months', () => {
    expect(isFieldStale('away_section', '2026-01-01', NOW)).toBe(false);
    expect(isFieldStale('away_section', '2025-11-01', NOW)).toBe(true);
    expect(isFieldStale('notes', '2025-12-15', NOW)).toBe(false);
  });

  it('meeting points, holdbacks and alcohol rules go stale after 6 months', () => {
    for (const f of ['away_meeting_point', 'away_transport', 'holdback_minutes', 'alcohol_sold', 'alcohol_in_view'] as const) {
      expect(isFieldStale(f, '2026-07-01', NOW)).toBe(false);
      expect(isFieldStale(f, '2026-05-01', NOW)).toBe(true);
    }
  });
});

describe('isPubStale', () => {
  it('pubs go stale after 12 months', () => {
    expect(isPubStale('2026-01-01', NOW)).toBe(false);
    expect(isPubStale('2025-11-01', NOW)).toBe(true);
  });
});
