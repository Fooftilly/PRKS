-- A Passage as the record a Research Project link names (#50, #315;
-- docs/passages.md, docs/research-projects.md). The link carries the
-- researcher's reading (`role`, `note`); the Passage carries the quote. The
-- Passage is the place in the Work, so such a link has no `locator`.
-- Deleting a Passage deletes the links that name it.

ALTER TABLE prks.research_project_links
  ADD COLUMN passage_id text,
  DROP CONSTRAINT research_project_links_target_check,
  ADD CONSTRAINT research_project_links_target_check
    CHECK (num_nonnulls(work_id, person_id, concept_id, position_id, argument_id, linked_question_id,
                        passage_id) = 1),
  DROP CONSTRAINT research_project_links_target_key,
  ADD CONSTRAINT research_project_links_target_key UNIQUE NULLS NOT DISTINCT
    (project_id, question_id, role, work_id, person_id, concept_id, position_id, argument_id,
     linked_question_id, passage_id, locator),
  ADD CONSTRAINT research_project_links_passage_fkey FOREIGN KEY (library_id, passage_id)
    REFERENCES prks.passages (library_id, id) ON DELETE CASCADE;
CREATE INDEX research_project_links_passage ON prks.research_project_links (library_id, passage_id)
  WHERE passage_id IS NOT NULL;
