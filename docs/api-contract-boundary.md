# Typed API boundary migration pattern (#180 / #45)

This document describes how to migrate an additional PRKS HTTP family onto
typed request/response models after the Positions vertical slice.

## Boundary rule

```text
HTTP request
    → Pydantic request model (shape / JSON types only)
    → PRKS canonical domain / application function (plain values)
    → transaction / storage (commits)
    → HTTP response body from the domain result
```

**Request** models run **before** the domain mutation. **Response** DTOs are
the OpenAPI / test contract for the wire shape. Until a transactional
application boundary can validate the response **while the write txn is still
open**, mutating Positions handlers (POST create / PATCH update) must **not**
call `dump_response` after the domain returns: a Pydantic failure there would
surface as HTTP 500 after a durable commit, leaving the client unsure whether
the write stuck. GET (and other non-mutating) paths may still use
`dump_response` — a read-time shape error does not create that ambiguity.
DELETE’s static `{status: deleted}` dump is likewise not a post-write shape
risk from domain payload drift.

Enforce response DTOs in unit/HTTP/openapi-core tests instead. When #67/#68 (or
a later app-service layer) own the txn across “mutate + build response”, move
response validation back inside that boundary before commit.

Pydantic **must not** own:

- synchronization conflict semantics or revisions;
- entity lifecycle / tombstones;
- canonical mutation rules (uniqueness, cycles, IN_USE refusals);
- database transactions (`library_command` / `library_query`);
- authorization / Origin policy;
- research-domain normalization beyond JSON type checks.

Those stay in `backend/domain/`, including the family rule modules `*_rules.py` (the route modules in
`backend/api/` call its commands with the `backend/library.py` handle's database), and related domain modules. The HTTP adapter (`backend/web/` and the route
families in `backend/api/`) only parses, dispatches, maps status codes, and
serializes.

## Layout

| Piece | Location |
| --- | --- |
| Shared error envelope | `backend/api_contract/errors.py` |
| Parse / dump helpers | `backend/api_contract/boundary.py` |
| Per-family DTOs | `backend/api_contract/<family>.py` |
| Route contract types | `backend/api_contract/operation.py` (`Operation`, `Reply`, `Param`, `body`, `ok`, `error`) |
| Route contracts | the `contract=` of each row of `ROUTES` in `backend/api/<family>.py` |
| OpenAPI builder | `backend/api_contract/openapi.py` (`openapi_document()`, from `backend.api.ROUTES`) |
| Checked-in document | `docs/api/openapi.json` (`python scripts/write_openapi.py`) |
| Live document | `GET /api/openapi.json` |
| TypeScript types | `frontend-app/src/api/generated/openapi.ts` (`npm run openapi:types`) |

There is one document (#1431). A route's contract is declared once, on its
route row, so a route and its description cannot drift apart. The builder
adds the refusals every route of a kind shares (`components.responses`): the
JSON body gate (400 `invalid_request`, 411, 413, 415) for a JSON route, and
admission (401, 403, 503; for a mutation admission holds to the Library
epoch, `backend.api.session.epoch_fenced`, also 400 `LIBRARY_EPOCH_REQUIRED`,
409 `LIBRARY_EPOCH_CHANGED` and 503 `MAINTENANCE`, which only that path
checks) for an `/api/` route. A read that fills a derived cache on a miss
(`backend.api.session.fills_derived_cache`: a Person's portrait, a saved
remote image) runs that path too, so its 503 may also be `MAINTENANCE`. A
route declares only its own answers; when it declares a status the builder
would add, the shared refusal's description is appended to the route's own,
and a body of the route's own shape becomes `anyOf` that shape and the
shared envelope. Every `/api/` operation names the `session` security scheme
(the `prks_session` cookie); the health probes name none. The builder
refuses a route that declares no contract.

Admission answers sign-in, session and setup (`POST /api/login`,
`POST /api/logout`, `GET /api/session`, `/api/setup`, `/api/setup/storage`)
before the route table is consulted. Their contracts are declared on the
never-served rows of `backend.api.identity.IDENTITY_ROUTES`, which the
builder documents with their own refusals and the JSON body gate only; an
`Operation`'s `session` says whether the cookie is needed (`optional` for
logout and the session read, `none` for login and setup). The HTTP test
clients hold every answer on these paths to its contract
(`ContractCheck.check_admission`).

Do **not** introduce a framework solely to obtain OpenAPI.

## Steps for the next family

1. Confirm the family already has (or will get via #68) a **canonical domain
   mutation** shared by ordinary HTTP and durable sync. Do not duplicate SQL
   inside the Pydantic model or a new adapter-only path.
2. Add request/response models under `backend/api_contract/`. Prefer
   `extra="ignore"` on **requests** to preserve today’s loose clients.
   **Response** DTOs (and nested response records) should use
   `extra="forbid"` and require established wire keys — nullable values may
   stay `T | None`, but without defaults that omit the key from OpenAPI —
   so the schema matches the production payload and `dump_response` cannot
   silently synthesize or drop fields. Prefer intentional request null
   contracts (omit vs string; empty string to clear) over publishing
   nullable fields solely to mirror accidental legacy omit-via-null quirks.
   Fixed sync-state field maps should be named models (`extra="forbid"`),
   not open-ended `dict[str, …]`.
3. Keep domain rules in the domain module. Request models check JSON types
   (string vs object vs array). Length, emptiness, control characters, and
   uniqueness remain in the domain.
4. Wire the HTTP handler with the family's parse helper (e.g.
   `parse_position_request`) / `research_error_envelope`. Pass **plain**
   `.name`-style attributes into domain functions — never the model instance
   as business state. If the domain already owned type-refusal codes for a
   field, map them at the parse helper rather than emitting generic
   `invalid_request`. For **mutating** routes, send the domain result dict
   after commit without `dump_response` (see Boundary rule above); use
   `dump_response` on safe GETs if desired.
5. Declare the route's `contract=Operation(...)` on its `ROUTES` row:
   operation id, summary, tag, query/header `Param`s, `body(Model)` for a
   request body and `ok(Model, ...)` / `error(...)` replies by status.
   Document the **real** HTTP status codes the route returns (e.g.
   `position_in_use` → 409, not 400). A `HEAD` route uses the `GET`
   contract's `.head()`. A route without a contract fails the build of the
   document.
6. Regenerate and commit `docs/api/openapi.json` and the TypeScript types:

   ```bash
   python scripts/write_openapi.py
   (cd frontend-app && npm run openapi:types)
   ```

   `tests/test_openapi_document.py` and `npm run openapi:check` fail when
   either is stale; they never rewrite the files.
7. A Vue client that owns typed transport DTOs aliases the generated schema
   types from `frontend-app/src/api/generated/openapi.ts` instead of
   hand-written wire types. Do not generate fetch clients, TanStack Query
   hooks, or domain services. Keep `prksApiRequest`, the hand-written service,
   and the runtime response parsers.
8. The PostgreSQL HTTP test servers (`tests/pg/http_fixtures.py`) hold
   every answer of a typed route to its contract (`tests/contract_check.py`):
   an undocumented status, a JSON answer outside its schema, or a request
   body answered `2xx` that its request schema refuses fails the test that
   sent it. It sees only what a route handler returns: a handler that raises,
   and the dispatcher's own answers (admission refusals, the JSON body gate,
   the exception mapper), go unchecked there and keep their own tests. Add unit tests that (a) exercise happy-path HTTP behavior unchanged,
   (b) assert live responses validate through openapi-core
   (`validate_request` / `validate_response`) and response DTOs
   (`PositionDetail.model_validate`, …), and (c) cover wrong-type
   bodies for domain-owned fields so error codes cannot drift.

## Common error shape

```json
{ "error": "<human message>", "code": "<stable_code>" }
```

`code` may be omitted for legacy not-found bodies that historically lacked
one. New typed handlers should include `code` when the domain provides it
(`ResearchError.code`, sync refusal codes, `invalid_request` for schema
failures).

## Combined-field rules

A contract checks each field alone: type, length, range, format. A rule that
relates two or more values (two fields, or a field and stored data) lives in
the domain command, which refuses the whole request: the change it asks for is
not applied. When the handler of an offline operation refuses it, the refusal
stays in the sync ledger, so a retry with the same `op_id` gets the same
answer. `UNSATISFIED_DEPENDENCY` is not kept: the client sends the operation
again after its dependency has arrived. This table lists these rules on member input, a backup archive given
to a restore included. It leaves out these checks:

- revision, epoch, plan-token and order checks, which compare a request with
  stored data to detect a concurrent change, and the database keys that decide
  a race;
- a lookup that only finds a record (`not_found`), also of a chosen record that
  was deleted since;
- limits on one field; a `{field, value}` pair names one field and its value;
- the lifecycle state of the one record named (deleted, merged or imported);
- an update that names no field (`nothing_to_update`);
- sign-in and step-up credential checks, passkeys included;
- the framing of a request body (`Content-Length`);
- checks on values that the server makes or stores itself, which no request
  reaches;
- a service that is not available (the DOI and ISBN lookup, the malware
  scanner), a disk without room for the file, or a video site whose answer gives no player to show;
- a code that carries another refusal: a fallback code, or a code around a
  refusal message.

`tests/test_combined_field_rules.py` checks each row: every named function
exists, every refusal is in a named module, and every named test names one
of the refusals.

The same test collects every refusal code in capital letters in
`backend/domain` and `backend/sync`: each quoted name such as
`MERGE_BLOCKED`, raised, returned or kept in a constant. It fails on a code
that is neither in the Refusal column nor in its list of excluded codes. Each
excluded code names its kind above. Sync operation names, environment names
(`PRKS_…`) and other names that are not a refusal are left out. The test
does not see a refusal that is only a message or a code in small letters.
For those, the source is a review on 2026-12-24 of every `raise` in
`backend/domain` with its condition (1,172 statements). That review did not
read `backend/sync` or refusals that a function returns.

A new rule that relates two or more values MUST get a row here
(`docs/secure-coding.md` §4.3).

Not checked against the file: an annotation's page index and a Work's
thumbnail page are bounded as numbers only, not by the PDF's page count.

Not checked by a restore: a cycle in another self-reference of the archive,
that is Folder and Person Group parents, Argument targets, and the merge
targets of Works, People and Tags. The live commands refuse a Folder or Person
Group cycle (`PARENT_CYCLE`) and an Argument cycle (`argument_cycle`). A
Passage names the Passage it corrects only when it is created, so live data
holds no correction cycle; readers follow one step, so a restored cycle shows
two Passages that correct each other and no reader loops.

| Data | Rule | Refusal | Enforced by | Tests |
| --- | --- | --- | --- | --- |
| Passage pages | The first page is not after the last; a Passage spans at most `PAGES_MAX` pages; the last page is a page of the file | `invalid_pages` `page_out_of_range` | `backend/domain/passages/rules.py` `pages` | `tests/test_passage_rules.py::PagesTests::test_a_passage_is_a_short_ascending_range_inside_the_file`<br>`tests/pg/test_passages.py::CaptureTests::test_pages_geometry_text_and_capture_method_are_checked` |
| Passage geometry | Geometry marks the first and the last page of the Passage; its pages ascend inside the Passage's pages; each rectangle has its first corner before its second | `invalid_geometry` | `backend/domain/passages/rules.py` `geometry` | `tests/pg/test_passages.py::CaptureTests::test_pages_geometry_text_and_capture_method_are_checked` |
| Passage capture | The capture detail fits the capture method | `invalid_capture_detail` | `backend/domain/passages/rules.py` `capture` | `tests/pg/test_passages.py::CaptureTests::test_pages_geometry_text_and_capture_method_are_checked` |
| Passage references | The Passage it corrects and the annotation it came from are on the same file; a Passage does not correct itself | `corrected_passage_not_found` `annotation_not_found` `INVALID_ENVELOPE` | `backend/domain/passages/passages.py` `create`; `backend/domain/passages/operations.py` `validate_create` | `tests/pg/test_passages.py::EditTests::test_a_correction_is_a_new_passage_on_the_same_file`<br>`tests/pg/test_passages.py::SourceChangeTests::test_deleting_the_annotation_it_came_from_keeps_the_passage`<br>`tests/pg/test_passages_sync.py::CreateTests::test_a_payload_that_breaks_a_field_rule_burns_no_operation` |
| PDF annotation identity | An annotation operation names one annotation: its `annotation_id` and the id inside the annotation are the same; a create names an id that no other annotation of the PDF holds and that no earlier change used | `INVALID_ENVELOPE` `ANNOTATION_EXISTS` `ANNOTATION_ID_REUSED` | `backend/domain/annotations/rules.py` `_payload_annotation`; `backend/domain/annotations/operations.py` `apply_create` `replace_all` | `tests/pg/test_annotations.py::AnswerTests::test_invalid_envelopes_and_missing_works`<br>`tests/pg/test_annotations.py::DecisionTableTests::test_create`<br>`tests/pg/test_annotations.py::SyncTests::test_a_refused_replace_writes_nothing` |
| PDF rendering | An annotated rendering names the set revision and the document it shows (`materialized_annotation_set_revision`, `asset_id` and `source_sha256`); a replacement names none of them | `asset_id, source_sha256 and the materialization revision go together` | `backend/api/annotations.py` `post_pdf` | `tests/pg/test_server_api_annotations.py::MaterializationClaimTests::test_a_render_and_the_document_it_shows_are_named_together` |
| Adopted markup | Markup read from PDF bytes names the document it was read from (`source_sha256`), and the Work must still hold that document | `The document these annotations come from was replaced` | `backend/domain/annotations/operations.py` `adopt` | `tests/pg/test_server_api_annotations.py::MaterializationClaimTests::test_markup_of_a_replaced_document_is_not_adopted` |
| PDF page labels | Each range starts on a page of the PDF; no two ranges start on the same page | `PAGE_LABELS_INVALID` `A range starts on a page of the PDF.` `Two ranges start on the same page.` | `backend/domain/page_labels/rules.py` `parse` `_one` | `tests/test_page_label_rules.py::ParseTests::test_a_range_starts_on_a_page_of_the_pdf_and_no_two_share_a_page`<br>`tests/pg/test_server_api_page_labels.py::PageLabelHttpTests::test_refusals_carry_their_codes` |
| PDF page labels of a new file | A replacement PDF keeps the stored page-label mapping (`keep_page_labels`) only when PRKS can read the page count and the labels of the new file | `PAGE_LABELS_UNREADABLE` | `backend/domain/objects/replace.py` `commit`; `backend/domain/annotations/annotation_commands.py` `_raise_refused` | `tests/pg/test_server_api_page_labels.py::PageLabelHttpTests::test_a_mapping_is_not_kept_for_a_file_that_is_not_a_pdf` |
| Saved View search | The mode decides the fields: an all-fields view has a query and no other filter; a tag view has a tag and no keyword query; an advanced view has keywords, an author or a publisher, and no tag | `All-fields views require` `Tag views require` `Advanced views require` `Advanced views cannot` | `backend/domain/saved_views/rules.py` `normalize_saved_view_search` | `tests/pg/test_saved_views.py::CrudTests::test_invalid_input_is_refused_before_any_write` |
| Bulk edit of Works | The action decides which field the request needs: `set_status` a status, `move_folder` a `folder_id` (or `null`), `add_tags` and `remove_tags` a list of tag ids | `Invalid status.` `folder_id is required.` `No tags selected.` | `backend/domain/works/rules.py` `parse_bulk_work_request` `_normalize_bulk_ids` | `tests/pg/test_works_bulk.py::RefusalTests::test_an_invalid_body_is_refused_before_the_database_is_reached` |
| Saved View name | No two Saved Views of a Library have names with the same identity key | `NAME_TAKEN` | `backend/domain/saved_views/views.py` `_assert_name_free` | `tests/pg/test_saved_views.py::NameTests::test_names_compare_by_identity_key` |
| New password | The context words are the login, the display name, the Library name, each of their parts of 4 or more letters or digits, and the product words. After case folding, and without separators and end digits, the password is not one context word, or context words in a row (repeated or combined) | `password_context` | `backend/domain/identity/password_policy.py` `check_new_password` `context_words` | `tests/pg/test_password_change.py::PasswordChangeHttpTests::test_a_refused_new_password_changes_nothing` |
| Password change | The new password is not the current one | `password_unchanged` | `backend/domain/identity/credentials.py` `_change_password`; `backend/domain/identity/password_policy.py` | `tests/pg/test_password_change.py::PasswordChangeHttpTests::test_the_current_password_is_refused_as_the_new_one` |
| Research Project link | A link without a question has the role `related`; only a link to a Work has a locator; a question does not link to itself; a link has exactly one target (also a table `CHECK`); on add and on edit | `invalid_role` `invalid_locator` `invalid_target` | `backend/domain/projects/links.py` `parse` `write` | `tests/pg/test_projects.py::LinkTests::test_link_refusals`<br>`tests/pg/test_passage_evidence.py::PassageEvidenceTests::test_a_passage_link_has_no_locator_and_needs_a_passage` |
| Research Project link references | The question is a question of this Research Project; the same link with another note is refused; a Passage link moves only to a Passage that corrects its Passage | `question_not_found` `duplicate_link` `not_a_correction` | `backend/domain/projects/links.py` `store` `move_to_correction`; `backend/domain/projects/questions.py` `one` | `tests/pg/test_projects.py::LinkTests::test_link_refusals`<br>`tests/pg/test_projects.py::LinkTests::test_an_add_is_idempotent_and_links_are_edited_and_removed`<br>`tests/pg/test_passage_evidence.py::PassageEvidenceTests::test_a_link_moves_only_to_a_correction_of_its_passage` |
| Research question order | A new order names each question of the base order once, and no other; a question does not move after itself | `invalid_order` `INVALID_ENVELOPE` | `backend/domain/projects/questions.py` `reorder`; `backend/domain/projects/sync_rules.py` `validate_move_question` | `tests/pg/test_projects.py::QuestionTests::test_questions_subquestions_states_and_order`<br>`tests/pg/test_projects_sync.py::EnvelopeTests::test_what_an_envelope_may_not_hold` |
| Research question parent | The parent is a question of the same Research Project, and not the question or one of its subquestions | `parent_not_found` `parent_cycle` | `backend/domain/projects/questions.py` `_check_parent` | `tests/pg/test_projects.py::QuestionTests::test_a_parent_must_be_in_the_same_project`<br>`tests/pg/test_projects.py::QuestionTests::test_questions_subquestions_states_and_order` |
| Folder parent and name | The parent is not the Folder or one of its subfolders; no two Folders in one parent have the same name | `PARENT_CYCLE` `TITLE_TAKEN` | `backend/domain/organization/folders.py` `_assert_parent_usable` `_assert_title_free` | `tests/pg/test_folders_sync.py::FieldTests::test_moves_refuse_cycles_and_taken_titles` |
| Person group parent and name | The parent is not the group or one of its subgroups; no two groups have the same name; a new group does not take its parent's name | `PARENT_CYCLE` `NAME_TAKEN` `Parent group cannot have the same name` | `backend/domain/people/groups.py` `_assert_parent_usable` `insert_group`; `backend/domain/people/group_commands.py` `create` | `tests/pg/test_people_sync.py::AnswerTests::test_person_group_field_decision_table`<br>`tests/pg/test_people_facade.py::AnswerTests::test_groups_their_parents_and_the_catalog` |
| Concept names and aliases | Names and aliases share one namespace: no name or alias is another Concept's name or alias | `concept_exists` `alias_conflict` | `backend/domain/research/concepts.py` `insert` `set_identity` | `tests/pg/test_concepts.py::IdentityTests::test_names_and_aliases_share_one_namespace` |
| Concept parents | No parent is the Concept or one of its descendants | `concept_cycle` | `backend/domain/research/concepts.py` `set_parents` | `tests/pg/test_concepts.py::HierarchyTests::test_a_cycle_is_refused_at_any_depth` |
| Argument targets | No target is the Argument or an Argument that answers it, at any depth; no two targets name the same Position or Argument | `argument_cycle` `Duplicate Position target.` `Duplicate Argument target.` | `backend/domain/research/arguments.py` `_clean_targets` | `tests/pg/test_arguments.py::ArgumentTests::test_a_cycle_is_refused_at_any_depth`<br>`tests/pg/test_arguments.py::AnswerTests::test_arguments_and_their_lists` |
| Argument sources, list without Versions | No two citations name the same Work and pages, or the same Passage; a named Passage belongs to the cited Work. A source with a Passage takes the Version of the Passage's file. Any other source first takes the Version of the citation stored with the same Work and pages; the list is refused when more than one such citation is stored. A source with no stored match and no pages cites the Work with no Version. A source with pages and no stored match takes the Work's one Version; the list is refused when that Work has more than one Version | `Duplicate citation.` `Duplicate source Passage.` `argument_source_passage_not_found` `argument_source_version_required` | `backend/domain/research/arguments.py` `_clean_sources` `_clean_passage` `_pin` | `tests/pg/test_arguments.py::AnswerTests::test_arguments_and_their_lists`<br>`tests/pg/test_arguments.py::CitationTests::test_a_version_the_legacy_list_cannot_name_refuses_the_list`<br>`tests/pg/test_arguments.py::VersionAwareCitationTests::test_a_legacy_list_cites_one_work_at_several_pages`<br>`tests/pg/test_passage_evidence.py::CitedPassageTests::test_a_list_names_a_passage_of_its_work_once` |
| Argument sources, list with Versions | Every source names its Version (or `null`), or none does; a named Version belongs to the cited Work; no two citations name the same Work, Version, pages and Passage; a source with a Passage names the Version of its file or `null`, and is stored with that Version | `Every source must name its Version, or none may.` `argument_source_version_mismatch` `Duplicate citation.` | `backend/domain/research/arguments.py` `_clean_versioned` | `tests/pg/test_arguments.py::VersionAwareCitationTests::test_malformed_version_aware_lists_are_refused`<br>`tests/pg/test_arguments.py::VersionAwareCitationTests::test_a_version_missing_or_of_another_work_or_library_refuses_the_list` |
| Tag names and aliases | Names and aliases share one namespace: an alias is not its Tag's name or another Tag's name or alias; a new Tag does not take another Tag's name or alias | `alias matches canonical tag name` `alias conflicts with another tag name` `alias already used` `NAME_TAKEN` | `backend/domain/organization/tags.py` `add_alias` `apply_create` | `tests/pg/test_tags.py::IdentityTests::test_names_and_aliases_share_one_namespace`<br>`tests/pg/test_tags_sync.py::CreateTests::test_creation_acknowledges_converges_and_refuses_a_taken_name` |
| Publisher names and aliases | An alias is not its publisher's name or another publisher's name or alias; a new name is not another publisher's alias; a rename takes no other publisher's name or alias, and can take one of its own aliases as the name | `alias matches canonical publisher name` `alias conflicts with another publisher name` `alias already used` `publisher name is already used` `matches another publisher's alias` | `backend/domain/people/publishers.py` `create_publisher` `rename_publisher` `add_alias` | `tests/pg/test_people_facade.py::AnswerTests::test_publishers` `tests/pg/test_people_facade.py::PublisherCatalogTests::test_a_rename_never_takes_the_name_of_another_publisher` |
| Person roles | A person has a role on a Work at most once; a role on a Version names a Version of that Work | `already linked to this file` `MANIFESTATION_NOT_FOUND` | `backend/domain/people/role_commands.py` `add`; `backend/domain/people/roles.py` `insert_initial_roles` `lock_targets` | `tests/pg/test_people_roles.py::AnswerTests::test_refusals`<br>`tests/pg/test_people_roles.py::ManifestationScopeTests::test_a_manifestation_of_another_work_is_refused` |
| Work source, new Work | `source_kind`, `source_url`, `provider` and `provider_id` agree: a video has a supported video URL, and a provider and provider id, when sent, are the ones that URL names; a Work that is not a video has no provider or provider id. A Work created offline (`CREATE_WORK`) is a video with the document type `online` | `contradicts the source URL` `provider_id does not identify the video` `a video Work needs a supported video URL` `belong to a video source` `INVALID_ENVELOPE` | `backend/domain/works/rules.py` `canonical_new_source`; `backend/domain/works/lifecycle_rules.py` `canonical_create_payload` | `tests/pg/test_works_facade.py::AnswerTests::test_a_contradictory_source_is_refused`<br>`tests/pg/test_works_sync.py::CreateWorkTests::test_refusals` |
| Work file, first | A first file goes only to a Work that has no file and no video | `WORK_HAS_FILE` | `backend/domain/works/commands.py` `refuse_file` `add_file` | `tests/pg/test_work_first_file.py::AddPdfTests::test_a_file_that_is_there_is_never_replaced` |
| Pages of a source of pictures | A source has at most 2,000 pictures | `WORK_PAGES_FULL` | `backend/domain/works/commands.py` `add_pages` | `tests/pg/test_pictures.py::PagesTests::test_a_source_has_a_limited_number_of_pages` |
| Work source, replaced | Only a video Work's source is replaced; a Work with a PDF or without a file keeps its source | `UNSUPPORTED_SOURCE_TRANSITION` | `backend/domain/works/source.py` `apply_source_operation` | `tests/pg/test_works_mutations.py::SourceDecisionTests::test_only_a_video_may_be_replaced` |
| Work import | Each chosen entry is an entry of the file that has no error; no two chosen entries of one file have the same identifier; no chosen entry has the identifier of a Work in the Library; an import names a folder or a new one, not both, and no folder has the new one's title | `IMPORT_DUPLICATE` `IMPORT_ENTRY_INVALID` `IMPORT_FOLDER` `The file has no entry` `cannot be imported: it has an error.` `Choose a folder or name a new one, not both.` | `backend/domain/works/bib_import.py` `_chosen` `_folder` `commit` | `tests/pg/test_works_import_api.py::ImportRouteTests::test_a_failed_or_unknown_entry_refuses_the_whole_import`<br>`tests/pg/test_works_import_api.py::ImportRouteTests::test_entries_of_one_file_with_one_identifier`<br>`tests/pg/test_works_import_api.py::ImportRouteTests::test_an_entry_matching_a_work_is_a_duplicate_and_refused`<br>`tests/pg/test_works_import_api.py::ImportChoicesTests::test_a_refused_or_failed_import_leaves_nothing` |
| Work filing | A Work in one Folder is not filed in another Folder | `already in another folder` | `backend/domain/organization/folder_commands.py` `file_work` | `tests/pg/test_folders.py::WorkFilingTests::test_filing_moving_and_clearing_advance_the_work_folder` |
| Work fields by Work kind | `source_url` is not a field of a video Work; a file field (`thumb_page`, `source_mime`) is not set on a Work without a file | `WRONG_OPERATION_FOR_SOURCE` | `backend/domain/works/metadata.py` `refusal` | `tests/pg/test_works_mutations.py::FieldDecisionTests::test_fields_the_source_decides_are_refused` |
| Members and roles | A Library keeps an enabled owner; an owner does not disable or issue a setup code for their own account or a shared account; a loopback testing instance has one owner; no two accounts have the same login | `last_owner` `own_account` `account_shared` `one_owner` `login_taken` | `backend/domain/identity/members.py` `_check_keeps_owner` `set_disabled` `new_setup_code` `_lock_sole_account` `_role` `create_account` | `tests/pg/test_members.py::RoleTests::test_the_last_enabled_owner_keeps_the_role`<br>`tests/pg/test_members.py::RemoveAndDisableTests::test_an_owner_never_disables_their_own_or_a_shared_account`<br>`tests/pg/test_members.py::SetupCodeTests::test_an_owner_issues_no_code_for_their_own_account`<br>`tests/pg/test_http_members.py::LoopbackOwnerTests::test_no_other_owner_is_created_or_promoted`<br>`tests/pg/test_members.py::CreateAccountTests::test_a_taken_login_and_bad_fields_change_nothing` |
| Merges | The source is not the target (Work, Person, Tag), also in an offline merge | `MERGE_SAME_WORK` `MERGE_SAME_PERSON` `into itself` `INVALID_ENVELOPE` | `backend/domain/works/merge.py` `prepare`; `backend/domain/works/lifecycle_rules.py` `validate_merge`; `backend/domain/people/merge.py` `plan`; `backend/domain/organization/tags.py` `merge`; `backend/domain/organization/tag_rules.py` `validate_merge` | `tests/pg/test_work_merge.py::SyncTests::test_a_malformed_merge_is_refused_before_the_ledger`<br>`tests/pg/test_tags_sync.py::EnvelopeTests::test_a_tag_is_not_merged_into_itself`<br>`tests/pg/test_work_merge_foundations.py::PrepareRefusalTests::test_a_self_merge_a_missing_work_and_another_librarys_work_are_refused`<br>`tests/pg/test_person_merge.py::RefusalTests::test_a_refused_merge_changes_nothing`<br>`tests/pg/test_tags.py::MergeTests::test_refusals_name_sqlites_messages` |
| Work merge answers | Each difference between the two Works has an answer; notes and summaries that the merge joins stay inside their limits | `MERGE_CHOICE_REQUIRED` `MERGE_NOTE_TOO_LONG` `MERGE_SUMMARY_TOO_LONG` | `backend/domain/works/merge.py` `_decide` | `tests/pg/test_work_merge.py::MergeWritesTests::test_a_merge_without_an_answer_for_each_difference_is_refused_and_changes_nothing`<br>`tests/pg/test_work_merge.py::MergeWritesTests::test_joined_notes_over_the_limit_are_refused_before_any_write` |
| Work merge credits | Two Works do not merge while one Person has the same role on both with different credit names | `MERGE_BLOCKED` | `backend/domain/works/merge.py` `merge` | `tests/pg/test_work_merge.py::MergeWritesTests::test_every_deferred_table_is_refused_until_it_exists` |
| Merge of linked records | A Work or Person merge does not join two Research Project link notes past the note limit | `MERGE_LINK_NOTE_TOO_LONG` | `backend/domain/projects/links.py` `long_note`; `backend/domain/works/merge.py` `merge`; `backend/domain/people/merge.py` `apply` | `tests/pg/test_projects.py::MergeTests::test_a_merge_that_would_join_notes_past_the_limit_is_refused` |
| Request key | A request key belongs to one account and one request: the same key with another route or body, or from another account, is refused | `REQUEST_KEY_REUSED` | `backend/domain/request_outcomes.py` `_replay` `_closed_answer` | `tests/pg/test_request_outcomes.py::RequestOutcomeTests::test_a_key_sent_with_another_body_is_refused`<br>`tests/pg/test_request_outcomes.py::RequestOutcomeTests::test_another_users_key_is_refused_and_never_revealed` |
| Offline operation id | An offline operation id belongs to one account, one Library and one operation: the same `op_id` with another envelope, or from another account, is refused and never shows the stored result | `OP_ID_REUSE` | `backend/sync/protocol.py` `_replay` | `tests/pg/test_tags_sync.py::ReplayTests::test_the_envelope_is_normalized_before_it_is_compared`<br>`tests/pg/test_works_sync.py::LedgerTests::test_a_device_is_the_users_own_whoever_else_presents_its_id` |
| Offline operation kind | The `operation` of an offline operation decides its `entity_type`, and whether its `base_revision` is `null` or a number: a create, a merge and most deletes take `null`; a field change or an order takes the revision it read. The envelope reads both spellings; the validate function of the operation's family in its `backend/domain` rule module refuses the wrong one | `INVALID_ENVELOPE` `INVALID_BASE_REVISION` | `backend/sync/envelope.py` `normalize_envelope`; `backend/sync/protocol.py` `validate_operation` | `tests/test_sync_envelope_rules.py::EnvelopeRuleTests::test_each_shared_field_rule_raises_invalid_envelope`<br>`tests/pg/test_sync_protocol.py::ProtocolTests::test_envelope_refusals_never_reach_a_handler_or_the_ledger`<br>`tests/pg/test_tags_sync.py::EnvelopeTests::test_delete_and_merge_address_an_identity_and_carry_no_base_revision`<br>`tests/pg/test_works_sync.py::CreateWorkTests::test_refusals` |
| Offline operation dependencies | An offline operation does not depend on itself; each operation it depends on is an acknowledged operation of the same device | `INVALID_ENVELOPE` `UNSATISFIED_DEPENDENCY` | `backend/sync/envelope.py` `normalize_dependencies`; `backend/sync/protocol.py` `_dependencies_satisfied` | `tests/test_sync_envelope_rules.py::EnvelopeRuleTests::test_dependencies`<br>`tests/pg/test_sync_protocol.py::ProtocolTests::test_a_dependency_must_be_an_acknowledged_operation_of_the_same_device` |
| Backup archive | The archive's members are the manifest's; each table has the row count of the manifest; the rows name exactly the objects the archive carries, with their contents; each row a row refers to, and each user and device a row names, is in the archive; each object is the type that its namespace and name declare; Concept parents and Research questions form no cycle; no record key that is unique in the whole instance is held by another Library; no stored object of the archive is named, released or being restored by another Library, even with the same bytes | `layout` `row_count` `object_missing` `object_unreferenced` `object_mismatch` `object_type` `foreign_key` `identity` `hierarchy_cycle` `ids_in_other_library` `object_in_other_library` | `backend/domain/maintenance/archive.py` `open_archive`; `backend/domain/maintenance/staging.py` `_load_table` `_check_object_references` `_check_object_types` `_load_identities` `_check_foreign_keys` `_check_hierarchies` `_check_foreign_library_ids` `stage_objects` | `tests/pg/test_restore_staging.py::ArchiveContainmentTests::test_members_outside_the_layout_or_missing_are_refused`<br>`tests/pg/test_restore_staging.py::StagingTests::test_a_users_count_other_than_the_manifests_is_refused`<br>`tests/pg/test_restore_staging.py::StagingTests::test_rows_must_name_exactly_the_archives_objects`<br>`tests/pg/test_restore_staging.py::StagingTests::test_an_object_that_is_not_the_type_its_name_declares_is_refused`<br>`tests/pg/test_restore_staging.py::StagingTests::test_a_parent_missing_from_the_archive_is_refused_even_if_it_exists_live`<br>`tests/pg/test_restore_staging.py::StagingTests::test_a_ledger_row_naming_a_device_of_another_archive_user_is_refused`<br>`tests/pg/test_restore_staging.py::StagingTests::test_a_question_hierarchy_cycle_is_refused`<br>`tests/pg/test_restore_staging.py::StagingTests::test_ids_still_held_by_another_library_are_refused`<br>`tests/pg/test_restore_staging.py::StagingTests::test_a_partial_global_key_held_by_another_library_is_refused`<br>`tests/pg/test_restore_staging.py::StagingTests::test_an_object_another_librarys_restore_is_staging_is_never_reused` |
| Stored counts | A Research Project holds at most `QUESTIONS_MAX` questions and `LINKS_MAX` links; a file holds at most `PASSAGES_PER_ASSET_MAX` Passages; a source holds at most `FILES_MAX` further files; a Library holds at most `PRKS_SAVED_VIEW_MAX` Saved Views, `MAX_STYLES` imported citation styles and `MAX_SITES` added video sites. A link add that matches a stored link answers the stored link, also at the limit. Two Works whose further files together are over the limit do not merge (`MERGE_BLOCKED`) | `too_many_questions` `too_many_links` `too_many_passages` `TOO_MANY_FILES` `LIMIT_REACHED` `imported styles. Delete one first.` `PLAYER_SITE_LIMIT` | `backend/domain/projects/questions.py` `add`; `backend/domain/projects/links.py` `store`; `backend/domain/passages/passages.py` `create`; `backend/domain/works/more_files.py` `add`; `backend/domain/works/merge.py` `prepare`; `backend/domain/saved_views/views.py` `create`; `backend/domain/works/custom_citation_styles.py` `import_style`; `backend/domain/works/player_sites.py` `added` | `tests/pg/test_projects.py::QuestionTests::test_a_project_holds_a_bounded_number_of_questions`<br>`tests/pg/test_projects.py::LinkTests::test_a_project_holds_a_bounded_number_of_links`<br>`tests/pg/test_passages.py::CaptureTests::test_a_file_holds_a_bounded_number_of_passages`<br>`tests/pg/test_more_files.py::MoreFilesTests::test_a_source_holds_a_bounded_number_of_further_files`<br>`tests/pg/test_more_files.py::MoreFilesTests::test_a_merge_never_makes_more_files_than_a_source_holds`<br>`tests/pg/test_saved_views.py::LimitTests::test_a_library_holds_at_most_the_limit`<br>`tests/pg/test_citation_styles_api.py::CitationStyleRouteTests::test_a_library_holds_a_bounded_number_of_styles`<br>`tests/pg/test_player_sites_api.py::PlayerSiteRouteTests::test_a_library_holds_a_bounded_number_of_sites` |
| Address of a video site | A site with an address in a private network is asked only when the request sets `own_network`, and then only that host may be private | `PLAYER_SITE_PRIVATE` | `backend/domain/works/player_sites.py` `learn` | `tests/test_player_sites.py::LearnTests::test_a_private_network_is_asked_only_on_the_word_of_the_owner` |
| Deletes of referenced records | A Folder with files or subfolders, a Person with roles on Works, a Position or an Argument that an Argument answers, and an Argument or a Concept that a Research Note names stay | `FOLDER_NOT_EMPTY` `FOLDER_HAS_SUBFOLDERS` `Folder is not empty` `Folder has subfolders` `PERSON_HAS_LINKS` `Cannot delete person with linked works` `position_in_use` `argument_targeted` `argument_in_use` `concept_in_use` | `backend/domain/organization/folders.py` `delete`; `backend/domain/organization/folder_commands.py` `delete`; `backend/domain/people/person_commands.py` `delete_if_unlinked`; `backend/sync/handlers/person.py` `apply_delete`; `backend/domain/research/positions.py` `delete` `remove`; `backend/domain/research/arguments.py` `delete` `remove`; `backend/domain/research/concepts.py` `delete` `remove` | `tests/pg/test_folders.py::DeleteTests::test_a_folder_with_files_or_subfolders_is_refused`<br>`tests/pg/test_people_facade.py::DeletionTests::test_a_person_with_roles_is_kept`<br>`tests/pg/test_people_sync.py::AnswerTests::test_delete_person`<br>`tests/pg/test_arguments.py::PositionTests::test_a_targeted_position_refuses_its_delete_and_a_delete_moves_every_scope_on`<br>`tests/pg/test_arguments.py::ArgumentTests::test_an_answered_or_noted_argument_refuses_its_delete`<br>`tests/pg/test_concepts.py::DeleteTests::test_a_concept_a_research_note_names_is_refused` |

## Dependency policy

- **Pydantic** is a **runtime** pin in `requirements.txt` (HTTP boundary).
- **openapi-core** is a **test** pin in `requirements-dev.txt`. The Unit / API /
  contract Test Gate job installs it alongside runtime pins, and
  `python run_tests.py` runs a **unit-contract** preflight (`openapi-core` only;
  no Playwright) so discovery cannot hit `ModuleNotFoundError`. Contributors
  who run the fast suite must install both requirement files:

  ```bash
  python -m pip install -r requirements.txt -r requirements-dev.txt
  ```

  A runtime-only install is enough for `prks_app.py`, not for `run_tests.py`.
  openapi-core is not required to run the production server.
- Update `dependency-inventory.json` whenever either pin changes
  (`scripts/dependency_gate.py` / `python run_tests.py` preflight).

## Schemathesis / openapi-core evaluation

| Tool | Role | Adoption for this slice |
| --- | --- | --- |
| **openapi-core** | Validate request/response against an OpenAPI document | **Required in the unit/API contract CI job.** Live Positions HTTP tests call `OpenAPI.validate_request` / `validate_response` (via `MockRequest` / `MockResponse`). |
| **Schemathesis** | Property-based HTTP fuzzing from OpenAPI | **Not in default CI yet.** Needs a live PRKS server per worker, careful Origin/mutation rules, and can exercise destructive paths. Prefer targeted unit/API tests that prove schema↔impl agreement; revisit Schemathesis as an optional maintainer job once more families are documented. |

## Preserving domain error codes at the typed boundary

When a request field was already validated by the domain with a stable code
(e.g. Position `invalid_name` / `invalid_text` for wrong-type values), the
typed boundary must **not** replace that with a generic `invalid_request`.
Map those Pydantic type/missing failures at the family parse helper (see
`parse_position_request`) so clients keep the established codes and messages.
Keep length, emptiness, control characters, and uniqueness in the domain.

## Relation to #45 / #1424

- **#45** owns the long-term API surface and versioning policy; the one
  document's `info.version` is `CONTRACT_VERSION` in
  `backend/api_contract/openapi.py`.
- **#1424** made every route a row of the route table; #1431 attaches each
  route's contract to that row and builds the document from the table.
