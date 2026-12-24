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
the domain command, which refuses the whole request and writes nothing. This
table lists these rules on member input. It leaves out five kinds of check:
revision, epoch and plan-token checks (they detect a concurrent change), a
lookup that only finds a record (`not_found`), limits on one field, the
lifecycle state of the one record named (deleted, merged or imported), and
sign-in credential checks.

`tests/test_combined_field_rules.py` checks each row: every named function
exists, every refusal is in a named module, and every named test names one
of the refusals. It cannot find a rule that has no row. A new rule that
relates two or more values MUST get a row here (`docs/secure-coding.md`
§4.3).

Not checked against the file: an annotation's page index and a Work's
thumbnail page are bounded as numbers only, not by the PDF's page count.

| Data | Rule | Refusal | Enforced by | Tests |
| --- | --- | --- | --- | --- |
| Passage pages | The first page is not after the last; a Passage spans at most `PAGES_MAX` pages; the last page is a page of the file | `invalid_pages` `page_out_of_range` | `backend/domain/passages/rules.py` `pages` | `tests/test_passage_rules.py::PagesTests::test_a_passage_is_a_short_ascending_range_inside_the_file`<br>`tests/pg/test_passages.py::CaptureTests::test_pages_geometry_text_and_capture_method_are_checked` |
| Passage geometry | Geometry marks the first and the last page of the Passage; its pages ascend inside the Passage's pages; each rectangle has its first corner before its second | `invalid_geometry` | `backend/domain/passages/rules.py` `geometry` | `tests/pg/test_passages.py::CaptureTests::test_pages_geometry_text_and_capture_method_are_checked` |
| Passage capture | The capture detail fits the capture method | `invalid_capture_detail` | `backend/domain/passages/rules.py` `capture` | `tests/pg/test_passages.py::CaptureTests::test_pages_geometry_text_and_capture_method_are_checked` |
| Passage references | The Passage it corrects and the annotation it came from are on the same file | `corrected_passage_not_found` `annotation_not_found` | `backend/domain/passages/passages.py` `create` | `tests/pg/test_passages.py::EditTests::test_a_correction_is_a_new_passage_on_the_same_file`<br>`tests/pg/test_passages.py::SourceChangeTests::test_deleting_the_annotation_it_came_from_keeps_the_passage` |
| PDF page labels | Each range starts on a page of the PDF; no two ranges start on the same page | `A range starts on a page of the PDF.` `Two ranges start on the same page.` | `backend/domain/page_labels/rules.py` `parse` `_one` | `tests/test_page_label_rules.py::ParseTests::test_a_range_starts_on_a_page_of_the_pdf_and_no_two_share_a_page` |
| Saved View search | The mode decides the fields: an all-fields view has a query and no other filter; a tag view has a tag and no keyword query; an advanced view has keywords, an author or a publisher, and no tag | `All-fields views require` `Tag views require` `Advanced views require` `Advanced views cannot` | `backend/domain/saved_views/rules.py` `normalize_saved_view_search` | `tests/pg/test_saved_views.py::CrudTests::test_invalid_input_is_refused_before_any_write` |
| Saved View name | No two Saved Views of a Library have names with the same identity key | `NAME_TAKEN` | `backend/domain/saved_views/views.py` `_assert_name_free` | `tests/pg/test_saved_views.py::NameTests::test_names_compare_by_identity_key` |
| New password | The password is not only the login, an account name, the Library name or the product name, with or without end digits | `password_context` | `backend/domain/identity/password_policy.py` `check_new_password` `context_words` | `tests/pg/test_password_change.py::PasswordChangeHttpTests::test_a_refused_new_password_changes_nothing` |
| Password change | The new password is not the current one | `password_unchanged` | `backend/domain/identity/credentials.py` `_change_password`; `backend/domain/identity/password_policy.py` | `tests/pg/test_password_change.py::PasswordChangeHttpTests::test_the_current_password_is_refused_as_the_new_one` |
| Research Project link | A link without a question has the role `related`; only a link to a Work has a locator; a question does not link to itself; a link has exactly one target (also a table `CHECK`); on add and on edit | `invalid_role` `invalid_locator` `invalid_target` | `backend/domain/projects/links.py` `parse` `write` | `tests/pg/test_projects.py::LinkTests::test_link_refusals`<br>`tests/pg/test_passage_evidence.py::PassageEvidenceTests::test_a_passage_link_has_no_locator_and_needs_a_passage` |
| Research Project link references | The question is a question of this Research Project; the same link with another note is refused; a Passage link moves only to a Passage that corrects its Passage | `question_not_found` `duplicate_link` `not_a_correction` | `backend/domain/projects/links.py` `store` `move_to_correction`; `backend/domain/projects/questions.py` `one` | `tests/pg/test_projects.py::LinkTests::test_link_refusals`<br>`tests/pg/test_projects.py::LinkTests::test_an_add_is_idempotent_and_links_are_edited_and_removed`<br>`tests/pg/test_passage_evidence.py::PassageEvidenceTests::test_a_link_moves_only_to_a_correction_of_its_passage` |
| Research question parent | The parent is a question of the same Research Project, and not the question or one of its subquestions | `parent_not_found` `parent_cycle` | `backend/domain/projects/questions.py` `_check_parent` | `tests/pg/test_projects.py::QuestionTests::test_a_parent_must_be_in_the_same_project`<br>`tests/pg/test_projects.py::QuestionTests::test_questions_subquestions_states_and_order` |
| Folder parent and name | The parent is not the Folder or one of its subfolders; no two Folders in one parent have the same name | `PARENT_CYCLE` `TITLE_TAKEN` | `backend/domain/organization/folders.py` `_assert_parent_usable` `_assert_title_free` | `tests/pg/test_folders_sync.py::FieldTests::test_moves_refuse_cycles_and_taken_titles` |
| Person group parent and name | The parent is not the group or one of its subgroups; no two groups have the same name; a new group does not take its parent's name | `PARENT_CYCLE` `NAME_TAKEN` `Parent group cannot have the same name` | `backend/domain/people/groups.py` `_assert_parent_usable` `insert_group`; `backend/domain/people/group_commands.py` `create` | `tests/pg/test_people_sync.py::AnswerTests::test_person_group_field_decision_table`<br>`tests/pg/test_people_facade.py::AnswerTests::test_groups_their_parents_and_the_catalog` |
| Concept names and aliases | Names and aliases share one namespace: no name or alias is another Concept's name or alias | `concept_exists` `alias_conflict` | `backend/domain/research/concepts.py` `insert` `set_identity` | `tests/pg/test_concepts.py::IdentityTests::test_names_and_aliases_share_one_namespace` |
| Concept parents | No parent is the Concept or one of its descendants | `concept_cycle` | `backend/domain/research/concepts.py` `set_parents` | `tests/pg/test_concepts.py::HierarchyTests::test_a_cycle_is_refused_at_any_depth` |
| Argument targets | No target is the Argument or an Argument that answers it, at any depth; no two targets name the same Position or Argument | `argument_cycle` `Duplicate Position target.` `Duplicate Argument target.` | `backend/domain/research/arguments.py` `_clean_targets` | `tests/pg/test_arguments.py::ArgumentTests::test_a_cycle_is_refused_at_any_depth`<br>`tests/pg/test_arguments.py::AnswerTests::test_arguments_and_their_lists` |
| Argument sources, list without Versions | No Work is cited twice; a source with pages keeps the Version it is stored with, or else takes the Work's one Version; the list is refused when that Work has more than one Version, or when the same Work and pages are stored with more than one Version | `Duplicate source Work.` `argument_source_version_required` | `backend/domain/research/arguments.py` `_clean_sources` `_pin` | `tests/pg/test_arguments.py::AnswerTests::test_arguments_and_their_lists`<br>`tests/pg/test_arguments.py::CitationTests::test_a_version_the_legacy_list_cannot_name_refuses_the_list`<br>`tests/pg/test_arguments.py::VersionAwareCitationTests::test_a_legacy_list_cannot_rewrite_a_list_citing_one_work_twice` |
| Argument sources, list with Versions | Every source names its Version (or `null`), or none does; a named Version belongs to the cited Work; no two citations name the same Work, Version and pages | `Every source must name its Version, or none may.` `argument_source_version_mismatch` `Duplicate citation.` | `backend/domain/research/arguments.py` `_clean_versioned` | `tests/pg/test_arguments.py::VersionAwareCitationTests::test_malformed_version_aware_lists_are_refused`<br>`tests/pg/test_arguments.py::VersionAwareCitationTests::test_a_version_missing_or_of_another_work_or_library_refuses_the_list` |
| Tag names and aliases | Names and aliases share one namespace: an alias is not its Tag's name or another Tag's name or alias; a new Tag does not take another Tag's name or alias | `alias matches canonical tag name` `alias conflicts with another tag name` `alias already used` `NAME_TAKEN` | `backend/domain/organization/tags.py` `add_alias` `apply_create` | `tests/pg/test_tags.py::IdentityTests::test_names_and_aliases_share_one_namespace`<br>`tests/pg/test_tags_sync.py::CreateTests::test_creation_acknowledges_converges_and_refuses_a_taken_name` |
| Publisher names and aliases | An alias is not its publisher's name or another publisher's name or alias; a new name is not another publisher's alias | `alias matches canonical publisher name` `alias conflicts with another publisher name` `alias already used` `matches another publisher's alias` | `backend/domain/people/publishers.py` `create_publisher` `add_alias` | `tests/pg/test_people_facade.py::AnswerTests::test_publishers` |
| Person roles | A person has a role on a Work at most once | `already linked to this file` | `backend/domain/people/role_commands.py` `add`; `backend/domain/people/roles.py` `insert_initial_roles` | `tests/pg/test_people_roles.py::AnswerTests::test_refusals` |
| Work source | Only a video Work's source is replaced; a Work with a PDF or without a file keeps its source | `UNSUPPORTED_SOURCE_TRANSITION` | `backend/domain/works/source.py` `apply_source_operation` | `tests/pg/test_works_mutations.py::SourceDecisionTests::test_only_a_video_may_be_replaced` |
| Work import | No two chosen entries of one file have the same identifier; no chosen entry has the identifier of a Work in the Library | `IMPORT_DUPLICATE` | `backend/domain/works/bib_import.py` `commit` | `tests/pg/test_works_import_api.py::ImportRouteTests::test_entries_of_one_file_with_one_identifier`<br>`tests/pg/test_works_import_api.py::ImportRouteTests::test_an_entry_matching_a_work_is_a_duplicate_and_refused` |
| Work filing | A Work in one Folder is not filed in another Folder | `already in another folder` | `backend/domain/organization/folder_commands.py` `file_work` | `tests/pg/test_folders.py::WorkFilingTests::test_filing_moving_and_clearing_advance_the_work_folder` |
| Work fields by Work kind | `source_url` is not a field of a video Work; a file field (`thumb_page`, `source_mime`) is not set on a Work without a file | `WRONG_OPERATION_FOR_SOURCE` | `backend/domain/works/metadata.py` `refusal` | `tests/pg/test_works_mutations.py::FieldDecisionTests::test_fields_the_source_decides_are_refused` |
| Members and roles | A Library keeps an enabled owner; an owner does not disable or issue a setup code for their own account or a shared account; a loopback testing instance has one owner; no two accounts have the same login | `last_owner` `own_account` `account_shared` `one_owner` `login_taken` | `backend/domain/identity/members.py` `_check_keeps_owner` `set_disabled` `new_setup_code` `_lock_sole_account` `_role` `create_account` | `tests/pg/test_members.py::RoleTests::test_the_last_enabled_owner_keeps_the_role`<br>`tests/pg/test_members.py::RemoveAndDisableTests::test_an_owner_never_disables_their_own_or_a_shared_account`<br>`tests/pg/test_members.py::SetupCodeTests::test_an_owner_issues_no_code_for_their_own_account`<br>`tests/pg/test_http_members.py::LoopbackOwnerTests::test_no_other_owner_is_created_or_promoted`<br>`tests/pg/test_members.py::CreateAccountTests::test_a_taken_login_and_bad_fields_change_nothing` |
| Merges | The source is not the target (Work, Person, Tag) | `MERGE_SAME_WORK` `MERGE_SAME_PERSON` `into itself` | `backend/domain/works/merge.py` `prepare`; `backend/domain/people/merge.py` `plan`; `backend/domain/organization/tags.py` `merge` | `tests/pg/test_work_merge_foundations.py::PrepareRefusalTests::test_a_self_merge_a_missing_work_and_another_librarys_work_are_refused`<br>`tests/pg/test_person_merge.py::RefusalTests::test_a_refused_merge_changes_nothing`<br>`tests/pg/test_tags.py::MergeTests::test_refusals_name_sqlites_messages` |
| Work merge answers | Each difference between the two Works has an answer; notes that the merge joins stay inside the note limit | `MERGE_CHOICE_REQUIRED` `MERGE_NOTE_TOO_LONG` | `backend/domain/works/merge.py` `_decide` | `tests/pg/test_work_merge.py::MergeWritesTests::test_a_merge_without_an_answer_for_each_difference_is_refused_and_changes_nothing`<br>`tests/pg/test_work_merge.py::MergeWritesTests::test_joined_notes_over_the_limit_are_refused_before_any_write` |
| Merge of linked records | A Work or Person merge does not join two Research Project link notes past the note limit | `MERGE_LINK_NOTE_TOO_LONG` | `backend/domain/projects/links.py` `long_note`; `backend/domain/works/merge.py` `merge`; `backend/domain/people/merge.py` `apply` | `tests/pg/test_projects.py::MergeTests::test_a_merge_that_would_join_notes_past_the_limit_is_refused` |
| Deletes of referenced records | A Folder with files or subfolders, a Person with roles on Works, a Position or an Argument that an Argument answers, and an Argument or a Concept that a Research Note names stay | `Folder is not empty` `Folder has subfolders` `Cannot delete person with linked works` `position_in_use` `argument_targeted` `argument_in_use` `concept_in_use` | `backend/domain/organization/folders.py` `delete`; `backend/domain/organization/folder_commands.py` `delete`; `backend/domain/people/person_commands.py` `delete_if_unlinked`; `backend/domain/research/positions.py` `delete` `remove`; `backend/domain/research/arguments.py` `delete` `remove`; `backend/domain/research/concepts.py` `delete` `remove` | `tests/pg/test_folders.py::DeleteTests::test_a_folder_with_files_or_subfolders_is_refused`<br>`tests/pg/test_people_facade.py::DeletionTests::test_a_person_with_roles_is_kept`<br>`tests/pg/test_arguments.py::PositionTests::test_a_targeted_position_refuses_its_delete_and_a_delete_moves_every_scope_on`<br>`tests/pg/test_arguments.py::ArgumentTests::test_an_answered_or_noted_argument_refuses_its_delete`<br>`tests/pg/test_concepts.py::DeleteTests::test_a_concept_a_research_note_names_is_refused` |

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
