import { describe, expect, it } from 'vitest';
import { fieldState, pubsState, type ReviewedClaim } from '../server/reconcile';

function claim(over: Partial<ReviewedClaim> = {}): ReviewedClaim {
  return {
    id: 1,
    value: 'South stand',
    checked_on: null,
    created_at: '2026-12-01T00:00:00Z',
    decision_action: null,
    decided_value: null,
    decided_by: null,
    decided_at: null,
    ...over,
  };
}

const NOW = new Date('2026-12-10T00:00:00Z');

describe('fieldState', () => {
  it('is missing with no claims', () => {
    expect(fieldState([], 'away_section', NOW).state).toBe('missing');
  });

  it('is candidate with one pending claim', () => {
    expect(fieldState([claim()], 'away_section', NOW).state).toBe('candidate');
  });

  it('is candidate when pending claims agree', () => {
    const cs = [claim({ id: 1, value: 'South stand' }), claim({ id: 2, value: 'south  stand' })];
    expect(fieldState(cs, 'away_section', NOW).state).toBe('candidate');
  });

  it('is conflict when pending claims disagree', () => {
    const cs = [claim({ id: 1, value: 'South stand' }), claim({ id: 2, value: 'North stand' })];
    expect(fieldState(cs, 'away_section', NOW).state).toBe('conflict');
  });

  it('is candidate when pending claims describe the same place differently', () => {
    const cs = [
      claim({ id: 1, value: 'The Arkles pub, Anfield Road' }),
      claim({ id: 2, value: 'The Arkles Pub, corner of Arkles Lane and Anfield Road' }),
      claim({ id: 3, value: 'The World Famous Arkles' }),
    ];
    expect(fieldState(cs, 'away_meeting_point', NOW).state).toBe('candidate');
  });

  it('is still conflict for two different pubs', () => {
    const cs = [
      claim({ id: 1, value: 'The Arkles' }),
      claim({ id: 2, value: 'The Glenbuck' }),
    ];
    expect(fieldState(cs, 'away_meeting_point', NOW).state).toBe('conflict');
  });

  it('is still conflict for near-but-different values', () => {
    const cs = [claim({ id: 1, value: 'Blocks S1-S4' }), claim({ id: 2, value: 'Blocks S5-S9' })];
    expect(fieldState(cs, 'away_section', NOW).state).toBe('conflict');
  });

  it('is approved once a claim is approved, using the latest approval', () => {
    const cs = [
      claim({ id: 1, decision_action: 'approved', decided_at: '2026-12-01T10:00:00Z', decided_by: 'thomas' }),
      claim({
        id: 2,
        value: 'South-east corner',
        decision_action: 'approved',
        decided_at: '2026-12-02T10:00:00Z',
        decided_by: 'thomas',
      }),
      claim({ id: 3, value: 'other' }),
    ];
    const s = fieldState(cs, 'away_section', NOW);
    expect(s.state).toBe('approved');
    expect(s.approvedValue).toBe('South-east corner');
    expect(s.pending).toBe(1);
  });

  it('uses the edited decision value', () => {
    const cs = [
      claim({ id: 1, decision_action: 'approved', decided_value: 'Blocks S1-S4', decided_at: '2026-12-01', decided_by: 't' }),
    ];
    expect(fieldState(cs, 'away_section', NOW).approvedValue).toBe('Blocks S1-S4');
  });

  it('is stale when checked_on is past the refresh age', () => {
    const cs = [
      claim({
        id: 1,
        checked_on: '2025-01-01',
        decision_action: 'approved',
        decided_at: '2025-01-02T00:00:00Z',
        decided_by: 't',
      }),
    ];
    expect(fieldState(cs, 'away_section', NOW).state).toBe('stale');
    expect(fieldState(cs, 'notes', NOW).state).toBe('stale');
  });

  it('rejected claims do not count as candidates', () => {
    const cs = [claim({ id: 1, decision_action: 'rejected', decided_at: '2026-12-01', decided_by: 't' })];
    expect(fieldState(cs, 'away_section', NOW).state).toBe('missing');
  });
});

describe('pubsState', () => {
  const pubClaim = (name: string, over: Partial<ReviewedClaim> = {}): ReviewedClaim =>
    claim({ value: JSON.stringify({ name, stance: 'away' }), ...over });

  it('is missing with no pubs', () => {
    expect(pubsState([], NOW).state).toBe('missing');
  });

  it('is candidate with pending pub claims', () => {
    expect(pubsState([pubClaim('The Railway')], NOW).state).toBe('candidate');
  });

  it('is approved with an approved pub', () => {
    const cs = [pubClaim('The Railway', { decision_action: 'approved', decided_at: '2026-12-01', decided_by: 't' })];
    const s = pubsState(cs, NOW);
    expect(s.state).toBe('approved');
    expect(s.approved).toBe(1);
  });

  it('is stale when the newest approved pub is old', () => {
    const cs = [
      pubClaim('The Railway', {
        decision_action: 'approved',
        decided_at: '2020-01-01T00:00:00Z',
        checked_on: '2020-01-01',
        decided_by: 't',
      }),
    ];
    expect(pubsState(cs, NOW).state).toBe('stale');
  });
});
