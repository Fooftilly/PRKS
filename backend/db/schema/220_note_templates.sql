-- Note templates (#2386): texts that a user starts notes with.
-- `backend/domain/notes/templates.py` owns this file.
--
-- A template belongs to one user of one Library: no other member reads it.
-- Two templates may have one name, also because a restore gives the owner of
-- the target Library the templates of a user that the instance does not have.

CREATE TABLE prks.note_templates (
  library_id text   NOT NULL REFERENCES prks.libraries,
  user_id    text   NOT NULL REFERENCES prks.users,
  id         text   PRIMARY KEY CHECK (id ~ '^NT-[0-9A-F]{32}$'),
  name       text   NOT NULL CHECK (name <> '' AND name = btrim(name) AND char_length(name) <= 80
                                    AND name !~ '[\x01-\x1f\x7f]'),
  body       text   NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 65536),
  -- Advanced by every update; an edit names the revision it was opened at.
  revision   bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX note_templates_user ON prks.note_templates (library_id, user_id);
