# stadium-crawl

A local research tool that finds away-day facts for football grounds (where the away end is, which turnstiles, meeting points, holdback times, bag and ID rules, alcohol, and which pubs welcome or should be avoided by away fans), lets a person review them, and exports approved facts as JSON for [Squadvoy](https://github.com/salsaturation/Squadvoy) to load.

Not built yet. Start with:

- `AGENTS.md`: the brief for whoever builds it, including the rules.
- `docs/spec.md`: the design spec.
- `schema/ground.schema.json` and `schema/example.json`: the output contract.
- `data/targets/ground-guides.csv`: the 219 grounds to cover, with their Wikidata ids.
- `docs/columns.md`: what each field means, with examples.
- `docs/squadvoy-tables.md`: the Squadvoy tables the JSON lands in.
