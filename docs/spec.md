# Ground research tool: design spec

A local tool that does the heavy first pass of finding away-day facts for every ground, shows what is still missing, and hands checked results to Squadvoy as JSON. A person stays in the loop: the tool proposes, you approve.

## 1. What it has to do

1. Pick a scope: a league, a team, a ground, or "everything missing field X".
2. Find sources for that scope, read them, and pull out candidate facts, each with the sentence it came from.
3. Show coverage at a glance: which grounds are complete, which have gaps, which are out of date, which have conflicting sources.
4. Let you approve, edit or reject each candidate fact in a review screen.
5. Export approved facts as JSON that Squadvoy's importer loads into `ground_guides`, `ground_pubs` and `ground_attractions`.
6. Re-run later to refresh only what is stale or missing, without redoing finished work.

Not in scope: publishing anything, writing to Squadvoy's database directly, or running on the production server.

## 2. Ingestion format: JSON, one file per ground

JSON rather than CSV, because every fact needs to carry its sources and evidence, and a fact can have several of them. CSV flattens that away. One file per ground keeps diffs readable in git and lets you re-export a single ground.

Path: `data/grounds/<wikidata_venue>.json` in this repo (committed, so every change is reviewable). The shape is defined by `schema/ground.schema.json`.

```json
{
  "schema": 1,
  "wikidata_venue": "Q123456",
  "venue_name": "Example Arena",
  "exported_at": "2026-12-10T18:00:00Z",
  "guide": {
    "away_section": {
      "value": "South stand, blocks S1 to S4",
      "sources": [
        {
          "url": "https://club.example/away-fans",
          "kind": "official_club",
          "quote": "Visiting supporters are housed in blocks S1 to S4 of the South Stand.",
          "published": "2026-08-01",
          "fetched": "2026-12-09"
        }
      ],
      "checked_on": "2026-12-10",
      "approved_by": "thomas"
    },
    "holdback_minutes": { "value": 30, "sources": [ ... ], "checked_on": "2026-12-10", "approved_by": "thomas" }
  },
  "pubs": [
    {
      "name": "The Railway Tavern",
      "stance": "away",
      "lat": 51.555,
      "lng": -0.108,
      "address": "12 Station Road",
      "walk_minutes": 10,
      "note": "Away fans only from two hours before kick-off",
      "osm_id": "node/123456789",
      "sources": [ ... ],
      "checked_on": "2026-12-10",
      "approved_by": "thomas"
    }
  ]
}
```

Rules:

- `guide` keys are exactly the `ground_guides` column names. A field that is unknown is left out, never sent as an empty string.
- Only approved facts are exported. Candidates stay inside the tool.
- `quote` is at most about 200 characters: enough to prove the fact, never a copy of the page.
- The Squadvoy importer upserts by `wikidata_venue`, and pubs by `wikidata_venue` + `name`, so re-exporting is safe. It writes `source_urls` from the union of the field sources.
- The CSV sheets in `data/targets/` stay as a manual fallback; the tool can import them as "manual" candidates so nothing you type by hand is lost.

## 3. Sources, in order of trust

| Tier | Source | How the tool gets it | Notes |
| --- | --- | --- | --- |
| 1 | Club "away supporters" or "visiting fans" pages, and the club's travel advice for each away game, domestic and European | Web search, then fetch | The best source for away blocks, entrances, bag and ticket rules. Most clubs publish one. |
| 1 | Police, city or UEFA matchday notices (meeting points, escorts, alcohol bans) | Web search, then fetch | Often only in the local language and only near the match date. |
| 1 | Football Supporters' Association Fans' Embassy guides for European away games, and FSA or supporters' trust advice for domestic grounds | Web search, then fetch | Written for exactly this audience. |
| 2 | Supporters' club sites and travel blogs by fans | Web search, then fetch | Good for pubs and practical tips. Facts only; never copy their text. |
| 2 | Reddit (club subreddits, r/soccer travel threads) | Reddit's official Data API, read-only | Good for "which pubs welcome away fans". Check Reddit's current terms for commercial use before relying on it, and keep only facts and short quotes. |
| 3 | OpenStreetMap (pubs and bars within about 1.5 km) | Overpass API | Gives every candidate pub with a location and an OSM id, but says nothing about home or away. The text sources decide the stance. ODbL licence: credit OpenStreetMap wherever pub locations show. |
| Out | Facebook groups and pages | Not used | Login-walled, and automated collection breaks Meta's terms. If a Facebook post is useful, paste its key fact in by hand with the link as the source. |
| Out | Other guide sites' compiled data (Stadianity, Away End and the like) | Not used | Their lists are their work. Reading them yourself for ideas is fine; the tool doesn't harvest them. |

Every fetch respects `robots.txt`, identifies itself with a plain user agent, waits between requests to the same site, and caches pages so a re-run doesn't fetch again.

## 4. The pipeline

Each step is a job you can run for any scope. Jobs are resumable and record what they did.

1. **Targets.** Loads the grounds (219 today: 103 from the Premier League, Championship, League One, League Two and Scottish Premiership, the rest European) from `data/targets/ground-guides.csv`, with league and teams, so you can filter by league or team.
2. **Discover.** For each ground and each missing field, runs search queries built from templates in English and the local language, for example:
   - English: `"<club>" away fans "<stadium>" turnstiles`, `"<stadium>" away end pubs`
   - German: `"<Verein>" Gästeblock Anreise`, `Gästefans Treffpunkt "<Stadt>"`
   - Italian: `settore ospiti "<stadio>"`, Spanish: `afición visitante "<estadio>"`, French: `parcage visiteurs "<stade>"`, Dutch: `uitvak "<stadion>"`, Portuguese: `adeptos visitantes "<estádio>"`
   Results are de-duplicated and stored as candidate URLs with the query that found them.
3. **Fetch.** Downloads each candidate URL once, strips it to readable text, and stores the text and its hash. Pages that haven't changed are skipped on re-runs.
4. **Extract.** Claude reads each page with the target ground named and returns candidate facts as structured JSON: field, value, the exact supporting quote, the page language, and how sure it is. Pub mentions come back with name, stance and the quote.
5. **Verify.** Code, not the model, checks that every quote really appears in the fetched text (normalised for whitespace). A fact whose quote can't be found is dropped. This is the main guard against made-up facts.
6. **Reconcile.** Groups candidates per field. Agreeing sources raise confidence; disagreeing ones mark the field as a conflict. Pubs are matched to OpenStreetMap entries by name and distance, so each gets coordinates and an id.
7. **Review.** You approve, edit or reject in the UI (section 5).
8. **Export.** Writes the JSON files for approved facts.

### Field rules

- **`avoid` pubs** need two independent sources or your own knowledge before they can be approved, and the note must say why (for example "home ultras' bar"). Labelling a business wrongly is the most harmful mistake this tool can make.
- **Meeting points and police instructions** change per match. Store them as the usual arrangement, and flag sources older than one season.
- **Staleness:** a field is stale when `checked_on` is more than 12 months old, or 6 months for meeting points, holdbacks and alcohol rules.
- **Confidence** comes from source tier, agreement and age, not from the model's own score alone.

### Nearby attractions and rival shoutouts

Each ground gets a short list (aim for 3 to 6) of things worth seeing nearby, like the card in the Anfield example: name, distance, and one or two factual sentences. Football is tribal, so a rival's ground, or a place famous for a rival, gets a **rivalry** block with a playful shoutout as well.

**Finding candidates**

- **Rival grounds from the target list.** Every target ground has coordinates, so code lists the other grounds within 5 km. Some are obvious: Dens Park and Tannadice are 300 m apart, the City Ground and Meadow Lane 400 m, Alvalade and the Luz 2.3 km.
- **Rivalries from sources.** The ground list misses rival places that aren't current league grounds: Goodison Park next to Anfield, now home to Everton Women, is the classic case. For each club, find its derbies and main rivals (Wikipedia derby articles, Wikidata, club histories), then look for the rival's current and former grounds, training grounds and famous sites near this ground.
- **General attractions.** Wikidata items with coordinates within about 3 km that have English Wikipedia articles (the number of language sitelinks is a good proxy for "worth seeing"), plus OpenStreetMap `tourism=attraction`, `tourism=museum`, `historic=*` and large `leisure=park` features. Football sites (statues, murals, the club museum, famous former grounds) rank first.

**Writing them**

- **Distance** is calculated in code from coordinates (straight line, stored in metres), never written by the model. Walking time is optional and comes from a routing service, not a guess.
- **Blurb:** one or two sentences, every fact backed by a source and checked like any other fact (the quote check applies). Specific beats generic: "Everton's home from 1892 to 2025 and a 1966 World Cup venue" rather than "a historic stadium".
- **Rivalry facts** (that the rivalry exists, its name, how fierce it is) need a source. `intensity` is `fierce`, `strong` or `friendly`.
- **Shoutouts** are opinion, not fact, and need no source, but they do need your approval. Claude drafts them after the facts are approved, following the banter rules in `AGENTS.md`. There is always one line for `everyone`. Optional extra lines target a club's own fans: the app shows the Everton fans' line to a group that follows Everton when they visit Anfield, and the line for everyone to anyone else. Remember who reads the guide: mostly the *away* fans, who may well support the rival being joked about, so the line for everyone teases the rivalry, not the reader.
- Other sports work the same way: rival grounds, derbies and shoutouts are sport-neutral.

## 5. The UI

A small local web app with three screens.

### Coverage grid

Rows are grounds, grouped by league, with a filter by league, team and status. Columns are the guide fields plus "pubs" and "attractions". Each cell shows one state:

| State | Meaning |
| --- | --- |
| Missing | No candidate found yet |
| Candidate | Found, waiting for your review |
| Conflict | Sources disagree |
| Approved | Checked and exported |
| Stale | Approved but past its refresh age |

Summary bars along the top: percentage complete per league and per field, so you can see at a glance that, say, holdback times are missing almost everywhere. Select any set of rows or columns and press "Research" to queue jobs for just that.

### Ground review

One ground at a time. For each field: the candidates side by side, each with its quote, source, tier and date, and buttons to approve, edit then approve, or reject. Pubs show on a small map with their stance colour and the OSM candidates nearby, so you can tag a pub by clicking it. Attractions show on the same map with their distance; rivalry entries show their shoutouts with buttons to approve, edit, or ask Claude for three more options. Keyboard shortcuts for approve and next, because this is where your time goes.

### Runs

A list of jobs with scope, progress, pages fetched, candidates found, errors and the Claude cost so far. A run can be paused and resumed.

## 6. Data the tool keeps (its own SQLite file, not committed)

| Table | Holds |
| --- | --- |
| `grounds` | `wikidata_venue`, name, city, league, teams, local language |
| `queries` | Search text, ground, field, when run, result count |
| `documents` | URL, source tier, fetched at, text, hash, language, HTTP status |
| `claims` | Ground, field (or pub), value, quote, document, model confidence, verified quote yes or no |
| `decisions` | Claim, approved, edited value, rejected with reason, by whom, when |
| `runs` | Scope, step, status, counts, cost, errors |

Only `decisions` and the exported JSON matter long term; the rest is a cache you can delete.

## 7. Using Claude

- **Model:** Claude Opus 5.5 (`claude-opus-5-5`) for extraction, at `low` or `medium` effort. Extraction from one page is a simple task, so lower effort keeps cost down without a smaller model; measure on a sample before changing.
- **Structured outputs:** `output_config.format` with a JSON schema for the claim list, so every response parses. Citations can't be combined with structured outputs, which is why the quote is a schema field and step 5 checks it in code.
- **Message Batches API** for the extract step: runs asynchronously at half price, which suits a few thousand pages per run. Results come back in any order, keyed by `custom_id` (use the document id).
- **Prompt caching:** keep the instructions and schema identical and first in every request, so they are cached across the batch.
- **Discovery:** use a normal search API (for example Brave Search) from code for the bulk of queries, because it is cheaper and easier to audit. Claude's server-side `web_search` tool is an option for hard cases where a ground has no hits.
- **Credentials:** `ant auth login` on your machine, or `ANTHROPIC_API_KEY` in the tool's own `.env` (never committed).
- **Rough cost:** 3,000 pages at about 8,000 tokens each is about 24 million input tokens. At Opus 5.5's $4 per million input tokens with the batch discount, that is roughly $50 per full run, plus small output costs. Refresh runs cost far less because unchanged pages are skipped.

## 8. Where it lives and how it's built

- This repo (`stadium-crawl`), separate from Squadvoy and never deployed. Squadvoy only reads the exported JSON.
- TypeScript on Node, SQLite (`better-sqlite3`), a Vite + React UI, the official Anthropic TypeScript SDK. Same stack as Squadvoy, so nothing new to learn.
- One command starts it: `npm run dev` in that folder opens the UI at a local port.

## 9. Build order

1. **Targets, coverage grid and manual entry.** Load the grounds, import the CSV sheets, show the grid, allow manual facts, export JSON. Useful on its own straight away.
2. **Squadvoy importer** (built in the Squadvoy repo, not here). Reads the JSON into `ground_guides` and `ground_pubs`, and shows the guide on the fixture trip and matchday view.
3. **Fetch and extract for a single ground**, with the quote check and the review screen. Tune the prompt on 5 grounds you know well before scaling up.
4. **Discovery with multi-language templates**, then batch runs per league.
5. **OpenStreetMap pub matching** and the map in the review screen.
6. **Attractions and rival shoutouts**, starting with the rival grounds the target list already gives.
7. **Reddit** via the official API, once its terms are confirmed.
8. **Staleness refresh runs.**

## 10. Decisions for you

- Which league to tune on first. Suggestion: the Premier League. Its 20 grounds have the most English-language sources and you know many of them, so it is the quickest way to judge the prompts. Then the Championship, then the European leagues.
- Whether Squadvoy pulls the JSON from this repo directly or from a copy committed into Squadvoy.
- Whether to show sources to Squadvoy users on the guide ("From the club's away fans page, checked March 2027"). Suggested yes: it builds trust and makes corrections easy.
