-- A Passage as evidence: of a Research Project link and of an Argument.
--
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

-- A Passage as what a citation of an Argument quotes (#2244). The citation
-- keeps its Work, its Version and its pages. The Passage key is NO ACTION
-- (130_research.sql): the Passage delete clears it and advances
-- `argument-sources`, so the citation stays.
ALTER TABLE prks.argument_sources
  ADD COLUMN passage_id text,
  DROP CONSTRAINT argument_sources_citation_key,
  ADD CONSTRAINT argument_sources_citation_key UNIQUE NULLS NOT DISTINCT
    (argument_id, work_id, manifestation_id, pages, passage_id),
  ADD CONSTRAINT argument_sources_passage_fkey FOREIGN KEY (library_id, passage_id)
    REFERENCES prks.passages (library_id, id);
CREATE UNIQUE INDEX argument_sources_passage ON prks.argument_sources (library_id, passage_id, argument_id)
  WHERE passage_id IS NOT NULL;
