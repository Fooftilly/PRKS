-- Reading places (#730): the page of a PDF, or the second of a recording, or the letter of an e-book, where each member stopped.
-- `backend/domain/works/reading_places.py` owns this file.
--
-- One row per member and Asset: page N means nothing in another file
-- (`docs/work-identity-model.md` D7). `page` counts from 1, as the reader
-- shows it. `read_at` orders the devices of one member: the newest place wins.
CREATE TABLE prks.reading_places (
  library_id text        NOT NULL,
  asset_id   text        NOT NULL,
  user_id    text        NOT NULL REFERENCES prks.users,
  page       bigint      NOT NULL CHECK (page > 0),
  read_at    timestamptz NOT NULL,
  PRIMARY KEY (asset_id, user_id),
  CONSTRAINT reading_places_asset_fkey FOREIGN KEY (library_id, asset_id)
    REFERENCES prks.assets (library_id, id) ON DELETE CASCADE
);
CREATE INDEX reading_places_library ON prks.reading_places (library_id, asset_id);
