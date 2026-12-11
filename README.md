# stadium-crawl

A local research tool that finds away-day facts for football grounds (where the away end is, which turnstiles, meeting points, holdback times, bag and ID rules, alcohol, and which pubs welcome or should be avoided by away fans), lets a person review them, and exports approved facts as JSON for [Squadvoy](https://github.com/salsaturation/Squadvoy) to load.

## Run it

```sh
npm install
npm run dev        # UI at http://localhost:5173
```

What works today (build steps 1, 3 and 4 of `docs/spec.md`):

- 219 target grounds loaded from `data/targets/ground-guides.csv` into SQLite.
- Coverage grid: one cell per guide field plus pubs, with missing / candidate / conflict / approved / stale states, league and field summary bars, league/team/status filters, and row/column selection that queues a research run.
- Research pipeline: select grounds and press Research. A discover run runs search templates (English plus the ground's local language), stores candidate URLs, then a fetch run downloads each politely (robots.txt, identifying UA, per-host delay, hash caching so unchanged pages are skipped), then an extract run asks Claude for candidate facts. Every fact keeps its verbatim quote; code checks the quote is really in the page text before the fact becomes a candidate.
- Extraction uses the Message Batches API for larger scopes (half price) and sync calls for small ones, `claude-opus-5-5` at low effort with a cached prompt and a JSON schema output.
- Ground review screen: candidates per field with quotes and sources, approve / edit-then-approve / reject, pubs, manual fact entry, fetched source list, paste-a-URL to fetch, keyboard shortcuts (`a` approve, `r` reject, `n`/`p` next/prev ground).
- Runs screen: discover/fetch/extract jobs with progress counts, errors and Claude cost; pause and resume; queued or interrupted runs resume on server start.
- `npm run export` (or the Export button) writes `data/grounds/<wikidata_venue>.json` for approved facts only. `npm run validate` checks every file against `schema/ground.schema.json` and runs as part of `npm run build`.
- `npm run import` (or the Import button) re-reads the two CSV sheets and adds hand-filled cells as manual candidates.
- `npm test` covers the quote check, robots parsing, reconcile, staleness, discovery templates, extraction parsing and export.

Keys (`.env`, see `.env.example`):

- `PARALLEL_API_KEY` or `BRAVE_SEARCH_API_KEY` for the discover step (Parallel is preferred: cheaper and its terms allow persisting source URLs).
- `ANTHROPIC_API_KEY` for the extract step, or a fresh `claude auth login` (the tool reads the CLI OAuth token).
- `GEMINI_API_KEY` is a free alternative for extraction (AI Studio key, no card); set `EXTRACT_PROVIDER=gemini` to force it.
- Optional overrides: `ANTHROPIC_MODEL`, `GEMINI_MODEL`, `EXTRACT_SYNC=1` (never use the batch API), `FETCH_DELAY_MS`, `SEARCH_DELAY_MS`, `EXTRACT_SYNC_THRESHOLD`.

Not built yet: OSM pub matching and the map, Reddit via the official API, staleness refresh scheduling. See `docs/spec.md` section 9 for the build order.

Docs:

- `AGENTS.md`: the brief, including the rules that must not be broken.
- `docs/spec.md`: the design spec (source of truth).
- `schema/ground.schema.json` and `schema/example.json`: the output contract.
- `docs/columns.md`: what each field means.
- `docs/squadvoy-tables.md`: the Squadvoy tables the JSON lands in.
