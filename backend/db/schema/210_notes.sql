-- Notes (#2346): free texts that belong to no file. `backend/domain/notes/`
-- owns this file. A note names other records in its text, with the markup of
-- Research Notes, and belongs to a Research Project through a Project link.
--
-- `title` is one line, stored canonical (trimmed, single U+0020 spaces); ""
-- is a note without a title. `body` has the limits of a Research Note, which
-- backend/domain/works/note_rules.py checks.

CREATE TABLE prks.notes (
  library_id text NOT NULL REFERENCES prks.libraries,
  id         text PRIMARY KEY CHECK (id ~ '^N-[0-9A-F]{32}$'),
  title      text NOT NULL CHECK (char_length(title) <= 240 AND title = btrim(title)
                                  AND title !~ '[\x01-\x1f\x7f\x85\xA0\x1680\x2000-\x200A\x2028\x2029\x202F\x205F\x3000]|  '),
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notes_library_id_id_key UNIQUE (library_id, id)
);
CREATE INDEX notes_library_updated ON prks.notes (library_id, updated_at DESC);

-- A note as the record a Research Project link names: the notes of a Project.
ALTER TABLE prks.research_project_links
  ADD COLUMN note_id text,
  DROP CONSTRAINT research_project_links_target_check,
  ADD CONSTRAINT research_project_links_target_check
    CHECK (num_nonnulls(work_id, person_id, concept_id, position_id, argument_id, linked_question_id,
                        passage_id, note_id) = 1),
  DROP CONSTRAINT research_project_links_target_key,
  ADD CONSTRAINT research_project_links_target_key UNIQUE NULLS NOT DISTINCT
    (project_id, question_id, role, work_id, person_id, concept_id, position_id, argument_id,
     linked_question_id, passage_id, note_id, locator),
  ADD CONSTRAINT research_project_links_note_fkey FOREIGN KEY (library_id, note_id)
    REFERENCES prks.notes (library_id, id) ON DELETE CASCADE;
CREATE INDEX research_project_links_note ON prks.research_project_links (library_id, note_id)
  WHERE note_id IS NOT NULL;

-- The search text of each note and the records its text names, written by the
-- command that changes the note, in its transaction, and by rebuild-derived.
-- Rebuildable and excluded from backup.
--   title_norm  search_spellings(title)
--   text_norm   search_norm(search_words(title, body))
--   links       one element for each reference, in text order: `work:<id>`,
--               `person:<id>`, `note:<id>`, `argument:<id>`,
--               `concept:<name>` and `name:<md5 of the lower-case name>`,
--               which keeps a long name inside the limit of an index entry
CREATE TABLE derived.free_notes (
  library_id text   NOT NULL,
  note_id    text   PRIMARY KEY,
  title_norm text   NOT NULL,
  text_norm  text   NOT NULL,
  links      text[] NOT NULL
);
CREATE INDEX free_notes_library ON derived.free_notes (library_id, note_id);
CREATE INDEX free_notes_links ON derived.free_notes USING gin (links);
CREATE INDEX free_notes_text_trgm ON derived.free_notes USING gin (text_norm ext.gin_trgm_ops);
