import { describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import { buildGroundExport, validateGroundJson } from '../server/export';
import { fallbackBlurb, haversineMeters, kindFromTags, normName, nearbyTargetGrounds } from '../server/attractions';

describe('normName', () => {
  it('strips stadium suffixes and club words', () => {
    expect(normName('Goodison Park')).toBe('goodison park');
    expect(normName('Anfield')).toBe('anfield');
    expect(normName('Everton FC')).toBe('everton');
    expect(normName('Etihad Stadium')).toBe('etihad');
  });
});

describe('haversineMeters', () => {
  it('measures Dens Park to Tannadice at a few hundred metres', () => {
    // Dens Park 56.4753,-2.9737; Tannadice Park 56.4747,-2.9689 — about 300m.
    const d = haversineMeters(56.4753, -2.9737, 56.4747, -2.9689);
    expect(d).toBeGreaterThan(200);
    expect(d).toBeLessThan(500);
  });

  it('is zero for identical points', () => {
    expect(haversineMeters(53.4, -2.96, 53.4, -2.96)).toBe(0);
  });
});

describe('kindFromTags', () => {
  it('maps OSM tags to schema kinds', () => {
    expect(kindFromTags({ leisure: 'park' }, 'Stanley Park')).toBe('park');
    expect(kindFromTags({ tourism: 'museum' }, 'Club Museum')).toBe('museum');
    expect(kindFromTags({ leisure: 'stadium' }, 'Some Ground')).toBe('stadium');
    expect(kindFromTags({ historic: 'castle' }, 'Old Castle')).toBe('landmark');
    expect(kindFromTags({ tourism: 'artwork', artwork_type: 'statue' }, 'King Kenny Statue')).toBe('statue_or_mural');
    expect(kindFromTags({ tourism: 'attraction' }, 'Royal Albert Dock')).toBe('landmark');
    expect(kindFromTags({ leisure: 'golf_course' }, 'Municipal Golf')).toBe('other');
  });
});

function seedGround(
  db: ReturnType<typeof openDb>,
  id: string,
  name: string,
  teams: string[],
  lat: number,
  lng: number,
) {
  db.prepare(
    `INSERT INTO grounds (wikidata_venue, venue_name, city, teams, competitions, lat, lng)
     VALUES (?, ?, 'Testville', ?, '["premier_league"]', ?, ?)`,
  ).run(id, name, JSON.stringify(teams), lat, lng);
}

describe('nearbyTargetGrounds', () => {
  it('flags target grounds within 5km as rival stadiums', () => {
    const db = openDb(':memory:');
    seedGround(db, 'Q1', 'Anfield', ['Liverpool FC'], 53.43083, -2.96083);
    seedGround(db, 'Q2', 'Hill Dickinson Stadium', ['Everton FC'], 53.4256, -3.0015);
    seedGround(db, 'Q3', 'Old Trafford', ['Manchester United FC'], 53.4631, -2.2913);
    const list = nearbyTargetGrounds(db, db.prepare('SELECT * FROM grounds WHERE wikidata_venue = ?').get('Q1') as never);
    expect(list.map((c) => c.name)).toEqual(['Hill Dickinson Stadium']);
    expect(list[0]!.rivalry?.rivalTeam).toBe('Everton FC');
    expect(list[0]!.distanceM).toBeGreaterThan(2500);
    expect(list[0]!.distanceM).toBeLessThan(4000);
  });

  it('skips itself and grounds with no coordinates', () => {
    const db = openDb(':memory:');
    seedGround(db, 'Q1', 'Anfield', ['Liverpool FC'], 53.43083, -2.96083);
    db.prepare("INSERT INTO grounds (wikidata_venue, venue_name, teams, competitions) VALUES ('Q4', 'No Coords', '[]', '[]')").run();
    const list = nearbyTargetGrounds(db, db.prepare('SELECT * FROM grounds WHERE wikidata_venue = ?').get('Q1') as never);
    expect(list).toEqual([]);
  });
});

describe('export attractions', () => {
  function seedAndClaim(db: ReturnType<typeof openDb>) {
    seedGround(db, 'Q1', 'Anfield', ['Liverpool FC'], 53.43083, -2.96083);
    const payload = {
      name: 'Goodison Park',
      kind: 'former_ground',
      lat: 53.4388,
      lng: -2.9663,
      distance_m: 950,
      blurb: "Everton's home from 1892 to 2025 and a 1966 World Cup venue.",
      rivalry: {
        home_team: 'Liverpool FC',
        rival_team: 'Everton FC',
        derby: 'Merseyside derby',
        intensity: 'fierce',
        quote: 'The Merseyside derby is the name given to matches between Everton and Liverpool.',
        source_url: 'https://en.wikipedia.org/wiki/Merseyside_derby',
      },
    };
    const info = db
      .prepare(
        `INSERT INTO claims (ground_id, subject, field, pub_name, value, quote, source_url, source_kind, source_tier, checked_on, created_at)
         VALUES ('Q1', 'attraction', NULL, 'Goodison Park', ?, ?, ?, 'wikipedia', 2, '2026-12-10', '2026-12-01T00:00:00Z')`,
      )
      .run(
        JSON.stringify(payload),
        payload.rivalry.quote,
        payload.rivalry.source_url,
      );
    const claimId = Number(info.lastInsertRowid);
    db.prepare("INSERT INTO decisions (claim_id, action, decided_by, decided_at) VALUES (?, 'approved', 'thomas', '2026-12-10T10:00:00Z')").run(claimId);
    const sh = db
      .prepare(
        `INSERT INTO claims (ground_id, subject, field, pub_name, value, quote, source_url, source_kind, checked_on, created_at)
         VALUES ('Q1', 'shoutout', NULL, 'Goodison Park', ?, '', 'urn:claude:shoutouts', 'manual', '2026-12-10', '2026-12-01T00:00:00Z')`,
      )
      .run(
        JSON.stringify({ attraction: 'Goodison Park', audience: 'everyone', line: 'A short walk back to civilisation.', written_by: 'claude' }),
      );
    db.prepare("INSERT INTO decisions (claim_id, action, decided_by, decided_at) VALUES (?, 'approved', 'thomas', '2026-12-10T10:01:00Z')").run(Number(sh.lastInsertRowid));
  }

  it('exports an attraction with rivalry and approved shoutouts', () => {
    const db = openDb(':memory:');
    seedAndClaim(db);
    const { data, problems } = buildGroundExport(db, 'Q1', new Date('2026-12-10T18:00:00Z'));
    expect(problems).toEqual([]);
    const attrs = (data!.attractions as Record<string, unknown>[]);
    expect(attrs).toHaveLength(1);
    const a = attrs[0]!;
    expect(a.name).toBe('Goodison Park');
    expect(a.kind).toBe('former_ground');
    expect(a.distance_m).toBe(950);
    const rivalry = a.rivalry as Record<string, unknown>;
    expect(rivalry.rival_team).toBe('Everton FC');
    expect(rivalry.derby).toBe('Merseyside derby');
    expect(rivalry.intensity).toBe('fierce');
    const shoutouts = rivalry.shoutouts as { audience: string; line: string; written_by: string }[];
    expect(shoutouts).toHaveLength(1);
    expect(shoutouts[0]!.audience).toBe('everyone');
    expect(shoutouts[0]!.written_by).toBe('claude');
    expect(validateGroundJson(data)).toEqual([]);
  });

  it('omits the rivalry block when no shoutout is approved', () => {
    const db = openDb(':memory:');
    seedGround(db, 'Q1', 'Anfield', ['Liverpool FC'], 53.43083, -2.96083);
    const payload = {
      name: 'Goodison Park',
      kind: 'former_ground',
      lat: 53.4388,
      lng: -2.9663,
      distance_m: 950,
      blurb: 'A stadium.',
      rivalry: { home_team: 'Liverpool FC', rival_team: 'Everton FC', derby: 'Merseyside derby', intensity: 'fierce', quote: '', source_url: '' },
    };
    const info = db
      .prepare(
        `INSERT INTO claims (ground_id, subject, pub_name, value, quote, source_url, source_kind, checked_on, created_at)
         VALUES ('Q1', 'attraction', 'Goodison Park', ?, '', 'https://en.wikipedia.org/wiki/Goodison_Park', 'wikipedia', '2026-12-10', '2026-12-01T00:00:00Z')`,
      )
      .run(JSON.stringify(payload));
    db.prepare("INSERT INTO decisions (claim_id, action, decided_by, decided_at) VALUES (?, 'approved', 'thomas', '2026-12-10T10:00:00Z')").run(Number(info.lastInsertRowid));
    // shoutout claim left pending
    db.prepare(
      `INSERT INTO claims (ground_id, subject, pub_name, value, quote, source_url, source_kind, checked_on, created_at)
       VALUES ('Q1', 'shoutout', 'Goodison Park', ?, '', 'urn:claude:shoutouts', 'manual', '2026-12-10', '2026-12-01T00:00:00Z')`,
    ).run(JSON.stringify({ attraction: 'Goodison Park', audience: 'everyone', line: 'Pending line.', written_by: 'claude' }));
    const { data } = buildGroundExport(db, 'Q1', new Date('2026-12-10T18:00:00Z'));
    const a = (data!.attractions as Record<string, unknown>[])[0]!;
    expect(a.rivalry).toBeUndefined();
    expect(validateGroundJson(data)).toEqual([]);
  });
});

describe('fallbackBlurb', () => {
  it('says what the place is and nothing more', () => {
    expect(fallbackBlurb({ kind: 'park' })).toBe('A public park.');
    expect(
      fallbackBlurb({
        kind: 'former_ground',
        rivalry: { homeTeam: 'Liverpool FC', rivalTeam: 'Everton', derby: 'Merseyside derby', intensity: 'fierce', quote: '', sourceUrl: '' },
      }),
    ).toBe('A former ground of Everton.');
  });
});
