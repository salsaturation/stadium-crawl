# stadium-crawl

A local research tool that finds away-day facts for football grounds (where the away end is, which turnstiles, meeting points, holdback times, bag and ID rules, alcohol, and which pubs welcome or should be avoided by away fans), lets a person review them, and exports approved facts as JSON for [Squadvoy](https://github.com/salsaturation/Squadvoy) to load.

## Run it

```sh
npm install
npm run dev        # UI at http://localhost:5173
```

What works today (build step 1 of `docs/spec.md`):

- 219 target grounds loaded from `data/targets/ground-guides.csv` into SQLite.
- Coverage grid: one cell per guide field plus pubs, with missing / candidate / conflict / approved / stale states, league and field summary bars, league/team/status filters, and row/column selection that queues a research run.
- Ground review screen: candidates per field with quotes and sources, approve / edit-then-approve / reject, pubs, manual fact entry, keyboard shortcuts (`a` approve, `r` reject, `n`/`p` next/prev ground).
- Runs screen: import/export/research jobs with counts and cost.
- `npm run export` (or the Export button) writes `data/grounds/<wikidata_venue>.json` for approved facts only. `npm run validate` checks every file against `schema/ground.schema.json` and runs as part of `npm run build`.
- `npm run import` (or the Import button) re-reads the two CSV sheets and adds hand-filled cells as manual candidates.
- `npm test` covers the quote check, reconcile rules, staleness and export.

Not built yet: discover/fetch/extract with Claude, OSM pub matching, Reddit. See `docs/spec.md` section 9 for the build order.

Docs:

- `AGENTS.md`: the brief, including the rules that must not be broken.
- `docs/spec.md`: the design spec (source of truth).
- `schema/ground.schema.json` and `schema/example.json`: the output contract.
- `docs/columns.md`: what each field means.
- `docs/squadvoy-tables.md`: the Squadvoy tables the JSON lands in.
