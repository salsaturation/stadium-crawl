# AGENTS.md: stadium-crawl

You are building a local research tool for Squadvoy, an app for groups of football fans who travel to away games together. The tool finds facts an away fan needs about each ground, a person approves them, and the tool exports approved facts as JSON. Squadvoy (a separate repo) imports that JSON. Nothing here is deployed.

## Read first

1. `docs/spec.md`: what to build, the pipeline, the UI, the build order. It is the source of truth; ask the owner before departing from it.
2. `schema/ground.schema.json`: the output contract. Every file in `data/grounds/` must validate against it. `schema/example.json` is a valid example.
3. `data/targets/ground-guides.csv`: the 219 grounds to cover, with coordinates. `wikidata_venue` is the key; never change it. `competitions` lets the UI filter by league. `data/targets/ground-pubs.csv` is empty: headers only.
4. `docs/columns.md`: what each field means, with examples of good values.
5. `docs/squadvoy-tables.md`: where the JSON ends up in Squadvoy, for reference.

## Start here

Follow the build order in `docs/spec.md` section 9. Step 1 (targets, coverage grid, manual entry, JSON export) comes first and must work with no Claude calls and no web access. Tune extraction on the Premier League (20 grounds) before running anything larger.

## Stack

TypeScript on Node 22, SQLite (`better-sqlite3`) for the tool's own working data, Vite + React for the UI, the official Anthropic TypeScript SDK (`@anthropic-ai/sdk`) for extraction. Pin dependency versions and commit the lockfile.

## Rules that must not be broken

- **Sources.** No Facebook, and no harvesting of other guide sites' compiled data (Stadianity, Away End, Football Ground Guide and the like). Reddit only through its official Data API, and only once the owner confirms its terms allow this use. OpenStreetMap through the Overpass API, credited as ODbL wherever its data shows.
- **Polite fetching.** Respect `robots.txt`, send a plain identifying user agent, wait between requests to the same host, cache every page, and never re-fetch an unchanged page within a run.
- **Facts, not copies.** Store the page text only in the local cache. Exported quotes stay short (under 240 characters) and prove a single fact.
- **No made-up facts.** Every extracted fact carries the quote it came from, and code (not the model) checks the quote is really in the fetched text before the fact becomes a candidate.
- **A person approves everything.** Only approved facts are exported. Never auto-approve.
- **"avoid" pubs** need a note saying why and two independent sources, or the reviewer's own knowledge recorded as a manual source. A wrong label on a real business is the worst mistake this tool can make.
- **Banter rules for shoutouts.** Cheeky, never cruel. Joke about results, trophies, relegations, the ground, the weather, nicknames and the rivalry itself. Never joke about stadium disasters or anyone's death (Hillsborough, Heysel, Munich, Ibrox, Bradford and the like), religion, sectarianism (this matters most for the Old Firm), race, nationality, sexuality, violence, hooliganism, or players' private lives. Don't punch down at small clubs' money troubles or fans themselves. When unsure, make it gentler. Every shoutout needs a person's approval like everything else.
- **Secrets.** The Anthropic credential comes from `ant auth login` or `ANTHROPIC_API_KEY` in a local `.env`, which is git-ignored. Search API keys go there too. Never commit them or print them.
- **Cost.** Show the running Claude cost of each run in the UI, and ask the owner before any run expected to cost more than 10 US dollars.

## Writing

UK English. No em dashes or en dashes. Plain, short sentences in anything a fan will read.

## Done means

- `npm run dev` opens the UI locally.
- Exported files in `data/grounds/` validate against the schema (add a check that fails the build if they don't).
- Tests cover the quote check, the reconcile rules, staleness, and the export.
