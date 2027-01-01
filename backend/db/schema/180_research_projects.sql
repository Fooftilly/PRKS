-- Research Projects (#315): an inquiry, its questions and open problems, and
-- the research records it refers to. `backend/domain/projects/` owns this
-- file; docs/research-projects.md describes the model.
--
-- A Project refers to Works, People, Concepts, Positions and Arguments; it
-- never holds a copy of one. A link follows its record: deleting the record
-- deletes the link (ON DELETE CASCADE), and a Work or Person merge moves it
-- to the record kept. Deleting a Project deletes its questions and links and
-- never a record they name.
--
-- Projects, questions and links are connection-required: no sync family
-- writes them yet, so they own no `entity_revisions` scope. A Project, a
-- question and a link carry their own `revision`, which an edit names as its
-- base. A merge that changes a link advances its revision.
--
-- Text bounds are in characters. A one-line field (`title`, `statement`,
-- `locator`) is stored canonical: trimmed, with single U+0020 spaces and no
-- control characters. A long field holds no control character other than
-- tab, line feed and carriage return; "" is its empty value.

CREATE TABLE prks.research_projects (
  library_id  text NOT NULL REFERENCES prks.libraries,
  id          text PRIMARY KEY CHECK (id ~ '^RP-[0-9A-F]{32}$'),
  title       text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 240 AND title = btrim(title)
                                   AND title !~ '[\x01-\x1f\x7f\x85\xA0\x1680\x2000-\x200A\x2028\x2029\x202F\x205F\x3000]|  '),
  purpose     text NOT NULL DEFAULT '' CHECK (char_length(purpose) <= 4000
                                              AND purpose !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 100000
                                              AND description !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  scope       text NOT NULL DEFAULT '' CHECK (char_length(scope) <= 20000
                                              AND scope !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  state       text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'completed', 'archived')),
  -- The names of backend/domain/looks.py; '' is none.
  color       text NOT NULL DEFAULT '' CHECK (color IN (
    '', 'violet', 'green', 'orange', 'slate', 'crimson', 'blue', 'olive', 'purple')),
  symbol      text NOT NULL DEFAULT '' CHECK (symbol IN (
    '', 'archive', 'atom', 'book-open', 'brain', 'calculator', 'camera', 'code', 'coins',
    'dna', 'feather', 'flask-conical', 'globe', 'graduation-cap', 'heart', 'landmark',
    'leaf', 'lightbulb', 'map', 'message-square', 'mic', 'microscope', 'music', 'pen-line',
    'scale')),
  revision    bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT research_projects_library_id_id_key UNIQUE (library_id, id)
);

-- A research question or an open problem. An open problem is the
-- researcher's claim that something is unresolved or missing: PRKS records
-- the claim and its evidence and never asserts that the gap exists.
-- A subquestion names its parent in the same Project and goes with it.
CREATE TABLE prks.research_questions (
  library_id         text NOT NULL,
  id                 text PRIMARY KEY CHECK (id ~ '^RQ-[0-9A-F]{32}$'),
  project_id         text NOT NULL,
  parent_question_id text,
  kind               text NOT NULL CHECK (kind IN ('question', 'open_problem')),
  statement          text NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 2000 AND statement = btrim(statement)
                                          AND statement !~ '[\x01-\x1f\x7f\x85\xA0\x1680\x2000-\x200A\x2028\x2029\x202F\x205F\x3000]|  '),
  notes              text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 100000
                                                     AND notes !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  state              text NOT NULL DEFAULT 'open'
                     CHECK (state IN ('open', 'partly_answered', 'resolved', 'deferred')),
  -- The researcher's account of the answer, or of why the question waits.
  resolution         text NOT NULL DEFAULT '' CHECK (char_length(resolution) <= 100000
                                                     AND resolution !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  order_index        integer NOT NULL CHECK (order_index >= 0),
  revision           bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT research_questions_library_id_id_key UNIQUE (library_id, id),
  CONSTRAINT research_questions_project_id_key UNIQUE (library_id, project_id, id),
  CONSTRAINT research_questions_parent_check CHECK (parent_question_id <> id),
  CONSTRAINT research_questions_project_fkey FOREIGN KEY (library_id, project_id)
    REFERENCES prks.research_projects (library_id, id) ON DELETE CASCADE,
  CONSTRAINT research_questions_parent_fkey FOREIGN KEY (library_id, project_id, parent_question_id)
    REFERENCES prks.research_questions (library_id, project_id, id) ON DELETE CASCADE
);
CREATE INDEX research_questions_project ON prks.research_questions (library_id, project_id, order_index);
CREATE INDEX research_questions_parent ON prks.research_questions (library_id, project_id, parent_question_id)
  WHERE parent_question_id IS NOT NULL;

-- A Project's reference to one record. `question_id` NULL is a Project-level
-- association ('related' only); otherwise the link belongs to that question:
-- 'related', 'supports' or 'contrary' evidence, or 'answer' (where the
-- answer is). `note` is the researcher's reading of the record, kept apart
-- from the record itself. `locator` (pages, a section) applies to a Work.
-- A question may also refer to another question, in any Project.
CREATE TABLE prks.research_project_links (
  library_id         text NOT NULL,
  id                 text PRIMARY KEY CHECK (id ~ '^RL-[0-9A-F]{32}$'),
  project_id         text NOT NULL,
  question_id        text,
  role               text NOT NULL CHECK (role IN ('related', 'supports', 'contrary', 'answer')),
  work_id            text,
  person_id          text,
  concept_id         text,
  position_id        text,
  argument_id        text,
  linked_question_id text,
  locator            text NOT NULL DEFAULT '' CHECK (char_length(locator) <= 100 AND locator = btrim(locator)
                                                     AND locator !~ '[\x01-\x1f\x7f\x85\xA0\x1680\x2000-\x200A\x2028\x2029\x202F\x205F\x3000]|  '),
  note               text NOT NULL DEFAULT '' CHECK (char_length(note) <= 20000
                                                     AND note !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  revision           bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT research_project_links_target_check
    CHECK (num_nonnulls(work_id, person_id, concept_id, position_id, argument_id, linked_question_id) = 1),
  CONSTRAINT research_project_links_project_role_check CHECK (question_id IS NOT NULL OR role = 'related'),
  CONSTRAINT research_project_links_locator_work_check CHECK (locator = '' OR work_id IS NOT NULL),
  CONSTRAINT research_project_links_self_check CHECK (linked_question_id <> question_id),
  CONSTRAINT research_project_links_target_key UNIQUE NULLS NOT DISTINCT
    (project_id, question_id, role, work_id, person_id, concept_id, position_id, argument_id,
     linked_question_id, locator),
  CONSTRAINT research_project_links_project_fkey FOREIGN KEY (library_id, project_id)
    REFERENCES prks.research_projects (library_id, id) ON DELETE CASCADE,
  CONSTRAINT research_project_links_question_fkey FOREIGN KEY (library_id, project_id, question_id)
    REFERENCES prks.research_questions (library_id, project_id, id) ON DELETE CASCADE,
  CONSTRAINT research_project_links_work_fkey FOREIGN KEY (library_id, work_id)
    REFERENCES prks.works (library_id, id) ON DELETE CASCADE,
  CONSTRAINT research_project_links_person_fkey FOREIGN KEY (library_id, person_id)
    REFERENCES prks.persons (library_id, id) ON DELETE CASCADE,
  CONSTRAINT research_project_links_concept_fkey FOREIGN KEY (library_id, concept_id)
    REFERENCES prks.concepts (library_id, id) ON DELETE CASCADE,
  CONSTRAINT research_project_links_position_fkey FOREIGN KEY (library_id, position_id)
    REFERENCES prks.positions (library_id, id) ON DELETE CASCADE,
  CONSTRAINT research_project_links_argument_fkey FOREIGN KEY (library_id, argument_id)
    REFERENCES prks.arguments (library_id, id) ON DELETE CASCADE,
  CONSTRAINT research_project_links_linked_question_fkey FOREIGN KEY (library_id, linked_question_id)
    REFERENCES prks.research_questions (library_id, id) ON DELETE CASCADE
);
CREATE INDEX research_project_links_project ON prks.research_project_links (library_id, project_id);
CREATE INDEX research_project_links_question ON prks.research_project_links (library_id, question_id)
  WHERE question_id IS NOT NULL;
CREATE INDEX research_project_links_work ON prks.research_project_links (library_id, work_id)
  WHERE work_id IS NOT NULL;
CREATE INDEX research_project_links_person ON prks.research_project_links (library_id, person_id)
  WHERE person_id IS NOT NULL;
CREATE INDEX research_project_links_concept ON prks.research_project_links (library_id, concept_id)
  WHERE concept_id IS NOT NULL;
CREATE INDEX research_project_links_position ON prks.research_project_links (library_id, position_id)
  WHERE position_id IS NOT NULL;
CREATE INDEX research_project_links_argument ON prks.research_project_links (library_id, argument_id)
  WHERE argument_id IS NOT NULL;
CREATE INDEX research_project_links_linked_question ON prks.research_project_links (library_id, linked_question_id)
  WHERE linked_question_id IS NOT NULL;

-- The records that a place on a map leads to (#2372). Each region of a place
-- that is on several maps has all the links, so that a map can be deleted
-- without them. `backend/domain/works/map_places.py` owns this table.
CREATE TABLE prks.place_links (
  library_id text        NOT NULL,
  id         text        PRIMARY KEY CHECK (id ~ '^PK-[0-9A-F]{32}$'),
  region_id  text        NOT NULL,
  work_id    text,
  person_id  text,
  concept_id text,
  project_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT place_links_target_check CHECK (num_nonnulls(work_id, person_id, concept_id, project_id) = 1),
  CONSTRAINT place_links_target_key UNIQUE NULLS NOT DISTINCT (region_id, work_id, person_id, concept_id, project_id),
  CONSTRAINT place_links_region_fkey FOREIGN KEY (library_id, region_id)
    REFERENCES prks.picture_regions (library_id, id) ON DELETE CASCADE,
  CONSTRAINT place_links_work_fkey FOREIGN KEY (library_id, work_id)
    REFERENCES prks.works (library_id, id) ON DELETE CASCADE,
  CONSTRAINT place_links_person_fkey FOREIGN KEY (library_id, person_id)
    REFERENCES prks.persons (library_id, id) ON DELETE CASCADE,
  CONSTRAINT place_links_concept_fkey FOREIGN KEY (library_id, concept_id)
    REFERENCES prks.concepts (library_id, id) ON DELETE CASCADE,
  CONSTRAINT place_links_project_fkey FOREIGN KEY (library_id, project_id)
    REFERENCES prks.research_projects (library_id, id) ON DELETE CASCADE
);
CREATE INDEX place_links_region ON prks.place_links (library_id, region_id);
CREATE INDEX place_links_work ON prks.place_links (library_id, work_id) WHERE work_id IS NOT NULL;
CREATE INDEX place_links_person ON prks.place_links (library_id, person_id) WHERE person_id IS NOT NULL;
CREATE INDEX place_links_concept ON prks.place_links (library_id, concept_id) WHERE concept_id IS NOT NULL;
CREATE INDEX place_links_project ON prks.place_links (library_id, project_id) WHERE project_id IS NOT NULL;
