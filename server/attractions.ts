// Nearby attractions + rivalry detection (spec: "Nearby attractions and rival
// shoutouts"). Code finds candidates and computes distances; the model only
// writes blurbs and rates rivalries, with quotes checked verbatim as usual.

import type { Db } from './db';
import type { GroundRow } from './store';
import { normaliseText, verifyQuote } from './quotes';
import { numbersSupported } from './support';
import { betaCreateWithRetry, EXTRACTION_MODEL } from './extract';
import { USER_AGENT } from './fetcher';
import { RIVALRY_INTENSITIES, type AttractionKind, type RivalryIntensity } from './fields';
import type Anthropic from '@anthropic-ai/sdk';

const WDQS_URL = 'https://query.wikidata.org/sparql';
const WIKI_API = 'https://en.wikipedia.org/w/api.php';
const WIKI_REST = 'https://en.wikipedia.org/api/rest_v1/page/summary';
const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';

const NEARBY_GROUND_M = 5000;
const NEARBY_POI_M = 4000;
const WIKIDATA_RADIUS_KM = 3;
const MAX_CANDIDATES = 12;
const MAX_CLUB_SEARCHES = 3;

/** Strip tags, club suffixes and punctuation so name matching is forgiving. */
export function normName(s: string): string {
  return normaliseText(s)
    .replace(/\b(stadium|ground|arena|the|fc|cf|afc|sc|club|de|olympique|sporting)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

// ---- polite fetching ---------------------------------------------------

const lastHitAt = new Map<string, number>();

async function pace(url: string, minMs = 1200): Promise<void> {
  const host = new URL(url).host;
  const wait = (lastHitAt.get(host) ?? 0) + minMs - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastHitAt.set(host, Date.now());
}

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  await pace(url);
  const res = await fetch(url, {
    ...init,
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ---- candidate model ----------------------------------------------------

export interface RivalryInfo {
  homeTeam: string;
  rivalTeam: string;
  derby: string;
  intensity: RivalryIntensity;
  quote: string;
  sourceUrl: string;
}

export interface Candidate {
  name: string;
  kind: AttractionKind;
  lat: number;
  lng: number;
  distanceM: number;
  osmId?: string;
  wikidata?: string;
  wikiTitle?: string;
  rivalry?: RivalryInfo;
  tags?: Record<string, string>;
  /** Wikipedia language editions: how well known the place is. */
  sitelinks?: number;
}

/** Well known enough (many Wikipedia editions) to lead the card, like Stanley Park between Anfield and Goodison. */
const NOTABLE_SITELINKS = 15;

export function kindFromTags(tags: Record<string, string>, name: string): AttractionKind {
  const n = normaliseText(name);
  const sport = normaliseText(tags.sport ?? '');
  const artwork = normaliseText(tags.artwork_type ?? '');
  const tourism = tags.tourism ?? '';
  const historic = tags.historic ?? '';
  const leisure = tags.leisure ?? '';
  const amenity = tags.amenity ?? '';
  const football =
    /\b(football|soccer|fc|f c)\b/.test(n) || sport === 'soccer' || sport === 'football';
  if (artwork && (football || /statue|mural|sculpture|bust/.test(artwork))) return 'statue_or_mural';
  if (tourism === 'artwork' || historic === 'memorial' || historic === 'monument') return 'statue_or_mural';
  if (leisure === 'stadium' || leisure === 'sports_centre' || leisure === 'ice_rink' || leisure === 'racetrack') return 'stadium';
  if (/\b(memorial|statue|monument|mural|sculpture)\b/i.test(name)) return 'statue_or_mural';
  if (football) return 'football_site';
  if (tourism === 'museum' || tourism === 'gallery') return 'museum';
  if (leisure === 'park' || leisure === 'garden' || leisure === 'nature_reserve' || leisure === 'marina' || leisure === 'common') return 'park';
  if (leisure === 'golf_course' || leisure === 'pitch') return 'other';
  if (amenity === 'restaurant' || amenity === 'pub' || amenity === 'cafe' || amenity === 'fast_food' || amenity === 'marketplace' || amenity === 'food_court') return 'food_and_drink';
  if (tourism || historic || amenity === 'theatre' || amenity === 'arts_centre' || tags.man_made === 'pier' || tags.building === 'cathedral') return 'landmark';
  return 'other';
}

const STADIUM_TYPE =
  /stadium|arena|sports? (venue|ground)|athletics|velodrome|race ?(course|track)|cricket ground|ice rink|ballpark|football (ground|venue|stadium)|soccer (venue|stadium)/i;

/** Kind from Wikidata "instance of" labels, falling back to the name. */
export function kindFromTypes(types: string[], name: string): AttractionKind {
  const t = types.join(' | ').toLowerCase();
  if (STADIUM_TYPE.test(t)) return /former|defunct|demolished/.test(t) ? 'former_ground' : 'stadium';
  if (/museum|art gallery|gallery/.test(t)) return 'museum';
  if (/monument|memorial|statue|mural|sculpture|artwork|war memorial/.test(t)) return 'statue_or_mural';
  if (/park|garden|nature reserve|arboretum|common|heath/.test(t)) return 'park';
  if (/pub|restaurant|cafe|market|food|drink|\bbar\b|brewery/.test(t)) return 'food_and_drink';
  if (/church|cathedral|castle|tower|dock|arch\b|hall|theatre|bridge|pier|square|abbey|palace|fort|lighthouse|windmill|building|house|site/.test(t)) return 'landmark';
  // Untyped items still deserve a guess from the name, e.g. Stanley Park.
  if (/\b(stadium|arena|sports? ground|ballpark)\b/i.test(name)) return 'stadium';
  if (/\b(park|gardens?|common|heath|meadows?|nature reserve)\b/i.test(name)) return 'park';
  if (/\b(museum|gallery)\b/i.test(name)) return 'museum';
  if (/\b(statue|memorial|monument|mural|sculpture)\b/i.test(name)) return 'statue_or_mural';
  if (/\b(castle|cathedral|church|abbey|tower|theatre|palace|fort|dock|lighthouse|market|square|hall|house|gates?)\b/i.test(name)) return 'landmark';
  return kindFromTags({}, name);
}

// ---- sources ------------------------------------------------------------

interface WikiHit {
  title: string;
  url: string;
  extract: string;
}

async function wikiSearch(title: string): Promise<string | null> {
  const url = `${WIKI_API}?action=opensearch&search=${encodeURIComponent(title)}&limit=1&namespace=0&format=json&origin=*`;
  const data = (await getJson(url)) as [string, string[], string[], string[]];
  return data[1]?.[0] ?? null;
}

async function wikiSummary(title: string): Promise<WikiHit | null> {
  try {
    const data = (await getJson(`${WIKI_REST}/${encodeURIComponent(title)}`)) as {
      type?: string;
      extract?: string;
      content_urls?: { desktop?: { page?: string } };
    };
    if (!data.extract || data.type === 'disambiguation') return null;
    return {
      title,
      extract: data.extract,
      url: data.content_urls?.desktop?.page ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`,
    };
  } catch {
    return null;
  }
}

/** The enwiki article title a Wikidata item links to — exact, no guessing. */
async function wikiTitleFor(wikidataId: string): Promise<string | null> {
  const data = (await getJson(
    `${WIKIDATA_API}?action=wbgetentities&ids=${wikidataId}&props=sitelinks&sitefilter=enwiki&format=json&origin=*`,
  )) as { entities?: Record<string, { sitelinks?: Record<string, { title: string }> }> };
  return data.entities?.[wikidataId]?.sitelinks?.enwiki?.title ?? null;
}

async function wikiSummaryFor(
  name: string,
  city?: string | null,
  wikidataId?: string,
): Promise<WikiHit | null> {
  // Exact sitelink wins: without it, "Stanley Park" resolves to Vancouver.
  if (wikidataId) {
    try {
      const title = await wikiTitleFor(wikidataId);
      if (title) {
        const hit = await wikiSummary(title);
        if (hit) return hit;
      }
    } catch {
      /* fall back to search */
    }
  }
  for (const q of [city ? `${name} ${city}` : null, name]) {
    if (!q) continue;
    const title = await wikiSearch(q);
    if (!title) continue;
    const hit = await wikiSummary(title);
    if (hit) return hit;
  }
  return null;
}

/** The "Rivalries"/"Derbies" section text of a club's article, if it exists. */
export async function clubRivalryText(club: string): Promise<{ text: string; url: string } | null> {
  const title = await wikiSearch(club);
  if (!title) return null;
  const list = (await getJson(
    `${WIKI_API}?action=parse&page=${encodeURIComponent(title)}&prop=sections&format=json&origin=*`,
  )) as { parse?: { sections?: { index: string; line: string }[] } };
  const target = list.parse?.sections?.find((s) => /rivalr|derby|derbies|feud/i.test(s.line));
  if (!target) return null;
  const sec = (await getJson(
    `${WIKI_API}?action=parse&page=${encodeURIComponent(title)}&section=${target.index}&prop=text&format=json&origin=*`,
  )) as { parse?: { text?: { '*'?: string } } };
  const html = sec.parse?.text?.['*'] ?? '';
  const text = html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\[[0-9]+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return { text: text.slice(0, 12000), url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}` };
}

interface RivalEntry {
  rival_club: string;
  derby: string;
  intensity: RivalryIntensity;
  quote: string;
}

/** Extract rival clubs from the rivalries section text; quotes verified. */
export async function extractRivals(
  homeTeam: string,
  text: string,
): Promise<{ rivals: RivalEntry[]; cost: number }> {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['rivals'],
    properties: {
      rivals: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['rival_club', 'derby', 'intensity', 'quote'],
          properties: {
            rival_club: { type: 'string', description: 'The rival club name as written' },
            derby: { type: 'string', description: 'Usual name of the fixture, e.g. Merseyside derby. Empty if none' },
            intensity: { type: 'string', enum: [...RIVALRY_INTENSITIES] },
            quote: {
              type: 'string',
              description: 'The exact sentence from the text showing this club is a rival',
            },
          },
        },
      },
    },
  };
  const msg = await betaCreateWithRetry({
    model: EXTRACTION_MODEL,
    max_tokens: 2000,
    betas: ['structured-outputs-2025-11-13'],
    system: `You list ${homeTeam}'s rival clubs from a section of their Wikipedia article. Only clubs the text presents as rivals or derby opponents; not every opponent they have ever played. Quote verbatim.`,
    messages: [{ role: 'user', content: `SECTION TEXT:\n${text}` }],
    output_config: { format: { type: 'json_schema', schema } },
  });
  const cost = usageOf(msg);
  const raw = textOf(msg);
  let rivals: RivalEntry[] = [];
  try {
    const parsed = JSON.parse(raw) as { rivals?: RivalEntry[] };
    rivals = (parsed.rivals ?? [])
      .filter((r) => r.rival_club && RIVALRY_INTENSITIES.includes(r.intensity))
      .filter((r) => !r.quote || verifyQuote(r.quote, text));
  } catch {
    rivals = [];
  }
  return { rivals, cost };
}

function textOf(message: Anthropic.Message): string {
  return message.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function usageOf(msg: Anthropic.Message): number {
  const u = msg.usage;
  return ((u?.input_tokens ?? 0) * 4 + (u?.output_tokens ?? 0) * 20) / 1_000_000;
}

// ---- wikidata venue lookup ----------------------------------------------

interface WdEntity {
  id: string;
  labels?: Record<string, { value: string }>;
  claims?: Record<
    string,
    {
      mainsnak: {
        snaktype?: string;
        datavalue?: { value: { id?: string }; type: string };
      };
      qualifiers?: Record<string, { datavalue?: { value: unknown } }[]>;
    }[]
  >;
}

async function wdEntity(id: string): Promise<WdEntity | null> {
  const data = (await getJson(
    `${WIKIDATA_API}?action=wbgetentities&ids=${id}&props=labels|claims&languages=en&format=json&origin=*`,
  )) as { entities?: Record<string, WdEntity> };
  return data.entities?.[id] ?? null;
}

async function wdSearch(query: string): Promise<string | null> {
  const data = (await getJson(
    `${WIKIDATA_API}?action=wbsearchentities&search=${encodeURIComponent(query)}&language=en&limit=1&format=json&origin=*`,
  )) as { search?: { id: string }[] };
  return data.search?.[0]?.id ?? null;
}

function entityCoord(e: WdEntity): { lat: number; lng: number } | null {
  const c = e.claims?.P625?.[0]?.mainsnak?.datavalue?.value as
    | { latitude?: number; longitude?: number }
    | undefined;
  return c?.latitude != null && c?.longitude != null ? { lat: c.latitude, lng: c.longitude } : null;
}

/**
 * Every ground a club has called home, current and former, from Wikidata:
 * the club's home venues (P115, ended ones included) and every venue naming
 * the club as an occupant (P466). The second matters: Goodison Park is
 * Everton's only through "occupant", and Anfield was Everton's until 1892.
 * The club is found by name among items with a sport (P641), never a town of the same name.
 */
export async function rivalVenues(clubName: string): Promise<{ id: string; name: string; lat: number; lng: number; former: boolean }[]> {
  const clubId = await sportsClubId(clubName);
  if (!clubId) return [];
  // Each branch binds its own coordinates: a shared trailing pattern makes WDQS scan every coordinate and time out.
  const sparql = `SELECT ?v ?vLabel ?coord ?end ?closed WHERE {
  { wd:${clubId} p:P115 ?st . ?st ps:P115 ?v . ?v wdt:P625 ?coord .
    OPTIONAL { ?st pq:P582 ?end } OPTIONAL { ?v wdt:P576 ?closed } }
  UNION
  { ?v p:P466 ?st . ?st ps:P466 wd:${clubId} . ?v wdt:P625 ?coord .
    OPTIONAL { ?st pq:P582 ?end } OPTIONAL { ?v wdt:P576 ?closed } }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}`;
  const out = new Map<string, { id: string; name: string; lat: number; lng: number; former: boolean }>();
  for (const b of await sparqlRows(sparql)) {
    const m = /Point\((-?\d+\.?\d*) (-?\d+\.?\d*)\)/.exec(b.coord?.value ?? '');
    const id = b.v?.value.split('/').pop();
    if (!m || !id || !b.vLabel?.value || /^Q\d+$/.test(b.vLabel.value)) continue;
    const former = Boolean(b.end?.value || b.closed?.value);
    const prev = out.get(id);
    // A ground the club left and came back to (an ended and an open statement) is current.
    if (prev) prev.former = prev.former && former;
    else out.set(id, { id, name: b.vLabel.value, lng: Number(m[1]), lat: Number(m[2]), former });
  }
  return [...out.values()];
}

async function sparqlRows(sparql: string): Promise<Record<string, { value: string }>[]> {
  const data = (await getJson(`${WDQS_URL}?query=${encodeURIComponent(sparql)}&format=json`, {
    headers: { Accept: 'application/sparql-results+json' },
  })) as { results?: { bindings?: Record<string, { value: string }>[] } };
  return data.results?.bindings ?? [];
}

/** The best search hit for a name that is a sports club (has a sport, P641): "Everton" is the club, not the district. */
export async function sportsClubId(clubName: string): Promise<string | null> {
  const search = clubName.replace(/["\\]/g, '');
  const rows = await sparqlRows(`SELECT ?club ?ord WHERE {
  SERVICE wikibase:mwapi {
    bd:serviceParam wikibase:endpoint "www.wikidata.org"; wikibase:api "EntitySearch";
      mwapi:search "${search}"; mwapi:language "en"; mwapi:limit "7" .
    ?club wikibase:apiOutputItem mwapi:item .
    ?ord wikibase:apiOrdinal true .
  }
  ?club wdt:P641 ?sport .
}`);
  // Ordered here, not in SPARQL: WDQS applies a LIMIT to the search before the sport filter.
  const best = rows.sort((a, b) => Number(a.ord?.value ?? 99) - Number(b.ord?.value ?? 99))[0];
  return best?.club?.value.split('/').pop() ?? null;
}

// ---- wikidata sitelinked items ------------------------------------------

interface WdItem {
  id: string;
  name: string;
  lat: number;
  lng: number;
  sitelinks: number;
  types: string[];
}

// Types that make a Wikidata item a poor "attraction" pick: places you pass
// through rather than visit.
const BORING_TYPE =
  /suburb|neighbourhood|electoral|constituenc|ward|railway station|metro station|tram stop|bus stop|bus station|station|road|street|postcode|postal|parish|administrative|municipal|district|human settlement|settlement|village|^town$|borough|locality|route|line|motorway|cemeter|hospital|school|universit|college|court|police|prison|jail|library|hous(e|ing) estate|proposed|unbuilt|cancelled|abandoned/i;

// And titles that are never a fun card, whatever their type.
const GRIM_TITLE = /murder|killing|death of|disaster|massacre|bombing|attack on|shooting|siege|suicide|tragedy|collapse of|fire of|riot/i;

async function wikidataNearby(lat: number, lng: number, selfQid: string): Promise<WdItem[]> {
  const sparql = `SELECT ?item ?itemLabel ?coord ?sitelinks WHERE {
  SERVICE wikibase:around {
    ?item wdt:P625 ?coord .
    bd:serviceParam wikibase:center "Point(${lng} ${lat})"^^geo:wktLiteral .
    bd:serviceParam wikibase:radius "${WIKIDATA_RADIUS_KM}" .
  }
  ?item wikibase:sitelinks ?sitelinks .
  FILTER(?sitelinks >= 6 && ?item != wd:${selfQid})
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} ORDER BY DESC(?sitelinks) LIMIT 100`;
  const data = (await getJson(`${WDQS_URL}?query=${encodeURIComponent(sparql)}&format=json`, {
    headers: { Accept: 'application/sparql-results+json' },
  })) as { results?: { bindings?: Record<string, { value: string }>[] } };
  const items: WdItem[] = [];
  for (const b of data.results?.bindings ?? []) {
    const m = /Point\((-?\d+\.?\d*) (-?\d+\.?\d*)\)/.exec(b.coord?.value ?? '');
    if (!m || !b.itemLabel?.value || GRIM_TITLE.test(b.itemLabel.value)) continue;
    items.push({
      id: b.item!.value.split('/').pop()!,
      name: b.itemLabel.value,
      lng: Number(m[1]),
      lat: Number(m[2]),
      sitelinks: Number(b.sitelinks?.value ?? 0),
      types: [],
    });
  }
  // Fetch each item's P31 classes in one call, then label the type ids in
  // one more, so boring types (suburbs, stations, wards) can be filtered out.
  const ids = items.map((i) => i.id);
  const itemTypes = new Map<string, string[]>();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const ents = (await getJson(
      `${WIKIDATA_API}?action=wbgetentities&ids=${batch.join('|')}&props=claims&format=json&origin=*`,
    )) as { entities?: Record<string, WdEntity> };
    for (let j = 0; j < batch.length; j++) {
      const e = ents.entities?.[batch[j]!];
      itemTypes.set(
        batch[j]!,
        (Object.values(e?.claims?.P31 ?? {})
          .map((s) => (s.mainsnak?.datavalue?.value as { id?: string })?.id)
          .filter(Boolean) as string[]).slice(0, 8),
      );
    }
  }
  const allTypeIds = [...new Set([...itemTypes.values()].flat())];
  const typeLabels = new Map<string, string>();
  for (let i = 0; i < allTypeIds.length; i += 50) {
    const ents = (await getJson(
      `${WIKIDATA_API}?action=wbgetentities&ids=${allTypeIds.slice(i, i + 50).join('|')}&props=labels&languages=en&format=json&origin=*`,
    )) as { entities?: Record<string, { labels?: Record<string, { value: string }> }> };
    for (const [tid, e] of Object.entries(ents.entities ?? {})) {
      if (e.labels?.en?.value) typeLabels.set(tid, e.labels.en.value);
    }
  }
  for (const item of items) {
    item.types = (itemTypes.get(item.id) ?? []).map((t) => typeLabels.get(t) ?? t);
  }
  return items.filter((i) => !i.types.some((t) => BORING_TYPE.test(t)));
}

// ---- OSM via Nominatim ---------------------------------------------------
// overpass-api.de bans this host and its mirrors are down or stale, so POIs
// come from Nominatim category searches instead (same ODbL data, 1 req/s).

const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const POI_TERMS = [
  'park',
  'stadium',
  'museum',
  'gallery',
  'theatre',
  'castle',
  'cathedral',
  'monument',
  'statue',
  'memorial',
  'attraction',
  'garden',
];

// Only classes that can hold something worth visiting. This drops streets,
// postcodes, boundaries and buildings that Nominatim also matches.
const NOMINATIM_CLASSES = new Set(['tourism', 'leisure', 'historic', 'man_made', 'natural']);
const NOMINATIM_AMENITY = /theatre|arts_centre|marketplace/;
const STREET_NAME = /\b(road|street|avenue|lane|drive|close|terrace|row|crescent|grove|boulevard)\b$/i;

async function nominatimPois(
  lat: number,
  lng: number,
): Promise<{ osmId: string; name: string; lat: number; lng: number; tags: Record<string, string> }[]> {
  const dLat = NEARBY_POI_M / 111320;
  const dLng = dLat / Math.cos((lat * Math.PI) / 180);
  const viewbox = `${lng - dLng},${lat + dLat},${lng + dLng},${lat - dLat}`;
  const seen = new Set<string>();
  const out: { osmId: string; name: string; lat: number; lng: number; tags: Record<string, string> }[] = [];
  for (const term of POI_TERMS) {
    const url = `${NOMINATIM}?q=${term}&viewbox=${viewbox}&bounded=1&format=jsonv2&limit=12&extratags=1`;
    const data = (await getJson(url)) as {
      osm_type?: string;
      osm_id?: number;
      lat?: string;
      lon?: string;
      category?: string;
      class?: string;
      type?: string;
      name?: string;
      display_name?: string;
      extratags?: Record<string, string>;
    }[];
    for (const e of data ?? []) {
      const id = `${e.osm_type}/${e.osm_id}`;
      if (seen.has(id) || !e.name || !e.lat || !e.lon) continue;
      const cls = e.category ?? e.class ?? ''; // jsonv2 calls it category
      const keep =
        NOMINATIM_CLASSES.has(cls) || (cls === 'amenity' && NOMINATIM_AMENITY.test(e.type ?? ''));
      if (!keep || STREET_NAME.test(e.name)) continue;
      const d = haversineMeters(lat, lng, Number(e.lat), Number(e.lon));
      if (d > NEARBY_POI_M) continue;
      seen.add(id);
      const tags: Record<string, string> = { ...e.extratags };
      if (cls && e.type) tags[cls] = e.type;
      out.push({ osmId: id, name: e.name, lat: Number(e.lat), lng: Number(e.lon), tags });
    }
  }
  return out;
}

// ---- blurb --------------------------------------------------------------

export async function writeBlurb(
  ground: GroundRow,
  teams: string[],
  c: Candidate,
  sourceText: string | null,
): Promise<{ blurb: string; quote: string; status: string; cost: number }> {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['blurb', 'quote', 'status'],
    properties: {
      blurb: { type: 'string', description: 'One or two short factual sentences, under 220 characters' },
      quote: { type: 'string', description: 'Verbatim sentence(s) from the text backing the facts. Empty if no facts used' },
      status: {
        type: 'string',
        enum: ['current', 'former', 'proposed', 'other'],
        description:
          'For stadiums and grounds: current if a club still plays there, former if it is closed or its club moved out, proposed if it was never built or is under construction. Use other for anything else.',
      },
    },
  };
  const solemn = /memorial|disaster|remembrance|died|death/i.test(c.name + ' ' + (sourceText ?? ''));
  // Banter belongs in the shoutouts, which a person approves line by line; the blurb is the plain fact.
  const tone = solemn ? 'Brief, factual and respectful.' : 'Plain and factual, written for a visiting fan. No jokes, no opinions.';
  if (!sourceText?.trim()) {
    return { blurb: fallbackBlurb(c), quote: '', status: c.kind === 'former_ground' ? 'former' : 'other', cost: 0 };
  }
  const msg = await betaCreateWithRetry({
    model: EXTRACTION_MODEL,
    max_tokens: 600,
    betas: ['structured-outputs-2025-11-13'],
    system: `You write a "nearby attractions" card line for ${ground.venue_name}, home of ${teams.join(', ')}, for visiting fans. ${tone} UK English, plain short sentences. Every fact must come from the text, and "quote" must hold the sentence(s) it came from, copied exactly. Do not mention the distance (the card shows it).`,
    messages: [
      {
        role: 'user',
        content:
          `Attraction: "${c.name}" (${c.kind}).\n` + `TEXT (only facts you may use):\n${sourceText.slice(0, 4000)}`,
      },
    ],
    output_config: { format: { type: 'json_schema', schema } },
  });
  let blurb = '';
  let quote = '';
  let status = 'other';
  try {
    const parsed = JSON.parse(textOf(msg)) as { blurb?: string; quote?: string; status?: string };
    blurb = (parsed.blurb ?? '').trim().replace(/[—–]/g, '-').slice(0, 240);
    quote = (parsed.quote ?? '').trim();
    if (['current', 'former', 'proposed', 'other'].includes(parsed.status ?? '')) status = parsed.status!;
  } catch {
    /* fall through */
  }
  // A blurb ships only with a verified quote that holds its numbers; otherwise the plain fallback.
  if (!blurb || !quote || !verifyQuote(quote, sourceText) || !numbersSupported(blurb, quote)) {
    return { blurb: fallbackBlurb(c), quote: '', status, cost: usageOf(msg) };
  }
  return { blurb, quote, status, cost: usageOf(msg) };
}

const KIND_LINE: Record<AttractionKind, string> = {
  landmark: 'A local landmark.',
  museum: 'A museum.',
  park: 'A public park.',
  stadium: 'A sports ground.',
  former_ground: 'A former sports ground.',
  statue_or_mural: 'A statue or mural.',
  football_site: 'A football site.',
  food_and_drink: 'Food and drink.',
  other: 'A place of interest.',
};

/** The blurb when there is no verified fact to say: what the place is, nothing more. */
export function fallbackBlurb(c: Pick<Candidate, 'kind' | 'rivalry'>): string {
  if (c.rivalry && c.kind === 'former_ground') return `A former ground of ${c.rivalry.rivalTeam}.`;
  if (c.rivalry && c.kind === 'stadium') return `Home of ${c.rivalry.rivalTeam}.`;
  return KIND_LINE[c.kind];
}

// ---- shoutouts ----------------------------------------------------------

const BANTER_RULES = `Shoutout rules: cheeky, never cruel. Joke about results, trophies, relegations, the ground, the weather, nicknames and the rivalry itself. Never joke about stadium disasters or death, religion, sectarianism, race, nationality, sexuality, violence, hooliganism, or players' private lives. Do not punch down at a small club's money troubles or at fans themselves. When unsure, go gentler.`;

export async function draftShoutoutLines(
  homeTeam: string,
  r: RivalryInfo,
  attractionName: string,
  distanceM: number,
  former = false,
): Promise<{ lines: { audience: string; line: string }[]; cost: number }> {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['lines'],
    properties: {
      lines: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['audience', 'line'],
          properties: {
            audience: {
              type: 'string',
              description: `"everyone", "${homeTeam}" or "${r.rivalTeam}"`,
            },
            line: { type: 'string', description: 'One line, under 150 characters' },
          },
        },
      },
    },
  };
  const msg = await betaCreateWithRetry({
    model: EXTRACTION_MODEL,
    max_tokens: 900,
    betas: ['structured-outputs-2025-11-13'],
    system: `You draft shoutout lines for a football ground guide. ${homeTeam} play at this ground; ${r.rivalTeam} is their rival (${r.derby || 'no named derby'}, ${r.intensity}). ${attractionName} is ${former ? `a former ground of ${r.rivalTeam}` : `${r.rivalTeam}'s ground`}, ${Math.round(distanceM)} m away.${r.quote ? ` What the source says about the rivalry: "${r.quote}"` : ''} ${BANTER_RULES} Every line must be about this place and this rivalry specifically: it should not still make sense if you swapped in another club or ground. No generic lines ("rivalry runs deep", "passions run high", "whoever you support"). Use only facts given here; invent no scores, dates or players.`,
    messages: [
      {
        role: 'user',
        content: `Write 4 lines: 1 for audience "everyone" (a visitor who may support either side or neither), 2 for "${r.rivalTeam}" fans, 1 for "${homeTeam}" fans. Each under 150 characters.`,
      },
    ],
    output_config: { format: { type: 'json_schema', schema } },
  });
  let lines: { audience: string; line: string }[] = [];
  try {
    const parsed = JSON.parse(textOf(msg)) as { lines?: { audience: string; line: string }[] };
    lines = (parsed.lines ?? [])
      .filter((l) => l.line?.trim())
      .map((l) => ({ audience: l.audience.trim(), line: l.line.trim().slice(0, 160) }));
  } catch {
    lines = [];
  }
  return { lines, cost: usageOf(msg) };
}

// ---- orchestration ------------------------------------------------------

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function firstTeam(teamsJson: string): string {
  try {
    return (JSON.parse(teamsJson) as string[])[0] ?? '';
  } catch {
    return '';
  }
}

/** Other target grounds within 5km — instant rival candidates. */
export function nearbyTargetGrounds(db: Db, g: GroundRow): Candidate[] {
  if (g.lat == null || g.lng == null) return [];
  const all = db
    .prepare('SELECT * FROM grounds WHERE lat IS NOT NULL AND lng IS NOT NULL')
    .all() as GroundRow[];
  return all
    .filter((o) => o.wikidata_venue !== g.wikidata_venue)
    .map((o) => ({
      name: o.venue_name,
      kind: 'stadium' as const,
      lat: o.lat!,
      lng: o.lng!,
      distanceM: haversineMeters(g.lat!, g.lng!, o.lat!, o.lng!),
      wikidata: o.wikidata_venue,
      rivalTeam: firstTeam(o.teams),
    }))
    .filter((c) => c.distanceM <= NEARBY_GROUND_M)
    .map((c) => ({
      ...c,
      rivalry: {
        homeTeam: firstTeam(g.teams),
        rivalTeam: (c as { rivalTeam: string }).rivalTeam,
        derby: '',
        intensity: 'strong' as const,
        quote: '',
        sourceUrl: `https://www.wikidata.org/wiki/${c.wikidata}`,
      },
    }));
}

/** Collect all attraction candidates for one ground. */
export async function collectCandidates(
  db: Db,
  g: GroundRow,
  opts?: { skipWikidata?: boolean; skipOsm?: boolean; skipRivalSearch?: boolean },
): Promise<{
  candidates: Candidate[];
  rivals: { entry: RivalEntry; sourceUrl: string }[];
  cost: number;
  errors: string[];
}> {
  const errors: string[] = [];
  let cost = 0;
  const candidates: Candidate[] = [];
  const foundRivals: { entry: RivalEntry; sourceUrl: string }[] = [];
  if (g.lat == null || g.lng == null) {
    return { candidates, rivals: foundRivals, cost, errors: ['no coordinates for this ground'] };
  }

  for (const c of nearbyTargetGrounds(db, g)) candidates.push(c);

  // Rivalries from sources: read the club's rivalries section, then look up
  // the rival's grounds (current and former) near this one. Cached per club
  // for 90 days — rivalries change rarely and each extraction costs a call.
  const homeTeam = firstTeam(g.teams);
  if (!opts?.skipRivalSearch && homeTeam) {
    try {
      const cacheKey = `rival:${normName(homeTeam)}`;
      const cached = db.prepare('SELECT value FROM settings WHERE key = ?').get(cacheKey) as
        | { value: string }
        | undefined;
      let parsed: { rivals: RivalEntry[]; sourceUrl: string; checked_on: string } | null = null;
      if (cached) {
        try {
          parsed = JSON.parse(cached.value);
        } catch {
          parsed = null;
        }
      }
      const fresh = parsed?.checked_on && Date.now() - Date.parse(parsed.checked_on) < 90 * 864e5;
      let rivals: RivalEntry[];
      let secUrl: string;
      if (fresh && parsed) {
        rivals = parsed.rivals;
        secUrl = parsed.sourceUrl;
      } else {
        const sec = await clubRivalryText(homeTeam);
        rivals = [];
        secUrl = '';
        if (sec) {
          const out = await extractRivals(homeTeam, sec.text);
          cost += out.cost;
          rivals = out.rivals;
          secUrl = sec.url;
          if (rivals.length) {
            db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
              cacheKey,
              JSON.stringify({ rivals, sourceUrl: secUrl, checked_on: new Date().toISOString() }),
            );
          }
        }
      }
      if (secUrl || rivals.length) {
        const sec = { url: secUrl };
        for (const r of rivals.slice(0, MAX_CLUB_SEARCHES)) {
          foundRivals.push({ entry: r, sourceUrl: sec.url });
          const existing = candidates.find((c) => normName(c.name).includes(normName(r.rival_club)) || normName(r.rival_club).includes(normName(c.name)));
          if (existing?.rivalry) {
            existing.rivalry.derby = r.derby || existing.rivalry.derby;
            existing.rivalry.intensity = r.intensity;
            existing.rivalry.quote = r.quote;
            existing.rivalry.sourceUrl = sec.url;
            // No continue: the rival's other grounds (Goodison beside Hill Dickinson) still count.
          }
          try {
            for (const v of await rivalVenues(r.rival_club)) {
              const d = haversineMeters(g.lat, g.lng, v.lat, v.lng);
              if (d > NEARBY_GROUND_M) continue;
              if (normName(v.name) === normName(g.venue_name)) continue;
              candidates.push({
                name: v.name,
                kind: v.former ? 'former_ground' : 'stadium',
                lat: v.lat,
                lng: v.lng,
                distanceM: d,
                wikidata: v.id,
                rivalry: {
                  homeTeam,
                  rivalTeam: r.rival_club,
                  derby: r.derby,
                  intensity: r.intensity,
                  quote: r.quote,
                  sourceUrl: sec.url,
                },
              });
            }
          } catch (e) {
            errors.push(`rival venues for ${r.rival_club}: ${(e as Error).message.slice(0, 80)}`);
          }
        }
      }
    } catch (e) {
      errors.push(`rivalries for ${homeTeam}: ${(e as Error).message.slice(0, 80)}`);
    }
  }

  if (!opts?.skipWikidata) {
    try {
      for (const w of await wikidataNearby(g.lat, g.lng, g.wikidata_venue)) {
        if (normName(w.name) === normName(g.venue_name)) continue;
        const kind = kindFromTypes(w.types, w.name);
        if (kind === 'other') continue; // untyped miscellany like suburbs and roads
        candidates.push({
          name: w.name,
          kind,
          lat: w.lat,
          lng: w.lng,
          distanceM: haversineMeters(g.lat, g.lng, w.lat, w.lng),
          wikidata: w.id,
          sitelinks: w.sitelinks,
        });
      }
    } catch (e) {
      errors.push(`wikidata nearby: ${(e as Error).message.slice(0, 80)}`);
    }
  }

  if (!opts?.skipOsm) {
    try {
      for (const p of await nominatimPois(g.lat, g.lng)) {
        if (normName(p.name) === normName(g.venue_name)) continue;
        candidates.push({
          name: p.name,
          kind: kindFromTags(p.tags, p.name),
          lat: p.lat,
          lng: p.lng,
          distanceM: haversineMeters(g.lat, g.lng, p.lat, p.lng),
          osmId: p.osmId,
          tags: p.tags,
        });
      }
    } catch (e) {
      errors.push(`nominatim: ${(e as Error).message.slice(0, 80)}`);
    }
  }

  // Dedupe by exact normalised name; merge identifiers, keep the richer
  // entry. (normName strips "stadium", which would merge Stanley Park
  // with Stanley Park Stadium — two different things.)
  const byName = new Map<string, Candidate>();
  for (const c of candidates) {
    const key = normaliseText(c.name);
    if (!key) continue;
    const prev = byName.get(key);
    if (!prev) {
      byName.set(key, c);
      continue;
    }
    prev.osmId ??= c.osmId;
    prev.wikidata ??= c.wikidata;
    prev.rivalry ??= c.rivalry;
    prev.tags ??= c.tags;
    prev.sitelinks = Math.max(prev.sitelinks ?? 0, c.sitelinks ?? 0) || undefined;
    if ((c.rivalry ? 1 : 0) > (prev.rivalry ? 1 : 0) || c.distanceM < prev.distanceM) {
      prev.name = c.name;
      prev.lat = c.lat;
      prev.lng = c.lng;
      prev.distanceM = c.distanceM;
      prev.kind = c.kind;
    }
  }
  // Also drop near-duplicates by distance (<40m) with the same kind when names
  // differ only cosmetically (already covered by normName in most cases).
  const list = [...byName.values()]
    .filter((c) => c.distanceM > 60 || c.rivalry)
    .sort((a, b) => {
      const rank = (c: Candidate) =>
        c.rivalry
          ? 0
          : c.kind === 'football_site' || c.kind === 'statue_or_mural' || (c.sitelinks ?? 0) >= NOTABLE_SITELINKS
            ? 1
            : 2;
      return rank(a) - rank(b) || a.distanceM - b.distanceM;
    });
  // Keep a spread of kinds — otherwise statue-rich cities fill the card
  // with plaques and never mention the park next door.
  const perKind = new Map<AttractionKind, number>();
  const capped = list.filter((c) => {
    const max = c.rivalry ? 6 : c.kind === 'stadium' || c.kind === 'football_site' ? 4 : 3;
    const n = perKind.get(c.kind) ?? 0;
    if (n >= max) return false;
    perKind.set(c.kind, n + 1);
    return true;
  });
  return { candidates: capped.slice(0, MAX_CANDIDATES), rivals: foundRivals, cost, errors };
}

interface AttractionPayload {
  name: string;
  kind: AttractionKind;
  lat: number;
  lng: number;
  distance_m: number;
  blurb: string;
  wikidata?: string;
  osm_id?: string;
  rivalry?: {
    home_team: string;
    rival_team: string;
    derby: string;
    intensity: RivalryIntensity;
    quote: string;
    source_url: string;
  };
}

function existingAttractionNames(db: Db, groundId: string): Set<string> {
  const rows = db
    .prepare("SELECT value, pub_name FROM claims WHERE ground_id = ? AND subject = 'attraction'")
    .all(groundId) as { value: string; pub_name: string | null }[];
  const names = new Set<string>();
  for (const r of rows) {
    try {
      names.add(normName((JSON.parse(r.value) as { name?: string }).name ?? r.pub_name ?? ''));
    } catch {
      if (r.pub_name) names.add(normName(r.pub_name));
    }
  }
  return names;
}

export interface AttractionRunResult {
  candidates: number;
  claims: number;
  dropped_unverified: number;
  cost: number;
  errors: string[];
}

/** Discover attractions for one ground, write blurbs, insert pending claims. */
export async function runAttractionsForGround(db: Db, g: GroundRow): Promise<AttractionRunResult> {
  const out: AttractionRunResult = { candidates: 0, claims: 0, dropped_unverified: 0, cost: 0, errors: [] };
  const { candidates, rivals, cost, errors } = await collectCandidates(db, g);
  out.candidates = candidates.length;
  out.cost += cost;
  out.errors.push(...errors);
  const seen = existingAttractionNames(db, g.wikidata_venue);
  const teams = JSON.parse(g.teams) as string[];
  const homeTeam = firstTeam(g.teams);
  const insert = db.prepare(
    `INSERT INTO claims (ground_id, subject, field, pub_name, value, quote, source_url, source_kind, source_tier, document_id, model_confidence, quote_verified, checked_on)
     VALUES (?, 'attraction', NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
  );
  const docInsert = db.prepare(
    `INSERT INTO documents (url, ground_id, source_tier, status, fetched_at, text, hash, source_query)
     VALUES (?, ?, 2, 'fetched', ?, ?, ?, 'attraction') ON CONFLICT(url) DO NOTHING`,
  );
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  for (const c of candidates) {
    if (seen.has(normName(c.name))) continue;
    let hit: WikiHit | null = null;
    try {
      hit = await wikiSummaryFor(c.name, g.city, c.wikidata);
    } catch {
      /* no wiki text */
    }
    // A venue named for a rival club, or a place whose summary ties it to
    // the rival club in a football context, gets the rivalry. A park that
    // merely shares the district's name does not.
    const isVenue = c.kind === 'stadium' || c.kind === 'former_ground' || c.kind === 'football_site';
    const extract = hit?.extract ?? '';
    for (const r of rivals) {
      const rc = normName(r.entry.rival_club);
      const nameMatch =
        isVenue && (normName(c.name).includes(rc) || (rc.length > 4 && rc.includes(normName(c.name))));
      const club = escapeRegex(r.entry.rival_club);
      const football = "(football|f\\s?\\.\\s?c\\.?|club|stadium|ground)";
      const textMatch =
        Boolean(extract) &&
        new RegExp(
          `(\\b${club}\\b[^.]{0,45}${football}|${football}[^.]{0,45}\\b${club}\\b)`,
          'i',
        ).test(extract);
      if (!nameMatch && !textMatch) continue;
      if (c.rivalry) {
        c.rivalry.derby ||= r.entry.derby;
        c.rivalry.intensity = r.entry.intensity;
        c.rivalry.quote ||= r.entry.quote;
        c.rivalry.sourceUrl = r.sourceUrl;
      } else {
        c.rivalry = {
          homeTeam,
          rivalTeam: r.entry.rival_club,
          derby: r.entry.derby,
          intensity: r.entry.intensity,
          quote: r.entry.quote,
          sourceUrl: r.sourceUrl,
        };
      }
      break;
    }
    // Never-built venues are not places to visit.
    if (/\bproposed\b|never built|unbuilt|under construction|was a planned/i.test(extract)) continue;
    // The summary decides former vs current ground, e.g. Goodison Park.
    if (
      (c.kind === 'stadium' || c.kind === 'football_site') &&
      /\bformer\b|was the (home|ground|stadium)|no longer|closed in (19|20)\d{2}/i.test(extract)
    ) {
      c.kind = 'former_ground';
    }
    let blurb: string;
    let quote: string;
    let status = 'other';
    try {
      const w = await writeBlurb(g, teams, c, hit?.extract ?? null);
      out.cost += w.cost;
      blurb = w.blurb;
      quote = w.quote;
      status = w.status;
    } catch (e) {
      out.errors.push(`blurb ${c.name}: ${(e as Error).message.slice(0, 80)}`);
      blurb = `${c.name}, ${(c.distanceM / 1609).toFixed(1)} mi away.`;
      quote = '';
    }
    if (status === 'proposed') continue; // never built: not a thing to visit
    if (status === 'former' && isVenue) c.kind = 'former_ground';
    const verified = !hit?.extract || (quote ? verifyQuote(quote, hit.extract) : false);
    if (hit?.extract && quote && !verified) out.dropped_unverified++;
    let documentId: number | null = null;
    if (hit) {
      const info = docInsert.run(hit.url, g.wikidata_venue, now, hit.extract, `wiki-${normName(c.name)}`);
      const row = db.prepare('SELECT id FROM documents WHERE url = ?').get(hit.url) as { id: number };
      documentId = info.changes ? Number(info.lastInsertRowid) : row.id;
    }
    const payload: AttractionPayload = {
      name: c.name.slice(0, 80),
      kind: c.kind,
      lat: c.lat,
      lng: c.lng,
      distance_m: c.distanceM,
      blurb,
      ...(c.wikidata ? { wikidata: c.wikidata } : {}),
      ...(c.osmId ? { osm_id: c.osmId } : {}),
      ...(c.rivalry
        ? {
            rivalry: {
              home_team: c.rivalry.homeTeam,
              rival_team: c.rivalry.rivalTeam,
              derby: c.rivalry.derby.slice(0, 60),
              intensity: c.rivalry.intensity,
              quote: c.rivalry.quote,
              source_url: c.rivalry.sourceUrl,
            },
          }
        : {}),
    };
    const sourceUrl = hit?.url ?? (c.osmId ? `https://www.openstreetmap.org/${c.osmId}` : `https://www.wikidata.org/wiki/${c.wikidata}`);
    const sourceKind = hit ? 'wikipedia' : c.osmId ? 'openstreetmap' : 'wikidata';
    insert.run(
      g.wikidata_venue,
      payload.name,
      JSON.stringify(payload),
      quote,
      sourceUrl,
      sourceKind,
      sourceKind === 'openstreetmap' ? 3 : 2,
      verified ? 1 : 0,
      today,
    );
    out.claims++;
  }
  return out;
}

/** Create pending shoutout claims for an approved attraction with a rivalry. */
export async function createShoutoutClaims(
  db: Db,
  groundId: string,
  attractionClaimId: number,
): Promise<{ created: number; cost: number }> {
  const claim = db
    .prepare("SELECT * FROM claims WHERE id = ? AND subject = 'attraction'")
    .get(attractionClaimId) as { value: string; ground_id: string } | undefined;
  if (!claim || claim.ground_id !== groundId) return { created: 0, cost: 0 };
  const payload = JSON.parse(claim.value) as AttractionPayload;
  if (!payload.rivalry) return { created: 0, cost: 0 };
  const { lines, cost } = await draftShoutoutLines(
    payload.rivalry.home_team,
    {
      homeTeam: payload.rivalry.home_team,
      rivalTeam: payload.rivalry.rival_team,
      derby: payload.rivalry.derby,
      intensity: payload.rivalry.intensity,
      quote: payload.rivalry.quote,
      sourceUrl: payload.rivalry.source_url,
    },
    payload.name,
    payload.distance_m,
    payload.kind === 'former_ground',
  );
  const key = normName(payload.name);
  const existing = new Set(
    (
      db
        .prepare("SELECT value FROM claims WHERE ground_id = ? AND subject = 'shoutout' AND pub_name = ?")
        .all(groundId, key) as { value: string }[]
    ).map((r) => {
      try {
        const v = JSON.parse(r.value) as { audience?: string; line?: string };
        return normaliseText(`${v.audience}:${v.line}`);
      } catch {
        return '';
      }
    }),
  );
  const insert = db.prepare(
    `INSERT INTO claims (ground_id, subject, field, pub_name, value, quote, source_url, source_kind, source_tier, quote_verified, checked_on)
     VALUES (?, 'shoutout', NULL, ?, ?, '', 'urn:claude:shoutouts', 'manual', 1, 0, ?)`,
  );
  let created = 0;
  for (const l of lines) {
    const norm = normaliseText(`${l.audience}:${l.line}`);
    if (existing.has(norm)) continue;
    insert.run(
      groundId,
      payload.name,
      JSON.stringify({ attraction: payload.name, audience: l.audience, line: l.line, written_by: 'claude' }),
      new Date().toISOString().slice(0, 10),
    );
    existing.add(norm);
    created++;
  }
  return { created, cost };
}
