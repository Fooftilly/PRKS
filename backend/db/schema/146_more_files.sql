-- The names of the further files of a Work (#2376): an Asset with the role `attachment`.
-- `backend/domain/works/more_files.py` owns this file.
--
-- An Asset that becomes the main file keeps its row, so it has its name again
-- when another file takes its place.
CREATE TABLE prks.more_files (
  library_id text        NOT NULL,
  asset_id   text        PRIMARY KEY,
  name       text        NOT NULL CHECK (name <> '' AND octet_length(name) <= 1024),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT more_files_asset_fkey FOREIGN KEY (library_id, asset_id)
    REFERENCES prks.assets (library_id, id) ON DELETE CASCADE
);
CREATE INDEX more_files_library ON prks.more_files (library_id, asset_id);
