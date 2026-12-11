import { describe, expect, it } from 'vitest';
import { buildQueries, normaliseUrl, type GroundCtx } from '../server/discover';
import { canonicalUrl, classifySource, isBlockedUrl } from '../server/classify';
import { GUIDE_FIELDS, type GuideField } from '../server/fields';

const ground = (over: Partial<GroundCtx> = {}): GroundCtx => ({
  wikidata_venue: 'Q1',
  venue_name: 'Signal Iduna Park',
  city: 'Dortmund',
  teams: ['Borussia Dortmund'],
  competitions: ['bundesliga'],
  local_language: 'de',
  ...over,
});

const ALL_MISSING = new Set<GuideField | 'pubs'>([...GUIDE_FIELDS, 'pubs']);

describe('buildQueries', () => {
  it('runs English templates plus local-language ones for a German ground', () => {
    const qs = buildQueries(ground(), ALL_MISSING);
    expect(qs.length).toBeGreaterThanOrEqual(4);
    expect(qs.some((q) => q.text.includes('Gästeblock'))).toBe(true);
    expect(qs.some((q) => q.text.includes('away fans'))).toBe(true);
  });

  it('skips local templates for English grounds', () => {
    const g = ground({ local_language: 'en', teams: ['Liverpool FC'], venue_name: 'Anfield' });
    const qs = buildQueries(g, ALL_MISSING);
    expect(qs.every((q) => !/Gästeblock|ospiti|parcage|uitvak|afición|adeptos/.test(q.text))).toBe(true);
  });

  it('only queries for fields that are missing', () => {
    const qs = buildQueries(ground(), new Set<GuideField | 'pubs'>(['pubs']));
    expect(qs.length).toBeGreaterThan(0);
    expect(qs.every((q) => q.fields === 'pubs')).toBe(true);
  });

  it('scope fields narrow what counts as missing', () => {
    const qs = buildQueries(ground(), ALL_MISSING, new Set(['away_section']));
    // English guide template plus the German local template both cover it.
    expect(qs.length).toBe(2);
    expect(qs.some((q) => q.text.includes('away fans'))).toBe(true);
    expect(qs.some((q) => q.text.includes('Gästeblock'))).toBe(true);
  });

  it('produces nothing when nothing is missing', () => {
    expect(buildQueries(ground(), new Set())).toEqual([]);
  });
});

describe('normaliseUrl + isBlockedUrl', () => {
  it('strips fragments and rejects non-http', () => {
    expect(normaliseUrl('https://x.com/a#b')).toBe('https://x.com/a');
    expect(normaliseUrl('ftp://x.com')).toBeNull();
    expect(normaliseUrl('not a url')).toBeNull();
  });

  it('blocks Facebook and compiled guide sites', () => {
    expect(isBlockedUrl('https://www.facebook.com/groups/awayfans')).toBe(true);
    expect(isBlockedUrl('https://stadianity.com/stadiums/x')).toBe(true);
    expect(isBlockedUrl('https://www.footballgroundguide.com/leagues/x.html')).toBe(true);
    expect(isBlockedUrl('https://www.liverpoolfc.com/fans/away')).toBe(false);
  });
});

describe('classifySource', () => {
  const teams = ['Liverpool FC'];
  it('detects official club sites by team name token', () => {
    expect(classifySource('https://www.liverpoolfc.com/fans/away', teams).kind).toBe('official_club');
  });
  it('detects police/city and supporters bodies', () => {
    expect(classifySource('https://www.merseyside.police.uk/news', teams).kind).toBe('police_or_city');
    expect(classifySource('https://thefsa.co.uk/guides/liverpool', teams).kind).toBe('supporters_body');
  });
  it('detects uefa and reddit', () => {
    expect(classifySource('https://www.uefa.com/news', teams).kind).toBe('uefa');
    expect(classifySource('https://www.reddit.com/r/LiverpoolFC', teams).kind).toBe('reddit');
  });
  it('defaults to fan_blog', () => {
    expect(classifySource('https://random-blog.example/post', teams).kind).toBe('fan_blog');
  });
});

describe('classifySource: official sites of any club', () => {
  it('reads the registrable domain, not the first label', () => {
    expect(
      classifySource('https://backend.liverpoolfc.com/sites/default/files/LFC_Visiting_Fans_Booklet.pdf', ['Liverpool FC']).kind,
    ).toBe('official_club');
  });
  it('counts an away club from the targets list as official', () => {
    expect(classifySource('https://www.tottenhamhotspur.com/news/983374/info', ['Liverpool FC']).kind).toBe('official_club');
    expect(classifySource('https://www.burnleyfootballclub.com/media-article/x', ['Arsenal FC']).kind).toBe('official_club');
  });
  it('a club booklet on a CDN is official when its file name says so', () => {
    const url = 'https://assets.ctfassets.net/d4h/2eK/876/Liverpool_Visiting_Fans_Booklet_26-27.pdf';
    expect(classifySource(url, ['Liverpool FC']).kind).toBe('official_club');
    expect(classifySource('https://assets.ctfassets.net/x/y/z/Liverpool_Menu.pdf', ['Liverpool FC']).kind).toBe('fan_blog');
  });
  it('a local paper or a council is not the club', () => {
    expect(classifySource('https://www.liverpoolecho.co.uk/sport', ['Liverpool FC']).kind).toBe('fan_blog');
    expect(classifySource('https://liverpool.gov.uk/parking', ['Liverpool FC']).kind).toBe('police_or_city');
    expect(classifySource('https://www.mancity.com/fans', ['Liverpool FC']).kind).not.toBe('police_or_city');
  });
  it('a supporters trust is a supporters body', () => {
    expect(classifySource('https://www.fulhamsupporterstrust.com/news/x', ['Liverpool FC']).kind).toBe('supporters_body');
  });
});

describe('canonicalUrl', () => {
  it('folds http, www, tracking and trailing slashes into one spelling', () => {
    expect(canonicalUrl('http://www.tothe92.co.uk/groundguide/liverpool.html')).toBe(
      canonicalUrl('https://tothe92.co.uk/groundguide/liverpool.html'),
    );
    expect(canonicalUrl('https://x.com/a.pdf?lfm_campaign=1&utm_source=2&id=3')).toBe('https://x.com/a.pdf?id=3');
    expect(canonicalUrl('https://x.com/guides/')).toBe('https://x.com/guides');
  });
});
