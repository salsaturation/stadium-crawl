import { describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import { buildGroundExport, validateGroundJson } from '../server/export';

function seedGround(db: ReturnType<typeof openDb>, id = 'Q1') {
  db.prepare(
    `INSERT INTO grounds (wikidata_venue, venue_name, city, teams, competitions) VALUES (?, 'Test Park', 'Testville', '["Test FC"]', '["premier_league"]')`,
  ).run(id);
}

function addClaim(
  db: ReturnType<typeof openDb>,
  over: Partial<{ id: number }> & Record<string, unknown> = {},
): number {
  const info = db
    .prepare(
      `INSERT INTO claims (ground_id, subject, field, pub_name, value, quote, source_url, source_kind, source_tier, checked_on, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      over.ground_id ?? 'Q1',
      over.subject ?? 'field',
      over.field ?? null,
      over.pub_name ?? null,
      over.value ?? 'South stand',
      over.quote ?? 'quote',
      over.source_url ?? 'https://club.example/away',
      over.source_kind ?? 'official_club',
      over.source_tier ?? 1,
      over.checked_on ?? null,
      over.created_at ?? '2026-12-01T00:00:00Z',
    );
  return Number(info.lastInsertRowid);
}

function decide(
  db: ReturnType<typeof openDb>,
  claimId: number,
  action: 'approved' | 'rejected',
  over: Record<string, unknown> = {},
) {
  db.prepare('INSERT INTO decisions (claim_id, action, value, decided_by, decided_at) VALUES (?, ?, ?, ?, ?)').run(
    claimId,
    action,
    over.value ?? null,
    over.decided_by ?? 'thomas',
    over.decided_at ?? '2026-12-10T10:00:00Z',
  );
}

const NOW = new Date('2026-12-10T18:00:00Z');

describe('buildGroundExport', () => {
  it('returns null when nothing is approved', () => {
    const db = openDb(':memory:');
    seedGround(db);
    addClaim(db); // pending claim
    expect(buildGroundExport(db, 'Q1', NOW).data).toBeNull();
  });

  it('exports only approved fields with agreeing sources', () => {
    const db = openDb(':memory:');
    seedGround(db);
    const c1 = addClaim(db, { field: 'away_section', value: 'South stand', quote: 'Away fans sit in the South Stand.' });
    const c2 = addClaim(db, {
      field: 'away_section',
      value: 'South stand',
      quote: 'The away end is the South Stand.',
      source_url: 'https://fans.example/guide',
      source_kind: 'fan_blog',
    });
    addClaim(db, { field: 'bag_policy', value: 'No bags' }); // pending, not exported
    decide(db, c1, 'approved');
    decide(db, c2, 'approved', { decided_at: '2026-12-09T10:00:00Z' });

    const { data, problems } = buildGroundExport(db, 'Q1', NOW);
    expect(problems).toEqual([]);
    const guide = (data as any).guide;
    expect(guide.away_section.value).toBe('South stand');
    expect(guide.away_section.sources).toHaveLength(2);
    expect(guide.away_section.approved_by).toBe('thomas');
    expect(guide.bag_policy).toBeUndefined();
    expect(validateGroundJson(data)).toEqual([]);
  });

  it('an edited decision value wins and matching claims become sources', () => {
    const db = openDb(':memory:');
    seedGround(db);
    const c1 = addClaim(db, { field: 'holdback_minutes', value: '25' });
    decide(db, c1, 'approved', { value: '30' });
    const { data } = buildGroundExport(db, 'Q1', NOW);
    const guide = (data as any).guide;
    expect(guide.holdback_minutes.value).toBe(30);
    expect(validateGroundJson(data)).toEqual([]);
  });

  it('omits unknown fields rather than sending empty strings', () => {
    const db = openDb(':memory:');
    seedGround(db);
    const c1 = addClaim(db, { field: 'cashless', value: 'yes' });
    decide(db, c1, 'approved');
    const { data } = buildGroundExport(db, 'Q1', NOW);
    const guide = (data as any).guide;
    expect(Object.keys(guide)).toEqual(['cashless']);
    expect(validateGroundJson(data)).toEqual([]);
  });

  it('exports approved pubs with an OSM source when osm_id is set', () => {
    const db = openDb(':memory:');
    seedGround(db);
    const c1 = addClaim(db, {
      subject: 'pub',
      pub_name: 'The Railway',
      value: JSON.stringify({ name: 'The Railway', stance: 'away', note: 'Away fans only', osm_id: 'node/123' }),
      source_kind: 'manual',
      source_url: 'urn:manual:thomas',
      quote: '',
    });
    decide(db, c1, 'approved');
    const { data, problems } = buildGroundExport(db, 'Q1', NOW);
    expect(problems).toEqual([]);
    const pub = (data as any).pubs[0];
    expect(pub.name).toBe('The Railway');
    expect(pub.sources.map((s: any) => s.kind)).toContain('openstreetmap');
    expect(validateGroundJson(data)).toEqual([]);
  });

  it('refuses an avoid pub without a note or enough sources', () => {
    const db = openDb(':memory:');
    seedGround(db);
    // Avoid with no note: must not export.
    const c1 = addClaim(db, {
      subject: 'pub',
      pub_name: 'Bad Pub',
      value: JSON.stringify({ name: 'Bad Pub', stance: 'avoid' }),
      source_kind: 'manual',
      source_url: 'urn:manual:thomas',
      quote: '',
    });
    decide(db, c1, 'approved');
    const r1 = buildGroundExport(db, 'Q1', NOW);
    expect(r1.problems.some((p) => p.includes('no note'))).toBe(true);

    // Avoid with a note and reviewer knowledge: exports with two manual sources.
    const c2 = addClaim(db, {
      subject: 'pub',
      pub_name: 'Rough Arms',
      value: JSON.stringify({ name: 'Rough Arms', stance: 'avoid', note: 'Home ultras bar' }),
      source_kind: 'manual',
      source_url: 'urn:manual:thomas',
      quote: '',
    });
    decide(db, c2, 'approved');
    const r2 = buildGroundExport(db, 'Q1', NOW);
    const pub = (r2.data as any).pubs.find((p: any) => p.name === 'Rough Arms');
    expect(pub).toBeTruthy();
    expect(pub.sources.length).toBeGreaterThanOrEqual(2);
    expect(validateGroundJson(r2.data)).toEqual([]);
  });

  it('quotes are capped at 240 characters', () => {
    const db = openDb(':memory:');
    seedGround(db);
    const c1 = addClaim(db, { field: 'notes', value: 'Note', quote: 'x'.repeat(400) });
    decide(db, c1, 'approved');
    const { data } = buildGroundExport(db, 'Q1', NOW);
    expect((data as any).guide.notes.sources[0].quote).toHaveLength(240);
  });
});

describe('the exported value of a field', () => {
  it('an official page beats a guide site approved later; a person edit beats both', () => {
    const db = openDb(':memory:');
    seedGround(db);
    const official = addClaim(db, {
      field: 'away_entrance',
      value: 'Entrances Q and R',
      quote: 'Away supporters normally use Entrances Q and R.',
      source_url: 'https://www.testfc.com/away',
      source_kind: 'fan_blog',
    });
    const resale = addClaim(db, {
      field: 'away_entrance',
      value: 'Turnstiles 7 and 8',
      quote: 'away fans enter through turnstiles 7 and 8',
      source_url: 'https://tickets.example/test-park',
      source_kind: 'fan_blog',
    });
    decide(db, official, 'approved', { decided_at: '2026-12-10T10:00:00Z' });
    decide(db, resale, 'approved', { decided_at: '2026-12-10T11:00:00Z' });
    const guide = (buildGroundExport(db, 'Q1', NOW).data as any).guide;
    expect(guide.away_entrance.value).toBe('Entrances Q and R');
    expect(guide.away_entrance.sources[0].kind).toBe('official_club');

    decide(db, resale, 'approved', { value: 'Turnstiles 7 and 8, Test Road', decided_at: '2026-12-10T12:00:00Z' });
    expect((buildGroundExport(db, 'Q1', NOW).data as any).guide.away_entrance.value).toBe('Turnstiles 7 and 8, Test Road');
  });

  it('sources of the same page are listed once, pubs differing only by "The" are one pub', () => {
    const db = openDb(':memory:');
    seedGround(db);
    for (const [name, url] of [
      ['The Tollington Arms', 'http://www.guide.example/arsenal'],
      ['Tollington Arms', 'https://guide.example/arsenal?utm_source=x'],
    ]) {
      const id = addClaim(db, {
        subject: 'pub',
        pub_name: name,
        value: JSON.stringify({ name, stance: 'home' }),
        quote: 'The Tollington Arms is home fans only.',
        source_url: url,
      });
      decide(db, id, 'approved');
    }
    const pubs = (buildGroundExport(db, 'Q1', NOW).data as any).pubs;
    expect(pubs).toHaveLength(1);
    expect(pubs[0].sources).toHaveLength(1);
  });
});
