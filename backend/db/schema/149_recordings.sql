-- What PRKS knows of a sound file or video besides its bytes (#2370).
-- `backend/domain/works/recordings.py` owns this file.
--
-- The browser that adds a recording measures it, so `duration_ms` is missing for
-- a file that no browser could decode. `bars` has the loudness of equal parts of
-- the recording, one byte each. `changed_at` moves with every change of the row
-- and of the file's marks: a browser tells an older answer by it.
CREATE TABLE prks.recordings (
  library_id  text    NOT NULL,
  asset_id    text    PRIMARY KEY,
  duration_ms integer CHECK (duration_ms > 0),
  bars        bytea   CHECK (octet_length(bars) BETWEEN 1 AND 2000),
  changed_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT recordings_asset_fkey FOREIGN KEY (library_id, asset_id)
    REFERENCES prks.assets (library_id, id) ON DELETE CASCADE
);
CREATE INDEX recordings_library ON prks.recordings (library_id, asset_id);

-- A named moment of one file. It means nothing in another file, so it follows
-- the Asset. The client names the id, so an answer that was lost is asked for again.
-- `request_outcomes` keeps the id of a deleted mark, so that a late request never
-- makes it again.
CREATE TABLE prks.time_marks (
  library_id text        NOT NULL,
  id         text        PRIMARY KEY CHECK (id ~ '^MK-[0-9A-F]{32}$'),
  asset_id   text        NOT NULL,
  at_ms      integer     NOT NULL CHECK (at_ms >= 0),
  name       text        NOT NULL CHECK (char_length(name) <= 200 AND name = btrim(name) AND name !~ '[\x01-\x1f\x7f]'),
  revision   bigint      NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT time_marks_asset_fkey FOREIGN KEY (library_id, asset_id)
    REFERENCES prks.assets (library_id, id) ON DELETE CASCADE
);
CREATE INDEX time_marks_asset ON prks.time_marks (library_id, asset_id, at_ms);

-- What is said in one file, as the user added it from an `.srt`, `.vtt` or text
-- file: `[{"at_ms", "end_ms", "text"}]` in the order of the times, which are null
-- where the file has none. `derived.asset_text` holds its text for search.
-- `backend/domain/works/transcripts.py` owns this table.
CREATE TABLE prks.transcripts (
  library_id text        NOT NULL,
  id         text        PRIMARY KEY CHECK (id ~ '^TR-[0-9A-F]{32}$'),
  asset_id   text        NOT NULL,
  -- The name of the added file. Its end can name the language: `talk.sr.vtt`.
  name       text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 255 AND name = btrim(name) AND name !~ '[\x01-\x1f\x7f]'),
  cues       jsonb       NOT NULL CHECK (jsonb_typeof(cues) = 'array' AND jsonb_array_length(cues) BETWEEN 1 AND 20000),
  revision   bigint      NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT transcripts_asset_fkey FOREIGN KEY (library_id, asset_id)
    REFERENCES prks.assets (library_id, id) ON DELETE CASCADE
);
CREATE INDEX transcripts_asset ON prks.transcripts (library_id, asset_id, created_at);
