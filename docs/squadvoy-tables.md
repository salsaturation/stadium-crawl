# Squadvoy's tables for ground guides

Where the exported JSON ends up. Squadvoy owns these tables and its importer; this repo only produces the JSON. Kept here for reference so the field names and value sets line up.

Each `guide` key in the JSON is a `ground_guides` column. `source_urls` and `checked_on` are filled by the importer from the facts' sources and dates. `ground_pubs` rows are upserted by `wikidata_venue` + `name`.

## From the migration's comment

A ground has an away-day guide: what a visiting fan needs to know about a
stadium, and the pubs near it, sorted by who drinks there.

Both tables are keyed by the ground's Wikidata Q-id (`wikidata_venue`, as
`team_venues` stores it), not by a team, so a shared ground (San Siro) holds
one guide. The rows come from this repo's approved JSON, which an import upserts;
nothing is copied from other guide sites.

`ground_guides` holds one row per ground. Free-text fields are short, plain
statements a fan reads on matchday: `home_end`, `away_section` (blocks or
stand), `away_entrance` (turnstiles, gates), `away_meeting_point` with an
optional `away_meeting_lat` / `away_meeting_lng`, `away_transport` (escorts,
shuttles), `ticket_format`, `bag_policy`, `id_policy`, `notes`.
`holdback_minutes` is how long away fans are usually kept in after full time.
`cashless`, `alcohol_sold` and `alcohol_in_view` are yes / no (`alcohol_sold`
also low_alcohol); null is not known. `source_urls` is one URL per line and
`checked_on` the date (YYYY-MM-DD) someone last confirmed the row.

`ground_pubs` holds the pubs near a ground. `stance` is home, away, neutral
or avoid (an away fan should not go in). `name` is unique per ground so a
re-import updates rather than duplicates.

## SQLite DDL

```sql
CREATE TABLE ground_guides (
  wikidata_venue TEXT NOT NULL PRIMARY KEY,
  venue_name TEXT NOT NULL,
  home_end TEXT,
  away_section TEXT,
  away_entrance TEXT,
  away_meeting_point TEXT,
  away_meeting_lat REAL,
  away_meeting_lng REAL,
  away_transport TEXT,
  holdback_minutes INTEGER,
  ticket_format TEXT,
  bag_policy TEXT,
  id_policy TEXT,
  cashless TEXT,
  alcohol_sold TEXT,
  alcohol_in_view TEXT,
  notes TEXT,
  source_urls TEXT,
  checked_on TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE ground_pubs (
  id INTEGER PRIMARY KEY,
  wikidata_venue TEXT NOT NULL,
  name TEXT NOT NULL,
  stance TEXT NOT NULL,
  address TEXT,
  lat REAL,
  lng REAL,
  walk_minutes INTEGER,
  note TEXT,
  source_url TEXT,
  checked_on TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX idx_ground_pubs_venue_name ON ground_pubs(wikidata_venue, name);
```

## Planned: ground_attractions

Not created in Squadvoy yet; it will be added with the importer. One row per attraction near a ground, upserted by `wikidata_venue` + `name`: `kind`, `lat`, `lng`, `distance_m`, `walk_minutes`, `blurb`, optional `wikidata` and `osm_id`, and for rivalry entries `home_team`, `rival_team`, `derby`, `intensity` and the shoutouts (one for everyone, optional ones per club) as JSON. Sources and `checked_on` as for the other tables. The JSON shape in `schema/ground.schema.json` is the contract.
