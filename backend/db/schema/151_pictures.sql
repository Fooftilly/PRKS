-- The pages of a source that is made of pictures (#2371): each page is an Asset
-- of its own, and its stored file never changes.
-- `backend/domain/works/pictures.py` owns this file.
--
-- The pages of a Work are those of its primary Manifestation in the order of
-- `position`, and the primary Asset is the first of them. Two positions are
-- equal only until the order is next written, so ties fall back to the id.
CREATE TABLE prks.picture_pages (
  library_id text        NOT NULL,
  asset_id   text        PRIMARY KEY,
  position   integer     NOT NULL CHECK (position >= 0),
  -- How far the page is turned to the right, after what the file itself says.
  turn       smallint    NOT NULL DEFAULT 0 CHECK (turn IN (0, 90, 180, 270)),
  -- The name that the file had where it came from.
  name       text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 1024),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT picture_pages_asset_fkey FOREIGN KEY (library_id, asset_id)
    REFERENCES prks.assets (library_id, id) ON DELETE CASCADE
);
CREATE INDEX picture_pages_library ON prks.picture_pages (library_id, asset_id);
