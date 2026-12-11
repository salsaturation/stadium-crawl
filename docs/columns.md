# Sheet columns

What an away fan needs to know about a stadium, and the pubs near it. These two sheets in `data/targets/` are the starting list and a manual fallback. The tool's real output is JSON per ground (see `docs/spec.md` and `schema/ground.schema.json`), which Squadvoy loads into its `ground_guides` and `ground_pubs` tables (see `docs/squadvoy-tables.md`).

Open either file in Google Sheets, Excel or Numbers, fill in what you know, and save it back as CSV (UTF-8). Leave a cell empty when you don't know: empty means "not known", never "no".

Write everything yourself from sources you have checked (club and police matchday guides, supporters' club posts, your own visits). Don't copy text or pub lists from other guide sites.

## ground-guides.csv

One row per ground, already filled in with the 219 grounds the app knows (the fixtures, plus the League One, League Two and Scottish Premiership clubs Squadvoy lists by hand). `wikidata_venue` is the key that ties a row to the club's fixtures: don't change it. A ground two clubs share (San Siro) has one row.

| Column | What to write | Example |
| --- | --- | --- |
| `wikidata_venue` | Pre-filled. The ground's Wikidata id. | Q123456 |
| `venue_name`, `city`, `teams`, `competitions` | Pre-filled, to help you find the row. Ignored by the import except `venue_name`. | |
| `lat`, `lng` | Pre-filled. The ground's coordinates from Wikidata, used to measure distances to pubs and attractions. | 53.43083, -2.96083 |
| `home_end` | Where the loudest home fans stand. | North stand, lower tier |
| `away_section` | Away blocks or stand. | South-east corner, blocks 20 to 22 |
| `away_entrance` | Away turnstiles or gates, and step-free access. | Turnstiles K, L and M (step-free at K and L) |
| `away_meeting_point` | Where police or the club gather away fans, if they do. | Central station, platform side exit |
| `away_meeting_lat`, `away_meeting_lng` | The meeting point's coordinates, decimal degrees. | 52.5200, 13.4050 |
| `away_transport` | Escorts, shuttles, separate trains. | Police escort from the station, 25 min walk |
| `holdback_minutes` | How long away fans are usually kept in after full time. A number. | 30 |
| `ticket_format` | Digital, paper or both, and whether ID must match. | Digital only, name on ticket |
| `bag_policy` | Size limit, left luggage. | Nothing bigger than A4; no left luggage |
| `id_policy` | Whether photo ID is checked at the gate. | Passport checked at the away turnstiles |
| `cashless` | `yes` or `no`. | yes |
| `alcohol_sold` | `yes`, `no` or `low_alcohol`. | low_alcohol |
| `alcohol_in_view` | Can you drink in sight of the pitch: `yes` or `no`. | no |
| `notes` | Anything else short and useful. | Away end has no roof |
| `source_urls` | Where each fact came from, one URL per line in the cell. | |
| `checked_on` | The date you last confirmed the row, `YYYY-MM-DD`. | 2026-12-10 |

## ground-pubs.csv

One row per pub. Copy `wikidata_venue` and `venue_name` from the guide sheet so the pub lands at the right ground. The same pub name at the same ground updates the row rather than adding another.

| Column | What to write | Example |
| --- | --- | --- |
| `wikidata_venue` | The ground's id, from ground-guides.csv. | Q123456 |
| `venue_name` | To help you read the sheet. Ignored by the import. | |
| `name` | The pub's name as it is signed. | The Railway Tavern |
| `stance` | `away` (welcomes away fans), `home` (home fans' pub, go elsewhere), `neutral` (mixed, keep colours covered) or `avoid` (an away fan should not go in). | away |
| `address` | Street address. | 12 Station Road |
| `lat`, `lng` | Coordinates, decimal degrees. | 51.5550, -0.1084 |
| `walk_minutes` | Walk to the away entrance. A number. | 10 |
| `note` | Short and practical. | Away fans only from two hours before kick-off |
| `source_url` | Where you found it, if not your own visit. | |
| `checked_on` | `YYYY-MM-DD`. | 2026-12-10 |

The example values above show the format; they aren't checked facts.

Nearby attractions and rival shoutouts have no sheet: they are entered and reviewed in the tool and exported in the JSON (see `docs/spec.md`, "Nearby attractions and rival shoutouts").
