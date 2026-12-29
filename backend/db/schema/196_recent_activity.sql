-- What each member did last (#2389): the start of Search or jump.
-- `backend/domain/activity/recent.py` owns this file.
--
-- The rows belong to the member. No backup holds them, and they name their
-- record without a foreign key: a restore replaces the records and leaves
-- these rows alone. A row whose record is gone is never read.
CREATE TABLE prks.recent_records (
  library_id text        NOT NULL,
  user_id    text        NOT NULL,
  type       text        NOT NULL CHECK (type IN ('work', 'project')),
  record_id  text        NOT NULL,
  opened_at  timestamptz NOT NULL,
  PRIMARY KEY (library_id, user_id, type, record_id),
  CONSTRAINT recent_records_member_fkey FOREIGN KEY (library_id, user_id)
    REFERENCES prks.library_memberships ON DELETE CASCADE
);

CREATE TABLE prks.recent_searches (
  library_id  text        NOT NULL,
  user_id     text        NOT NULL,
  mode        text        NOT NULL CHECK (mode IN ('all', 'advanced', 'tag')),
  q           text        NOT NULL,
  tag         text        NOT NULL,
  author      text        NOT NULL,
  publisher   text        NOT NULL,
  results     integer     NOT NULL CHECK (results >= 0),
  searched_at timestamptz NOT NULL,
  -- The fields can be longer than a B-tree entry holds. None holds a line break.
  search_md5  text        GENERATED ALWAYS AS
    (md5(mode || E'\n' || q || E'\n' || tag || E'\n' || author || E'\n' || publisher)) STORED NOT NULL,
  PRIMARY KEY (library_id, user_id, search_md5),
  CONSTRAINT recent_searches_member_fkey FOREIGN KEY (library_id, user_id)
    REFERENCES prks.library_memberships ON DELETE CASCADE
);
