-- What the sites outside permit to this PRKS as a whole (docs/sources.md):
-- the time between two requests, the requests at once, and a wait a site
-- asked for. Instance state, not content: every process of the server counts
-- here (backend/domain/sources/ledger.py), and a backup leaves it out.
CREATE TABLE prks.outbound_limits (
  name    text PRIMARY KEY CHECK (name ~ '^[a-z0-9-]{1,64}$'),
  next_at timestamptz NOT NULL  -- no request starts before this
);

-- One row for each request that runs now. A process that dies leaves its row
-- until `held_until`.
CREATE TABLE prks.outbound_places (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  name       text NOT NULL REFERENCES prks.outbound_limits,
  held_until timestamptz NOT NULL
);
CREATE INDEX outbound_places_name ON prks.outbound_places (name);
