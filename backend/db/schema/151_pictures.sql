-- The pages of a source that is made of pictures (#2371): each page is an Asset
-- of its own, and its stored file never changes.
-- `backend/domain/works/pictures.py` owns `picture_pages`.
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

-- A marked part of one picture. `points` has x and y in turn, as parts of the
-- upright picture before the turn of its page (0 to 1), so a turn or another
-- order moves nothing. A `rect` has its upper left and lower right corner, a
-- `free` shape its outline, a `point` its one point. `number` is the one that
-- the page shows. A region with a `name` is a place on a map (#2372). Regions
-- with an equal `place_id` are the same place on several maps.
-- `backend/domain/works/picture_regions.py` owns this table and the next one.
CREATE TABLE prks.picture_regions (
  library_id text        NOT NULL,
  id         text        PRIMARY KEY CHECK (id ~ '^RG-[0-9A-F]{32}$'),
  asset_id   text        NOT NULL,
  number     integer     NOT NULL CHECK (number > 0),
  shape      text        NOT NULL CHECK (shape IN ('rect', 'free', 'point')),
  points     jsonb       NOT NULL CHECK (
    CASE WHEN jsonb_typeof(points) <> 'array' THEN false
         WHEN shape = 'rect' THEN jsonb_array_length(points) = 4
         WHEN shape = 'point' THEN jsonb_array_length(points) = 2
         ELSE jsonb_array_length(points) BETWEEN 6 AND 1000 AND jsonb_array_length(points) % 2 = 0 END),
  color      text        NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
  name       text        NOT NULL DEFAULT '' CHECK (char_length(name) <= 200 AND name = btrim(name) AND name !~ '[\x01-\x1f\x7f]'),
  place_id   text        CHECK (place_id ~ '^PL-[0-9A-F]{32}$'),
  comment    text        NOT NULL DEFAULT '' CHECK (char_length(comment) <= 5000 AND comment !~ '[\x01-\x09\x0b-\x1f\x7f]'),
  revision   bigint      NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT picture_regions_library_id_id_key UNIQUE (library_id, id),
  CONSTRAINT picture_regions_number_key UNIQUE (asset_id, number),
  CONSTRAINT picture_regions_place_check CHECK ((name = '') = (place_id IS NULL)),
  CONSTRAINT picture_regions_point_check CHECK (shape <> 'point' OR name <> ''),
  CONSTRAINT picture_regions_asset_fkey FOREIGN KEY (library_id, asset_id)
    REFERENCES prks.assets (library_id, id) ON DELETE CASCADE
);
CREATE INDEX picture_regions_asset ON prks.picture_regions (library_id, asset_id);
CREATE INDEX picture_regions_place ON prks.picture_regions (library_id, place_id) WHERE place_id IS NOT NULL;

-- What a user typed from one picture. An emptied text stays as a row, so that
-- its revision never starts again. `derived.asset_text` holds the text of all
-- pages of a source for search, with the first page.
CREATE TABLE prks.picture_texts (
  library_id text        NOT NULL,
  asset_id   text        PRIMARY KEY,
  text       text        NOT NULL CHECK (char_length(text) <= 100000 AND text !~ '[\x01-\x08\x0b-\x1f\x7f]'),
  revision   bigint      NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT picture_texts_asset_fkey FOREIGN KEY (library_id, asset_id)
    REFERENCES prks.assets (library_id, id) ON DELETE CASCADE
);
CREATE INDEX picture_texts_library ON prks.picture_texts (library_id, asset_id);
