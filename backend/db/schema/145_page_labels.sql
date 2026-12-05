-- PDF page labels (#446). A page label is the identifier printed on a page
-- (`xii`, `1`, `A-3`, `Plate 4`); the page index is its position in the
-- file. Labels belong to one file's Asset, never to the Work: two editions
-- paginate differently. Navigation, annotations and viewer state stay keyed
-- by the page index; a label is display and citation text and may repeat.
--
-- One row per Asset whose labels PRKS has read or the user has set, or whose
-- working bytes another writer replaced. A range is
-- `{page_index, style, prefix, first_number}`, the rule of a PDF
-- `/PageLabels` number tree (ISO 32000-2 §12.4.2): it labels its page and
-- every later one up to the next range
-- (`backend/domain/page_labels/rules.py`).
--
-- `native_ranges` are the labels of the pristine upload, read from the bytes
-- whose `ingest_sha256` is `native_sha256`. `native_sha256` and `page_count`
-- are NULL until that read (a row added for replaced working bytes).
-- `custom_ranges` is the user's mapping; NULL means the Asset shows its native labels, `[]` that it shows
-- none. `revision` counts changes to what the Asset shows or writes.
-- `materialized_revision` is the revision whose labels the working bytes of
-- hash `materialized_sha256` embed: the bytes are current only while both
-- match (any other writer of the working bytes changes the hash).
CREATE TABLE prks.asset_page_labels (
  library_id            text NOT NULL,
  asset_id              text PRIMARY KEY,
  native_sha256         text CHECK (native_sha256 ~ '^[0-9a-f]{64}$'),
  page_count            integer CHECK (page_count > 0),
  native_ranges         jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(native_ranges) = 'array'),
  custom_ranges         jsonb CHECK (jsonb_typeof(custom_ranges) = 'array'),
  revision              bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  materialized_revision bigint NOT NULL DEFAULT 0 CHECK (materialized_revision >= 0),
  materialized_sha256   text CHECK (materialized_sha256 ~ '^[0-9a-f]{64}$'),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT asset_page_labels_materialized_check CHECK (materialized_revision <= revision),
  CONSTRAINT asset_page_labels_native_check CHECK ((native_sha256 IS NULL) = (page_count IS NULL)),
  CONSTRAINT asset_page_labels_asset_fkey FOREIGN KEY (library_id, asset_id)
    REFERENCES prks.assets (library_id, id) ON DELETE CASCADE
);
CREATE INDEX asset_page_labels_library ON prks.asset_page_labels (library_id, asset_id);
