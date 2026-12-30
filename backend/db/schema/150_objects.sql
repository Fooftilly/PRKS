-- Immutable objects: cleanup claims and the restore runs that hold staged
-- objects (docs/postgresql-architecture.md §11.2, §11.4, PG14). L-A-1 (#635)
-- owns this file.
--
-- A stored object is named by its key, `namespace/name`, never by a path.
-- Its bytes never change: a rewrite writes a new key and moves the
-- catalogue to it. One data root serves every Library of the instance
-- (§6.2), so a key is referenced if ANY catalogue row names it: an Asset's
-- `storage_locator` or `source_locator` (namespace `asset-objects`), or a
-- live restore run's staged key, a Person's cached portrait
-- (`portraits`), or a saved remote image (`remote-images`, below).

-- One restore of a Library (§11.4). Only what the reference check needs:
-- whether the run is still live. Backup and restore (L-B-1) add the lease,
-- phase and error to this table with their own commands.
CREATE TABLE prks.restore_runs (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  library_id  text NOT NULL REFERENCES prks.libraries ON DELETE CASCADE,
  state       text NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'committed', 'failed')),
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT restore_runs_finished_check CHECK ((state = 'running') = (finished_at IS NULL))
);
CREATE INDEX restore_runs_library ON prks.restore_runs (library_id);

-- The objects a restore run staged (R1). Each row protects its key from
-- cleanup while the run is `running`; a failed run protects nothing, and a
-- committed run's rows are deleted once the catalogue names the keys.
CREATE TABLE prks.restore_run_objects (
  run_id    uuid NOT NULL REFERENCES prks.restore_runs ON DELETE CASCADE,
  namespace text NOT NULL CHECK (namespace IN ('asset-objects', 'portraits', 'remote-images')),
  name      text NOT NULL,
  CONSTRAINT restore_run_objects_name_check CHECK (
    name ~ '^[^/\\]+$' AND name !~ '^\s|\s$' AND name NOT IN ('.', '..') AND octet_length(name) <= 255
    AND left(name, 6) <> '.prks-' AND left(name, 12) <> '.linearized_'),
  PRIMARY KEY (run_id, namespace, name)
);
CREATE INDEX restore_run_objects_key ON prks.restore_run_objects (namespace, name);

-- A key that may be owed a deletion (backend/AGENTS.md, "Managed PDF
-- cleanup", with the §11.2 changes). Recorded in the transaction that stops
-- referencing the key (a Work delete, a rewrite), or by the orphan sweep for
-- a key nothing ever adopted. Settling re-checks the references under the
-- per-object lock and deletes the bytes only when none exist; a `hold`
-- claim (restore's replaced objects) is never settled automatically.
-- `library_id` is the Library whose catalogue released the key, NULL for a
-- sweep's orphan: settle takes that Library's objects lock, so a backup
-- copying the key finishes first (§11.3).
CREATE TABLE prks.object_cleanup_claims (
  namespace       text NOT NULL CHECK (namespace IN ('asset-objects', 'portraits', 'remote-images')),
  name            text NOT NULL,
  library_id      text REFERENCES prks.libraries ON DELETE SET NULL,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz,
  hold            boolean NOT NULL DEFAULT false,
  CONSTRAINT object_cleanup_claims_name_check CHECK (
    name ~ '^[^/\\]+$' AND name !~ '^\s|\s$' AND name NOT IN ('.', '..') AND octet_length(name) <= 255
    AND left(name, 6) <> '.prks-' AND left(name, 12) <> '.linearized_'),
  PRIMARY KEY (namespace, name)
);
-- The retry pass: never-attempted claims first, then the least recently attempted.
CREATE INDEX object_cleanup_claims_due ON prks.object_cleanup_claims
  (last_attempt_at NULLS FIRST, recorded_at) WHERE NOT hold;
CREATE INDEX object_cleanup_claims_library ON prks.object_cleanup_claims (library_id)
  WHERE library_id IS NOT NULL;

-- The reference check reads both Asset locators by key, across Libraries
-- (`assets_storage_locator` is the Works schema's).
CREATE INDEX assets_source_locator ON prks.assets (source_locator)
  WHERE source_locator IS NOT NULL;

-- A Person's portrait (namespace `portraits`): the image its `image_url`
-- names, fetched and transcoded (backend/media/person_image.py), or one the
-- user uploaded, transcoded the same way, as an immutable object
-- (backend/domain/objects/portraits.py). The four columns are set together
-- or not at all. `portrait_source_url` is the `image_url` the bytes were
-- made from, '' for an upload: a Person has one or the other, and changing
-- the URL clears them in the same transaction. `image_url` stays the
-- Person's profile field; the locator is never exposed as one.
ALTER TABLE prks.persons
  ADD COLUMN portrait_locator    text,
  ADD COLUMN portrait_sha256     text,
  ADD COLUMN portrait_byte_size  bigint,
  ADD COLUMN portrait_source_url text,
  ADD CONSTRAINT persons_portrait_check CHECK (
    (portrait_locator IS NULL AND portrait_sha256 IS NULL AND portrait_byte_size IS NULL
     AND portrait_source_url IS NULL)
    OR (portrait_locator IS NOT NULL AND portrait_sha256 IS NOT NULL AND portrait_byte_size IS NOT NULL
        AND portrait_source_url IS NOT NULL
        AND portrait_sha256 ~ '^[0-9a-f]{64}$' AND portrait_byte_size > 0
        AND portrait_source_url = image_url)),
  ADD CONSTRAINT persons_portrait_locator_check CHECK (
    portrait_locator ~ '^[^/\\]+$' AND portrait_locator !~ '^\s|\s$' AND portrait_locator NOT IN ('.', '..')
    AND octet_length(portrait_locator) <= 255
    AND left(portrait_locator, 6) <> '.prks-' AND left(portrait_locator, 12) <> '.linearized_');
-- The reference check reads portraits by key, across Libraries.
CREATE INDEX persons_portrait_locator ON prks.persons (portrait_locator)
  WHERE portrait_locator IS NOT NULL;

-- A saved copy of a remote image the Library shows (namespace
-- `remote-images`): a video File's thumbnail or a figure in a note, fetched
-- and transcoded like a portrait (backend/person_image.py) and served from
-- PRKS itself, so the page loads no image from another site (CSP `img-src
-- 'self'`, #1351). One row per Library and source URL; the bytes are an
-- immutable object (backend/domain/objects/remote_images.py). The row is kept
-- when the Work or note stops naming the URL, so a copy outlives the site
-- that served it. A picture pasted into a note is a row too, under a URL that
-- PRKS makes and never fetches; `unnamed_since` is when a prune first found
-- that no content names it.
CREATE TABLE prks.remote_images (
  library_id text NOT NULL REFERENCES prks.libraries,
  source_url text NOT NULL CHECK (source_url ~* '^https?://' AND octet_length(source_url) <= 2048),
  locator    text NOT NULL,
  sha256     text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size  bigint NOT NULL CHECK (byte_size > 0),
  saved_at   timestamptz NOT NULL DEFAULT now(),
  unnamed_since timestamptz,
  PRIMARY KEY (library_id, source_url),
  CONSTRAINT remote_images_locator_check CHECK (
    locator ~ '^[^/\\]+$' AND locator !~ '^\s|\s$' AND locator NOT IN ('.', '..')
    AND octet_length(locator) <= 255
    AND left(locator, 6) <> '.prks-' AND left(locator, 12) <> '.linearized_')
);
-- The reference check reads saved images by key, across Libraries.
CREATE INDEX remote_images_locator ON prks.remote_images (locator);
