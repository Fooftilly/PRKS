# Testing

PRKS uses layered tests. Contributors should run the cheapest test that proves a change while iterating, then use browser E2E for behaviors that truly require a real browser.

## Setup

Install runtime pins **and** development/test tooling before the fast suite. `python run_tests.py` preflights `openapi-core` and `hypothesis` (from `requirements-dev.txt`) even when Chromium/Playwright is not needed:

```bash
python3 -m venv .venv
./.venv/bin/python -m pip install -r requirements.txt -r requirements-dev.txt
# without pip in the venv: uv pip install --python ./.venv/bin/python -r requirements.txt -r requirements-dev.txt
```

A runtime-only install is enough to run the app, not enough to run the unit suite.

## Main runner

```bash
python run_tests.py
```

Runs the Python/API/structural/Node suite without Chromium.

The suite runs in one worker process per CPU, at most four. Each worker has its own `PRKS_STORAGE` directory. The workers take the slowest modules first, by `scripts/ci/unit_module_seconds.json`. `PRKS_UNIT_WORKERS=1` runs the suite in one process. Refresh the measures from several unit job logs: `cat job*.log | python scripts/ci/unit_workers.py --refresh`.

The Test Gate runs the PostgreSQL helper tests in four shards (`PRKS_PG_SHARD`, `scripts/ci/pg_test_shards.py`). In each shard, `scripts/ci/pg_workers.py` runs the shard's modules in one worker process per CPU, at most four (`PRKS_PG_WORKERS` sets the count). A whole module runs in one worker, so class and module fixtures keep their meaning. An idle worker takes the next module, slowest first. Each worker has its own harness run: its own owner role, migrated template and databases, and its own interaction evidence file. All workers use one PostgreSQL server, so a test MUST NOT read server-wide state: a `pg_locks` or `pg_stat_activity` query names the current database or a process id (`tests/test_pg_workers.py` checks this). The shard fails when a worker stops early, a module does not report, a module runs other tests than it holds, a test runs twice, a worker cannot drop its databases, or the server keeps a database or role of the run. Refresh the module seconds from the logs of all shards of several Test Gate runs: `cat run*/job*.log | python scripts/ci/pg_test_shards.py --refresh`.

```bash
python run_tests.py --e2e
```

Runs the full real-browser E2E gate against real PRKS server processes.

```bash
python run_tests.py --all
```

Runs the ordinary suite followed by E2E.

There is also an opt-in UX interaction tour:

```bash
python run_tests.py --ux-tour
```

## Failure output

A failing check MUST name what failed: the test or case, its seed or input when it is generated, and the tool version when the tool decides the result. A failure that cannot be reproduced from its output is a defect of the check.

## Property-based sync tests (#854)

The property tests are `tests/pg/test_tags_properties.py` and `tests/pg/test_works_metadata_properties.py`. The PostgreSQL job installs the runtime pins plus `openapi-core`, but not Hypothesis, so those sequences are enumerated exhaustively or replayed from named seeds rather than drawn by Hypothesis.

## Sync envelope fuzzing

`tests/test_sync_envelope_properties.py` fuzzes everything `POST /api/sync/operations` decides before it touches the ledger (`backend.sync.protocol.validate_operation`), with no database. It feeds arbitrary JSON, a deterministic sweep of awkward JSON shapes into every value of every seed, and Hypothesis mutations of real envelopes. The seeds in `tests/fixtures/sync_envelope_seeds.json` were recorded from the `tests/pg` sync suites, one per operation and payload shape; a test fails if any seed stops validating or an operation has none. For every input the answer must be a 400 with a known code (`INVALID_ENVELOPE`, `INVALID_BASE_REVISION`) or an operation PostgreSQL can store (no NUL, lone surrogate, NaN or infinity), and normalizing must be idempotent.

## Sync ledger outcomes

`tests/pg/test_sync_ledger.py` checks the ledger rules for every registered sync operation on PostgreSQL. `tests/pg/sync_ledger_cases.py` holds one case per operation. Each case MUST build an envelope that applies a change. It also builds one that applies no change and one that the family refuses, where the family has them: `MERGE_TAG` has no no-change answer, and `CREATE_PLAYLIST`, `DELETE_PLAYLIST`, `CREATE_PERSON`, `DELETE_PERSON_GROUP` and `CREATE_POSITION` have no refusal. A case declares the tables a change MAY write and the revision scope types the change advances. `REFUSALS` holds the status and code of each refusal. A new operation without a case fails the registry test. The outcome, precedence, device and claim tests snapshot the database around the sends they check and compare the row contents of every `prks` and `derived` table, revision values (a revision-0 row equals no row), ledger rows, and device rows by id and user. Malformed input, access refusals and unsatisfied dependencies change none of these. A refusal or a no-change answer adds one ledger row and changes nothing else. A change alters rows only in declared tables, advances each declared scope type by 1 and adds one ledger row. A replay answers the stored result at any epoch. A reused `op_id` answers `OP_ID_REUSE` for another request, another user or another Library. The test module docstring states the precedence `process_operation` keeps when two checks fail. Each `retry_constraints` race is replayed once, and the loser MUST run exactly twice.

`tests/pg/test_sync_field_revisions.py` sends one set of edits through the field handlers of Arguments, Concepts, Positions, Folders, Playlists and Person Groups. It checks future, current, stale and convergent bases, a missing entity, a result too large for the browser to store, and an edit that waits for another one. A refusal MUST change no entity and no revision. `tests/test_field_revisions.py` checks the shared decision without a database.

## Generated browser sync queue sequences (#1465)

`tests/browser/run_sync_queue_generated_selftest.js` generates operation sequences through the real browser queue (`local-store.js`), drain (`sync-runtime.js`) and ACK reconciliation (`offline-runtime.js`). The server is a test double that answers as `tests/pg/test_sync_ledger.py` pins the ledger. It covers Work and Folder Tag links, Folder fields, Playlist fields, Person Group fields, Position fields, Argument fields, the Work's Folder and Playlist, the Playlist order, and creating and deleting Folders and Playlists, and a Concept's definition and identity. A PR MAY add several families. Each family it adds MUST come with named regressions, and the PR MUST record a planted defect that each new check catches. A sequence mixes edits, drains, separate detail and projection reads, edits by another device, late ACK redelivery and edits whose local commit fails. A drain injects one fault: lost answer, duplicate delivery, 503, 503 with a protocol code in its body, unsatisfied dependency, 403, offline, reload during the request, owner gone, or failed cache writes.

After every step, each op_id the server receives MUST have been queued and not cancelled, every send of it after one that may have executed MUST carry the same envelope (so the ledger replays it and it takes effect at most once; only a 403 admission refusal or an unsatisfied dependency proves a send never ran), and the newest intent of every scope MUST stay queued until its own op_id is ledgered. No row stays `syncing` after a live owner drains. A row the server answered with 5xx MUST stay `pending`, whatever the body says. At the end the test heals faults, discards conflicts and drains. The queue MUST be empty, and every cached record read after the last remote change of its scope MUST equal the double or be gone.

The Playlist family drives the edit session as `components/playlists.js` does, in two tabs on one device. `pl_open` pins the edit base (`prksPinPlaylistEdit`). `pl_save` settles the pin (`prksSettlePinnedPlaylistBase`) and saves through `savePlaylistFields`, which calls `assertShownUnsentEdit` and `fieldWriteRevision`. A pin MUST NOT hold a revision for a field that no other device touched, unless an unsettled row would conflict. A refused save MUST leave the queue unchanged. A save MUST queue exactly the value the step typed, in the field it edited, and change no other scope. It MAY leave the field with no row only in three cases. One is a return to the pinned base that cancels, by its id, the unsent edit the form was opened on, while that edit is still queued. One is the acknowledged pinned value when nothing of the field is queued or pending. The last is a typed value that the server stores as the text the form showed, when nothing of the field was queued (`playlist_default_title_unchanged`: the form shows the default title, and the user types an empty title). A revert from a pinned edit that has since retired MUST queue. A save MAY replace an unsent edit its form never showed only when that edit has the text the form shows and the base the save measures from (`playlist_replace_same_edit_after_ack`). A queued row MUST be measured from the revision its form pinned. Only the ACK of the pinned unsent edit, matched by op id, MAY move that base to the revision the edit produced. A shown value that recurs at a later revision MUST NOT. A named drain MAY require a conflict (`conflict`). Each pair the cached edit base holds MUST be the canonical text the server held at that revision; an older pair is valid. A stamp MUST name the acknowledged write of that field that produced its revision. An edit base at the base pair of a write that a drain acknowledged and retired MUST move along it. The double stores the server's canonical text: Python `str.strip()`, with its own copy of Python's whitespace set, and the default title for an empty one. The ACK's edit base carries that text and the stamp of the operation that wrote it. The typed values include U+0085, which Python strips and JavaScript `trim()` keeps, and U+FEFF, which JavaScript strips and Python keeps, so a client that strips with `trim()` fails. The client strips with `frontend/js/python-text.js` (`prksPythonStrip`). `tests/test_frontend_python_text.py` checks it against `str.isspace()` for every code point. Its named cases start with `playlist_` or name the pin rule they found: `two_tab_pending_elsewhere`, `max_case_pin`, `settle_on_own_stamp_only`, `settle_skips_replacing_stamp`, `pin_python_whitespace` and `playlist_edit_base_after_final_ack`. A change to the typed values changes what each `choice` picks, so the named cases MUST be checked to pick the same values afterwards.

The Person Group family drives the editor in `components/people-groups.js`. `pg_open` shows the effective detail (`prksEffectivePersonGroupDetail`) and pins its base with `prksPinPersonGroupEditBase`, which `prksReadPersonGroupEditPin` calls when Edit opens. `pg_save` saves one field through `savePersonGroupEditor`, which trims the name with `trim()`, checks the pin with `pinnedEdits` and calls `savePersonGroupFields`. The pin, refusal, shown-base and edit-base rules of the Playlist family apply to it too. The double strips both fields as `group_rules.canonical_wire` does, and `read` seeds a People row whose chip carries the Group name. The expected value is the typed value, with the name trimmed by `trim()`. A name that trims to the shown name MUST leave the queue unchanged. Its named cases start with `group_`.

The Position family saves through the `api.js` wrapper `updatePosition`, which the selftest evaluates from the shipped source (`tests/browser/lib/top_level_function.js`). It has no edit session: the wrapper reads its base when it saves. `ps_save` MAY first read the server (`online`), and an `edit` of a Position scope saves offline. Online, `prksAcknowledgedPositionBase` reads the revisions, the record and the revisions again, and keeps the pair in `position-edit-base`. Offline, the base is that pair where the cached detail shows it, and a field the detail does not show has no base: the Save refuses it as changed elsewhere. The base MUST be a pair the server held together, and the row MUST be measured from it. With no unsent edit of the field, the base MUST hold what the cached detail shows. A save MUST queue the typed value. It MAY leave no row only when it returns to the base and cancels the unsent edit of the field. The double stores a name as Python's `" ".join(name.split())` and a description as typed, and `read` seeds the detail, the catalogue, the state projection and a Graph node labelled with the name. The edit-base checks of the Playlist family apply to it too. The client splits with `prksPythonWords` (`python-text.js`), which `tests/test_frontend_python_text.py` checks for every code point. Its named cases start with `position_`.

The Argument family saves `name`, `kind` and `main_text` through the editor's `prksCommitArgumentEditorDraft`, which saves the whole draft: every field and both lists, as the form shows them. Unlike the Position wrapper, it has an edit session. The form is built from the cached detail first. Then Edit prepares a session on that form (`prksPrepareArgumentEdit`), which reads the base when Edit opens, and the Save commits against that session. Each changed unit is measured from the session's base, or, when that base does not prove what the form shows or the Edit-time read failed, from a pair read at Save (`measuredUnits`). A unit that no pair proves is refused. `as_save` builds the form, MAY read the server before Edit prepares the session (`online`), prepares the session, and then saves offline. `as_prepare` opens the editor while connected, which reads the base pair into `argument-edit-base`. An `edit` of an Argument scope prepares a session and saves offline. The base MUST be a pair the server held together, and the row MUST be measured from it. With no unsent edit of the field, the base MUST hold what the form shows. A save MUST queue the typed value, and MAY leave no row only when it returns to the base and cancels the unsent edit of the field. The double stores a name as a Position name, a kind stripped, and a body as typed. `read` seeds the detail, the state projection and a Graph node labelled with the name. A field ACK writes `argument-state`, `argument-edit-base`, the detail and, for a name, the Graph label; a `cache_kind_fails` case fails each one. The source and target lists are a later family. Its named cases start with `argument_`.

The membership families save through the shipped callers: `prksFileWorkInFolder` (`api.js`), `prksSetWorkPlaylist` and `reorderPlaylist` (`components/playlists.js`), `createFolder`, `deleteFolderCanonical`, `createPlaylist` and `deletePlaylistCanonical`. W-1 is filed in a Folder and listed in a Playlist; W-2 and W-3 are the other members of PL-1, so a drag moves something. The double moves a video as `playlists._move` does: both orders advance. A filing MUST be measured from a pair the server held (its Folder or Playlist at that revision), and MUST queue the chosen target or no row when the target is that base. A drag (`po_save` online, an `edit` of `order:PL-1` offline) MUST be measured from an order the server held at that revision, and MUST queue the dragged order. A delete MAY cancel only never-sent rows that name its record, and MUST NOT change any other row. At the end, as for every family, a cached row MAY be gone, and a kept row is compared only when it was read after the last remote change of its scope. A membership ACK MAY evict PL-1's detail and state instead of rewriting them. A kept Work MUST show its Folder and Playlist with their titles, and a kept order and order revision of PL-1 MUST equal the double. The indexes MUST list exactly the Folders and Playlists the double holds. A kept order pair is checked against the server's history, not its latest order: it MUST be the order the server held at that pair's revision. An order pair at the base of a reorder that a drain acknowledged and retired MUST NOT stay behind it. A late ACK of a creation is never replayed after its record's deletion was acknowledged: `DELETE` waits for a `CREATE` that is not settled, and a retired one is not reconciled again. A prerequisite whose dependent was discarded or replaced stays `acknowledged` until the next page's startup retires it, so convergence replaces the owner once when only such rows remain. The page's offline runtime runs the domain sweeps that reconcilers start, on the device's cache. Named cases with `_kind_fails` fail one cache kind of an ACK and MUST keep the row queued (#1509).

The Concept family drives the definition and the identity (the name and the alias set) through sessions that pin their base when they open, in two tabs on one device. `cd_open` opens the Definition editor (`prksBeginConceptDefinitionEdit`), and `cd_save` saves through `updateConcept` with that session. `ca_open` opens an identity session (`prksBeginConceptAliasesEdit`), which both the alias editor and the Rename prompt open on. `ca_save` saves an alias set through `putConceptAliases`, and `cn_save` saves a rename through `updateConcept` with the session as `identityEdit`. An `edit` of a Concept scope opens a session offline and saves at once. A Save MUST be measured from the base its session opened on, or from a newer acknowledged base that holds what the session showed. It MUST queue the typed half with the other half the session showed, and MUST NOT replace an unsent edit the session never saw. The double stores a definition as typed. It decides an identity as `concepts.set_identity` does: a stale base always conflicts, and a rename keeps the old name as an alias. `read` seeds the detail, the catalogue, the `concept-state` projection (each value with its revision), a Graph node labelled with the name, and a child Concept whose detail names this one as its parent. An ACK older than the revision `concept-state` holds touches nothing. Otherwise a definition ACK reconciles `concept-state`, the catalogue and the detail, and an identity ACK reconciles `concept-state`, the catalogue and the detail, then, only when it says `changed`, drops the other cached Concept details (the child's among them) and corrects the Graph label. A catalogue or detail that already holds the acknowledged value is kept without a write, and one whose read cannot be ordered against the operation is dropped instead of patched. A `cache_kind_fails` case fails each of these writes. Its named cases start with `concept_` and `identity_`.

`PRKS_QUEUE_SEED` and `PRKS_QUEUE_RUNS` (default 300) choose the sequences. A failure prints the shrunk sequence. Add it to `REGRESSIONS` with a link to its finding. `tests/test_frontend_sync_queue_generated.py` runs it in the unit gate.

A failed cache write MUST keep the row queued (#1509). Each family's sequences MUST reach its projection writes with a `cache_fails` drain, which fails every cache write, and a `cache_kind_fails` drain, which fails the writes of one cache kind or list (`CACHE_KINDS`) while the others commit. A family's cache kinds MUST be in `CACHE_KINDS`. The double answers as the server does where a reconciler depends on it: a Folder rename names its member Work, which `read` seeds with the Folder title. `tag_detail_write_fails` fails only the Work detail write of a Tag ACK. A named step MAY pin the rows it leaves queued (`queued`). `tests/browser/lib/fake_indexeddb.js` stores and returns structured clones, as IndexedDB does, so a value a reconciler changes in place stays unwritten when its write fails. `tests/browser/run_ack_projection_write_selftest.js` fails each required write of every reconciler once, one cache kind at a time: the reconciler MUST return false, a stale value it could not delete MUST NOT be served offline, and the replay MUST retire the row once the cache heals.

The families here never consume a refusal, so a refused prerequisite whose dependent walk fails is not reachable from these sequences. `tests/browser/run_operation_dependency_selftest.js` covers it with `CREATE_PERSON`.

## Generated editor event orders (#1517)

Four Vitest files drive the real editor code through seeded, bounded event orders: `frontend-app/src/features/work/research-notes-orders.test.ts` (Research Notes), `work/metadata-orders.test.ts` (Work Edit Metadata), `people/profile-orders.test.ts` (Person profile) and `processing-queue/queue-orders.test.ts` (Processing card). Each file holds its family's tables. A status table says what each status text claims and the evidence it needs. An exit table says how each way of leaving (in-app navigation, reload or tab close, panel Done, Import) MUST treat unsaved edits: the prompts it shows, its answer and the draft it leaves are checked separately. A reload, and the panel Done, replace what is shown, so they are events checked against their exit rule; a reload passes when it warns or when the reopened form keeps the draft. An event table says when each event may happen and which column of the issue it covers (autosave, dirty, acknowledged, reload, owner replacement, cancel, conflict). A family without a column says why. Every order checks the tables after every step. A generated order picks only events that are possible at that step.

Research Notes orders also mix delayed saves and reads, failed sends, conflicts, leave and return, a same-Work refresh, a reload and a tab close, against the real recovery runtime on the fake IndexedDB. A reload or tab close only dispatches the page's own `pagehide`, which the recovery writers listen to. In some orders the newest recovery write is still in flight then; in others IndexedDB has already refused it. At the end every save completes, and the server MUST hold the newest edit unless the user still has a decision to make. An order that reaches the accepted stale-lineage restore stops at that reload, so it never reaches those end checks.

An open defect is a `gap` on its table row: generated orders accept what master shows, and the defect's own named sequence (`knownDefect`) checks without the gap. It MUST fail with that defect's exact message, so an unrelated error still fails the test. When the fix lands, the sequence passes, the test fails, and the `gap` and `knownDefect` go.

## Research markup differential

`tests/test_research_markup_differential.py` fuzzes the two research-markup parsers against each other: `backend/domain/research/research_markup.py` (the research index and graph) and `frontend/js/research-links.js` (the preview), run in one Node process through `tests/browser/research_markup_oracle.js`. Notes drawn from markers, code fences, escapes, percent-encodings and both languages' whitespace must give the same references at the same code-point offsets, with the same names and labels, and the preview's Concept key must group names exactly as `normalize_concept_key` (`prks.identity_key`) does, checked on every assigned code point.

## PDF Range header fuzzing

`tests/test_byte_range_properties.py` fuzzes the PDF `Range` header parser (`backend.web.byte_range.parse_byte_range`), which every Work and Processing PDF route reads before streaming. It never raises; a 206 is one range inside the file, and a single well-formed range answers exactly the slice it names or 416; another unit, signs, non-ASCII digits, `last < first` or several ranges are ignored and the whole file is sent (RFC 9110 §14). `tests/test_frontend_service_worker.py` checks that the service worker answers offline Range reads of a cached PDF the same way.

## Hypothesis profiles

Three Hypothesis profiles live in `tests/hypothesis_profiles.py`, selected by `PRKS_HYPOTHESIS_PROFILE`:

- `pr` (default, the Unit / API / contract gate): `derandomize=True`, so every run draws the same inputs and a red pull request is caused by that pull request. About 2 seconds.
- `nightly` ([advisory workflow](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/hypothesis-nightly.yml), daily and on manual dispatch, never on pull requests): random seeds and 5,000 examples per property. Not a required check.
- `mutation` (only `scripts/ci/mutation_testing.py`): derandomized with 100 examples, since every mutant reruns the properties.

```bash
./.venv/bin/python -m unittest tests.test_sync_envelope_properties tests.test_byte_range_properties tests.test_research_markup_differential -v
PRKS_HYPOTHESIS_PROFILE=nightly ./.venv/bin/python -m unittest tests.test_sync_envelope_properties tests.test_byte_range_properties tests.test_research_markup_differential -v
```

When the nightly run fails, it prints the shrunk input and a `@reproduce_failure` blob. Fix the bug, add the input as an `@example(...)` on the property, and add a PostgreSQL regression in `tests/pg` when the input reached the database. Never relax a property or retry to get green. When a family changes its payload shape, regenerate the seed for it from the `tests/pg` sync suite rather than editing it by hand.

## Mutation testing (#651 B2)

`scripts/ci/mutation_testing.py` runs [mutmut](https://github.com/boxed/mutmut) on a few pure modules. mutmut changes one small piece of a module at a time (a comparison, a constant, a boolean operator) and reruns that module's unit tests. A mutant the tests still pass on has **survived**: a behaviour change no test notices. Each target in `TARGETS` names the modules to mutate and the database-free tests that cover them: `text-identity`, `sync-envelope` (`backend/sync/envelope.py`), `research-markup`, `byte-range` (the PDF `Range` header parser, `backend/web/byte_range.py`), `pdf-byte-mentions` (the `[[label]]` scan over stored PDF bytes), `entity-ids` (the id generator and parser), `tag-color` (the Tag color grammar) and `docs-only-ci` (the docs-only classifier, Markdown validator and wiki link rules).

[StrykerJS](https://stryker-mutator.io/) does the same for TypeScript in `frontend-app`, through the Vitest runner. Its targets start with `ts-`: `ts-sync-reconcile` (`src/sync/reconcile.ts`, the ACK and edit-base rules), `ts-note-save` (`src/lifecycle/note-save.ts`, the note editor save state), `ts-search-codec` (the Search / Saved View query codec) and `ts-workspace` (the workspace tree and transitions). Stryker mutates the workspace copy in place, because the tests read `frontend/` files its own sandbox would not copy. Run `npm ci --prefix frontend-app` first: the workspace links the checkout's `node_modules`. Survivors are named by `file:line`, and each mutant's diff is in `frontend-app/reports/mutation/mutation.json` of a `--keep` workspace. `PRKS_STRYKER=1` skips the two `reconcile.property.test.ts` checks that read `reconcile.ts` as text, because Stryker's instrumented copy is not production source.

The [advisory workflow](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/mutation-testing.yml) runs every target weekly, on manual dispatch, and on pull requests that change the mutation setup. A pull request that changes only the dependency manifests (`requirements.txt`, `requirements-dev.txt`, `frontend-app/package.json`, `frontend-app/package-lock.json`) runs the targets only when Dependabot opens it: other pull requests change them for their own dependencies, and the weekly run covers them. The job summary gives counts and the functions with survivors. Survivors never fail the job; only an incomplete run does. The run copies the tracked files into a temporary workspace and writes mutmut's `[mutmut]` section there, so the checkout is never changed. The tests of `research-markup` and `ts-sync-reconcile` also load files that Git ignores and the frontend build writes. These targets set `frontend_build`: the run checks the build, refuses a missing or stale one, and copies only the declared [build outputs](https://github.com/Fooftilly/PRKS/blob/master/docs/frontend-build-outputs.md). Run `python scripts/build_frontend.py` first.

```bash
python scripts/ci/install_pinned_python.py mutation
python scripts/ci/mutation_testing.py run docs-only-ci --keep /tmp/prks-mutation
python scripts/ci/mutation_testing.py show docs-only-ci scripts.ci.wiki_links.x_map_prose__mutmut_11 --workspace /tmp/prks-mutation
```

### Planted PostgreSQL defects (#1512)

mutmut and Stryker run without a database, so authorization, the Library scope, Library isolation, the Asset lifecycle and backup get no mutation signal from them. The third runner, `pg-planted`, applies the hand-written defects in `scripts/ci/planted_defects.py`. Each defect names one file, the exact text it replaces, the replacement and one test module. The runner copies the checkout's files into a temporary directory and commits them there as a git repository. It makes one copy per worker (`--max-children`, default one per CPU). Each worker changes only its own copy, one defect at a time, with its own bytecode cache. Each test run makes its own harness run, so its databases and role are its own too:

1. It checks that each defect's text occurs exactly once and that the changed file compiles.
2. It runs each test module once unmutated (the baseline). The workers run the baselines in parallel, then the defects.
3. For each defect, it writes the change, runs the module with fail-fast against `PRKS_TEST_DATABASE_URL` (each run migrates its own template database), restores the file and checks that `git status` did not change.

Each defect gets one outcome: `killed_assertion`, `killed_error`, `survived`, `infrastructure`, `timeout`, `invalid_not_applied`, `invalid_syntax` or `baseline_failed`. Only `killed_*` and `survived` are results. Any other outcome fails the run, so a defect whose text no longer matches the code fails it too: update its text in `planted_defects.py`. A defect that no test can kill records the reason in `equivalent`. The report lists it apart, and it does not count as a survivor.

The weekly run (a 4-week trial) runs the `high-risk` set as one more matrix leg, with a PostgreSQL service. A manual dispatch runs every defect. The report issue keeps one comment per set, with the job time.

```bash
PRKS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres \
  python scripts/ci/mutation_testing.py run pg-planted --set all
```

Use a disposable server only. The real checkout never holds a defect. SIGTERM (a job timeout or a cancellation) stops the test process group and removes the copy. SIGKILL cannot be caught, so it can leave the test processes and the temporary copy behind, but never a defect in the checkout.

For each survivor, read the diff first. If it can change behaviour, add an assertion that fails on it. Some survivors are equivalent (they cannot change behaviour, such as `fence = None` for `fence = ""` in a truthiness test): leave those, or delete the redundant code that made them possible. `no_tests` mutants are in functions the selected tests never call, such as the ledger code in `backend/sync/protocol.py`, which needs PostgreSQL. A test that runs a module as a subprocess cannot judge a mutant, because mutmut's switch between mutants only works in-process; a target lists such tests under `deselect`.

## Deployment validation

[`deployment-validation.yml`](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/deployment-validation.yml) starts on every pull request to `master`. Its required check is **Deployment validation gate**.

- **Deployment scope** runs [`scripts/ci/deploy_scope.py`](https://github.com/Fooftilly/PRKS/blob/master/scripts/ci/deploy_scope.py) from the pull request's base commit, so a pull request cannot narrow its own scope. A change is in scope when an old or new path is a source that the Dockerfile copies into an image stage or bind-mounts into a `RUN` step, or a deployment file (Dockerfile, `.dockerignore`, `Dockerfile.dockerignore`, Compose file, `docker/`, entry points, the harness and the classifier). A renamed file counts at both paths.
- Every doubt runs both jobs: a base without the classifier, an empty or unreadable diff, an unknown diff status, a missing Dockerfile, or a copy source it cannot bound (`.`, a glob, a variable, a URL).
- **Docker runtime startup and API smoke** builds the production image and checks first-run setup, sign-in, the works API and the served bundles byte for byte.
- **PostgreSQL Compose acceptance** runs the Compose stack through `scripts/ci/test_postgres_compose.sh`.
- **Deployment validation gate** passes only when the scope job succeeded and both jobs passed, or when the scope proved the change out of scope and both jobs skipped. A failed, cancelled or missing job fails it.

Master CI runs deployment validation every night after merges.

## Master CI after merges

Pull requests pass the full gates before they merge, so a merge does not rerun them on `master`. Instead, [`master-ci.yml`](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/master-ci.yml) runs every night at 01:23 (Europe/Podgorica time). One job ([`scripts/ci/master_ci.py --all`](https://github.com/Fooftilly/PRKS/blob/master/scripts/ci/master_ci.py)) reads master's current head once. For each of the PRKS Full E2E Gate, PRKS Test Gate, Fast Static Analysis, CodeQL, zizmor, SonarCloud, the classic distribution gate and deployment validation, it looks at the last run of that workflow that master CI started:

- If that run tested an older commit, or there is no such run, the job starts the workflow on `master`.
- If that run tested the current head and passed, the job does nothing for it, so a night with no merges costs one short job.
- If that run tested the current head and is still running, the job waits for it.
- If that run tested the current head and failed, timed out or was cancelled, the job starts the workflow again.

The job starts every run first, then waits for all of them, and fails when one fails. A failed night opens the issue "Scheduled check failing: Master CI after merges", which lists each workflow that did not pass in that run, with its run or the reason it could not start. The job records them as error annotations, and the report reads them back. Fast Static Analysis gets the commit of its last passing master CI run as `diff_base` (or, before any run has passed, the first commit it checked), so a failed night is checked again from the same base and its diff-aware guards see everything merged since. A person's own manual dispatch never counts as master CI's run (a person re-running one of master CI's runs does). To check `master` sooner, run "Master CI after merges" by hand from the Actions page.

## Integration freshness

Branch protection does not require a branch to contain master's tip. Parallel work merges often, and a forced update of every branch would rerun the full gates for unrelated merges. Instead, [`integration-freshness.yml`](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/integration-freshness.yml) sets the commit status **Integration freshness** on each open pull request to `master` ([`scripts/ci/integration_freshness.py`](https://github.com/Fooftilly/PRKS/blob/master/scripts/ci/integration_freshness.py)).

A pull request's checks ran on GitHub's merge of its head into master. The first parent of that merge is the tested master. The run of the pull request event (opened, reopened, synchronize) reads it from the merge, and the status records it for later runs. Without that evidence the status uses `pull_request.base.sha`, which is never newer. When master has moved since, the status compares master's newer changes with the pull request's own changes, renamed paths at both names. Master's changes are every path that a first-parent step of master changed since the tested master, also a path that a later step reverted. An import counts every file that its path can resolve to, so a path that master removed meanwhile never hides the file that the import resolves to now. So a newer tested master never compares more paths, and a pass from an older tested master also holds from a newer one. A tested master that is not on master's first-parent history sets `error`. It fails, and names the path, when:

- one side changes a shared path and the other side changes a file that the shared path can affect: runtime dependencies and Python files, development dependencies and Python tests, the frontend manifests and build configuration and frontend files, the database schema and API contract and backend, test and frontend files, the deployment files, `prks_app.py` and the Compose checks (`scripts/ci/test_postgres_compose.sh`, `scripts/ci/test_proxy_compose.sh`, `scripts/ci/proxy_check.py`) and any code, the test harness that the required gates run (`run_tests.py`, `tests/conftest.py`, `scripts/test-postgres`, the docs-only and Python setup scripts, and the E2E runner, selection policy, sharding and fixtures under `tests/e2e/`) and any code, the shared frontend core that the E2E selection policy runs in full (`shared-frontend-core` in `tests/e2e/policy.py`, such as `frontend/index.html`, `frontend/sw.source.js` and `frontend/js/app.js`) and frontend files, and the workflows of required checks, with their local actions under `.github/actions/`, or the scripts that choose the CodeQL languages (`scripts/ci/codeql_scope.py` and its imports), and any change;
- both sides change the same product module (three folder levels under `backend/`, `frontend/`, `frontend-app/` and `tools/`, four under `backend/domain/` and `frontend-app/src/features/`), or the same file elsewhere;
- a changed file on one side imports, directly, a file changed on the other side (Python imports with the initializer of each parent package, and relative script imports).

Markdown that no code reads never counts. A file that cannot be read or parsed, or a failed comparison, sets `error`. A failure means: update the branch and let the checks run again. Unrelated master changes keep the status green.

Lint configuration is not a shared path; master CI runs every gate on the merged tree each night. Before a release, the release candidate passes full validation on its exact commit.

All runs that write share one queue, so two runs never write a status out of order. Each run checks every open pull request and skips a head whose status already names the same tested base, master commit and classifier revision. A newer run can replace a run that waits in the queue, and that run's event carries the tested merge. So the job **Record the tested master** runs first, outside the queue: it writes a `pending` status whose stamp names the tested master (` [base..base/revision]`). It never writes over a stamp that names the same or a newer tested master. A `pending` status never lets a merge through, and the next check always judges it again. The check takes the newer of the event's tested master and the one in the head's last status. After it writes a verdict, it reads the head's status history (statuses are kept in order, never replaced). When a stamp there names a newer tested master than the verdict (a record written before that read, or an earlier verdict that an older record wrote over), the check judges again with that master and writes again. The skip compares only with the head's live status, never with a stamp from its history. A run can stop after its write and before that read (a rate limit, a cancellation). So before it skips a head, the check reads the history once, and a newer tested master there is judged again. This keeps each stamp on the newest tested master. A success needs no repair: it also holds from the newer tested master, so a run that stops before the read never leaves a false success. When that read fails, the head gets `error` and the check goes on with the next pull request. A record written after that read is the newest status, so the next run finds it. Runs start on pull request events, on master pushes and every hour. A pull request from a fork gets its status from the next run, at most one hour later.

On the 324 merges from 2026-11-10 to 2026-12-03, 177 were tested on the master they merged into, 50 had only unrelated master changes, and 97 would have needed an update.

### Candidate classifier (shadow mode)

[`scripts/ci/freshness_policy.py`](https://github.com/Fooftilly/PRKS/blob/master/scripts/ci/freshness_policy.py) is a second classifier. It MUST NOT set the status. The check job writes what each verdict compared (head, tested base, master tip, verdict) to the artifact **freshness-judged** and runs no candidate code. The job **Shadow freshness classifier** runs after it, outside the queue, with read-only permissions: it installs PyYAML, judges the same inputs with git alone, and writes one line per pull request to the job log, a table to the job summary, and the artifact **integration-freshness-shadow** (JSON lines, kept 30 days). Its setup, time and failures cannot delay or change a status.

The candidate reads master's tip once per tip with `git cat-file`, inside a 96 MiB read budget. It reads both versions of each changed file with git, inside a 64 MiB budget. It reads the sizes first, so it never reads contents past a budget. A larger comparison is `error`. More than 3,000 changed files in the pull request is also `error`, before any content is read. Master's changes have no file count limit. The candidate makes no GitHub API request.

The candidate ignores a change that is proven inert:

- the metadata keys of an npm manifest (`description`, `author`, `keywords` and similar) and the same fields in the lockfile root;
- comments and blank lines in a requirements file;
- a workflow or local action whose YAML nodes are equal, tag and source scalar included (`1`, `true`, `1.0` and `yes` all differ). A file deeper than 200 levels or larger than 100,000 nodes with its aliases expanded is never inert.

A change to a gate workflow that only touches its trailing reporting steps is not inert, but it is not evidence of that gate. Such steps are at the end of a job, continue on error, have an `id` that nothing reads (`steps.ID` or `steps['ID']`; a computed `steps[...]` index keeps every step), and upload no artifact this workflow downloads. The same-file and other rules still apply to the workflow.

A rename is a change even when the text stays the same: a file that named the old path now names a missing file. The old text is read as the file at its old path. Every rule and the search for data readers check both names of a rename, each by its own kind, so a shared input, gate harness or data file that is renamed away still relates. A gate's harness is also walked with the paths that only the changes know, so a deleted or renamed harness file keeps its gate.

It then relates the two sides with these rules, and lists every reason:

- **Evidence.** A required gate workflow, a local action that it uses, or a script that its steps run relates to every file whose evidence that gate gives: any file (Test Gate, Static analysis, CodeQL), the files that the E2E selection policy does not skip (E2E Gate), the image sources and deployment files (Deployment validation; the sources of master's Dockerfile and of both versions of a changed Dockerfile), or `.github/` (actionlint). A step that runs a package script (`npm run NAME`, `npm test`, with `--prefix` or `working-directory`) also runs the files that the script, its `pre` and `post` scripts and the scripts that it runs in turn name in that package. `npm ci` without `--ignore-scripts` runs the install lifecycle scripts (`preinstall` to `postprepare`, `prepublish` too). The frontend build (`scripts/build_frontend.py`) runs the commands of `run_island_build`. A build or check program outside the product also runs the programs and shell scripts that it names, from the root, its folder or its npm root (`build.mjs` starts each `build-*.mjs` as a child process). A program in an npm root also loads that root's `NAME.config.js` (or `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`) files and `tsconfig.json`: Vite, Vitest, ESLint and `tsc` find them without a name. A TypeScript config that a step or script names (`tsc -p tsconfig.classic-sync.json`) is harness too, with the configs that it extends. The files that a config checks relate through the dependency rule. A manifest change that gives any of those scripts another command, adds or removes one, or moves the manifest, relates to everything the gate gives evidence of. Those trailing reporting steps are not evidence, and neither are their scripts. Test programs (`test_*`, self-tests) and the product files are not harness: they relate through the dependency rule.
- **Shared scope.** Runtime pins relate to Python and image sources. Development pins relate to Python tests and scripts. An npm root's toolchain relates to that root and the built frontend. The database schema relates to Python. The E2E policy's `shared-frontend-core` paths relate to the frontend and E2E files; its `vue-frontend` and `frontend-build` paths relate to `frontend-app/` and the built frontend with its tests.
- **Same file**, renames at both names.
- **Functional module.** One `backend/domain/<package>`, one `frontend-app/src/features/<name>`, or one browser feature of the E2E selection policy.
- **Dependency.** A changed file on one side reaches a changed file on the other side through transitive imports: Python (also `importlib.import_module` with a literal), JS, TS, TSX, JSX, Vue and `require` (a root-relative URL such as `/js/x.js` names a file under `frontend/`, the served web root); package names from each npm root's manifest; build outputs that are not in Git, mapped to their sources by the frontend build; classic-script globals and `prks…` events; `/api/<family>` literals to the route family (inline or through a module-level path constant of the controller) and its API contract module; paths that shell scripts and pages name; and the files that a TypeScript config checks (`files`, `extends`, and `include` globs, which also match files that the pull request adds). A parent package initializer, an API route family, a file that a workflow names, and a data file that code names (in a string, not in a comment or docstring) end the walk. A file name that more than one file has is not a reference. The import chain in a reason uses only the edges that continue the walk. An unchanged file whose text names a file or npm package that only the changes know (a deleted module, a removed package) is read again with those names, so a removal still reaches its importers (also an API contract that a reached controller imports). A global, event or API route family that only one version of a changed file defines, names or serves (a deleted provider, a dropped event, a moved route) still relates that file to the files that use it.
- **Fallback.** A file whose dependencies cannot be listed (a dynamic import, an unresolved specifier, a test loader, a data file that no code names) relates to the other side's changes in its folder (for a root-level file, the other root-level files).

The status description has room for about 140 characters: `Update branch (N): <first reasons>; +K more`. The job summary table shortens them the same way, to 400 characters. The job log and the artifact list all reasons, each with one import chain.

**Tested base.** See the queue and the job **Record the tested master** above. A re-run of the gates on the same head does not change the tested base: the merge commit of the event stays the evidence.

**Replay.** [`scripts/ci/freshness_replay.py`](https://github.com/Fooftilly/PRKS/blob/master/scripts/ci/freshness_replay.py) runs both classifiers on historical decisions with git only. On 2026-12-09:

| Corpus | Compared | Legacy blocks | Candidate blocks | Candidate only | Legacy only |
|---|---|---|---|---|---|
| 396 recorded status decisions, 2026-12-03 to 2026-12-09 | 396 | 359 | 383 | 24 | 0 |
| 337 merges, 2026-11-10 to 2026-12-03 (188 tested on their merge master) | 149 | 108 | 131 | 23 | 0 |

The candidate blocks more, not less. Master moved by 117 files on average between a tested base and the tip, and most windows contain a gate workflow or harness change. In 73 of 359 decisions where both block, the path that the legacy status named does not relate to the pull request (most often an API contract module that the pull request does not import). No Master CI failure in the window came from a missed integration: the failures were a cancelled run, a SonarCloud setup failure, a rate limit and known E2E flakes. The candidate's median time is 2.8 s per pull request (maximum 25 s, 4 workers on 4 CPUs), against 0.02 s. The verdicts are the same as in the first replay.

**Rollout.** The candidate MAY become the status only after Nikola approves it, and only after at least two weeks of shadow artifacts show: no candidate `error`, no pull request that the candidate passes and the legacy blocks for a reason that a reviewer confirms, and a candidate median time under 5 s. Before it sets the status, the candidate MUST compare the same first-parent master paths as the legacy status and resolve each import to every matching file, so a pass from an older tested base still holds from a newer one. Rollback: the status keeps the legacy `judge` until that change, and a revert of the change restores it.

**Limits.** The dependency rule is file-level: an import makes a file depend on all of the imported file. Reflection, string-built paths, and Markdown that a link checker finds by glob are not seen; the fallback and evidence rules cover them broadly. A harness change relates to the whole gate, not to the job that runs it.

## Review-aware CI

While a pull request has an unresolved review thread, the unit, PostgreSQL, browser E2E, deployment and packaged tests can wait. The required checks of the unit, PostgreSQL, E2E and deployment tests fail until they run. The classic packaged tests have no required check: they show as skipped. Static checks always run. Once every thread is resolved, a default-branch workflow re-runs the held jobs. A reply or review starts it at once; otherwise a 15-minute schedule is the backstop, and GitHub can start that schedule late. To run held tests at once, re-run the failed jobs. The repository variable `PRKS_REVIEW_AWARE_CI` switches it (`off`, `observe`, `enforce`). Rules, override, rollout and rollback: [`docs/review-aware-ci.md`](https://github.com/Fooftilly/PRKS/blob/master/docs/review-aware-ci.md).

## Browser tests after the Test Gate

On the first attempt of a pull request run, the shards of the PRKS Full E2E Gate start only after the PRKS Test Gate run of the same commit ends. A commit whose Test Gate tests fail, or that a newer push replaces first, then uses no E2E shard. One small job, `Wait for Test Gate` ([`scripts/ci/test_gate_wait.py`](https://github.com/Fooftilly/PRKS/blob/master/scripts/ci/test_gate_wait.py), read from the base commit), waits. The plan and the frontend build do not wait.

- When Test Gate passes, the shards start.
- When a unit or PostgreSQL test step of Test Gate fails, no shard starts and the required `Full E2E gate` check fails. Push a fix. When the Test Gate failure was a flake, re-run its failed jobs, and then re-run the failed jobs of the E2E run.
- In every other case (Test Gate cancelled, deferred by review threads, failed only in setup, or missing, a refused GitHub API request, or no result after 25 minutes), the shards run. After a network or server error, the job asks again one minute later.
- A re-run and a manual run do not wait.

To use fewer runner minutes, push the fixes of one review round together. Each push starts every gate again and cancels the run before it.

## Scheduled results as issues

Scheduled runs report to issues, so nobody has to read the Actions page ([`scripts/ci/scheduled_report.py`](https://github.com/Fooftilly/PRKS/blob/master/scripts/ci/scheduled_report.py)).

- **Failures.** [`scheduled-report.yml`](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/scheduled-report.yml) watches the scheduled runs of the PRKS Test Gate (nightly unit repeat), master CI after merges, nightly property fuzzing, mutation testing and the weekly Firefox/WebKit smoke, among others. A failed run opens the issue "Scheduled check failing: &lt;workflow&gt;" (label `scheduled-check`) with the run link and failed jobs. A repeat failure comments on that issue, the next passing run closes it, and a later failure reopens it. Cancelled runs report nothing.
- **Mutation survivors.** The weekly mutation run keeps one comment per target on the standing issue "Mutation testing report" (label `mutation-report`), edited in place, which sends no notification. A new comment, which does notify, appears only when a target has more survivors than its last report. The matrix jobs hold no issue token: each hands its result to one report job that never runs for a pull request, and pull requests run a dry check of that hand-over instead.
- **CI cost and advisory findings.** Every Monday the `ci-report` job of `scheduled-report.yml` edits one comment on the standing issue "CI cost and failure report" (label `ci-report`). It counts the last seven days of runs of each gate workflow, pull requests included, by class (passed, superseded, deferred, unread, cancelled, infrastructure, flaky, regression, failed, other) and estimates job-minutes from job start and end times. A superseded run (cancelled because a newer run started in its concurrency group) is the expected cost of fast feedback and never counts as a failure. A regression is a failure of this repository's own master, never a pull request from a branch named `master`. It also reads the summary artifact of the newest master run of each advisory scan (Grype, both Schemathesis scans, axe, visual, Knip, Import Linter) and names each scan clean, failed, missing, stale or incomplete, with its job-minutes. Each finding is a fingerprint (tool, rule, location), marked new, persistent or resolved against the state that the comment keeps. A new comment, which notifies, appears only for a new finding or a gate that newly fails on master. It carries a marker of its change (the new fingerprints and failing gates) and of the last report that landed, so a rerun after a failed edit does not post it again, while a finding that comes back later notifies again. A Schemathesis scan that failed before it tested the API (a bad CLI option, a schema that did not load) is incomplete, never a finding. A workflow whose week reaches the 1,000-run search cap shows its totals as incomplete. If one scan's state would not fit in the comment, that scan's row says its lifecycle is unavailable and its next report takes a fresh baseline, so nothing left out counts as resolved. The Grype and Schemathesis details stay out of the public issue: their fingerprints are HMACs keyed with the repository secret `CI_REPORT_KEY`, and the comment shows only their counts. Without the secret, those scans keep counts and no state. The comment stores a short, non-secret version of the key. The first report with a key, and the first after the key changes, takes a fresh baseline of these scans and sends no notice for them. Preview with `python scripts/ci/scheduled_report.py ci --run-id 0 --dry-run` (needs `GITHUB_TOKEN` and `GITHUB_REPOSITORY`; writes nothing).
- **Weekly advisory scans.** The Monday night run of master CI after merges also starts the Grype, Schemathesis, axe and visual scans on master (`master_ci.py --weekly`), so the Monday report reads fresh results. They stay advisory: the job does not wait for them or fail on a finding, and their pull request triggers are unchanged. Static analysis, which holds Knip and Import Linter, runs again on a quiet master once its last pass is five days old.

A new scheduled test workflow must be added to the `workflow_run` list, or named in `NOT_TEST_RUNS` in `tests/test_scheduled_report.py` when it is not a test run.

## CI statistics

[`ci-stats.yml`](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/ci-stats.yml) runs every night on master. `scripts/ci/ci_stats.py collect` lists every Actions run created on each of the last 7 UTC days that the branch does not hold yet and adds two files per day to the public `ci-stats` branch:

- `runs/YYYY/MM/YYYY-MM-DD.jsonl.gz`: one JSON object per run, except runs of the bookkeeping workflows, which only the rollup counts (`schema` `prks-ci-stats/v1` in the rollup). A run has its workflow file, event, branch, SHA, pull request numbers, attempt, actor, triggering actor, times and conclusion. A run that did work also has the jobs that ran: runner labels, start, queue seconds, duration, the `[setup, install, work, teardown]` seconds of `ci_timing.job_phases`, the failed steps and the slowest step. A re-run lists the jobs it kept again; each job is stored once, with the attempt that ran it. A gate run (`scheduled_report.CI_WORKFLOWS`) has its `class` from `classify_run` and, when its jobs were read, its `kind` from `ci_timing.execution_kind`.
- `rollups/YYYY/MM/YYYY-MM-DD.json`: per workflow, run counts by event, conclusion and class, runner-minutes in total and by class, and job queue percentiles.

Rules:

- A stored day is never written again. The collect job lists the files of the data branch and skips those days. The store job copies new files with `cp --no-clobber`. It is the only job with `contents: write`, and it runs no repository code.
- The branch keeps the last 90 days (`RETAIN_DAYS`). Each night the store job deletes the files of older days and replaces the branch with one commit that has no parent. It pushes with `--force-with-lease`, so a concurrent change stops the push. The old commits are dropped with them. At about 380 KB a day (estimated from December 15 and 16), the branch holds about 35 MB.
- The bookkeeping workflows (`ci_stats.BOOKKEEPING`) start thousands of mostly skipped runs a day. Only the rollup counts them, and their jobs are not read. The jobs of skipped runs are not read either.
- Reads use the PRKS CI GitHub App token when it is configured (3,000 job list requests and 1,000 class requests a day), else the job token (300 and 150). Gate runs are read first. Only a cancelled or failed gate run needs newer runs for its class; those are listed for 3 days from its day, at most to the collection time, to tell superseded and flaky runs apart. A class that the budget cannot read stays unread. Each attempt of a request, every page included, counts against its budget. A day is `complete` in its rollup only when every listing stayed under GitHub's 1,000-result cap, every run that did work had its jobs and class read, and every run outside the bookkeeping workflows had finished. Its `gaps` give the cap flag and the counts of unread and unfinished runs.
- Each run looks at the last 7 days, newest day first, and skips stored days. A later night collects a missed day only when it has time and quota left after the newer days. A day older than 7 days needs a manual run with a larger `days` input. A run reads for at most 40 minutes (`COLLECT_SECONDS`), because the App token and the collect job both end after one hour and a job that times out uploads no day. One day holds about 4,000 runs and needs up to about 4,000 requests, so a run often stores one day. A manual run with a larger `days` input fills older days, one run at a time. Collection also stops while 1,000 (App token) or 400 (job token) requests are left in the hourly quota (`QUOTA_RESERVE`), because the weekly report and the Review-aware CI resume read with the same quota. Gate runs are read and classified before advisory runs. If the reserve or the time limit is met while a day's runs are being read, that day is stored with its unread runs counted as gaps. If either is met while the day's run listing is still open, that day is not stored. Either way, and when the quota runs out, the days already collected are stored and the rest wait for the next run. The store job also runs on a night without new days when the branch holds expired days, so retention does not depend on new data.
- To backfill, run the workflow by hand on master with `days` (at most 90). GitHub keeps run history for a limited time.

Never merge the `ci-stats` branch into master.

### Dashboard

After each night's store, the `site` job builds the dashboard from the `ci-stats` branch with `scripts/ci/ci_stats_site.py build`, and the `deploy` job publishes it on GitHub Pages at <https://fooftilly.github.io/PRKS/>. The page reads one `data.json` and needs no server. Views: wait per pull request push (days whose run listing hit the cap are left out, because a missing gate run would shorten the wait; gate runs of one SHA created less than ten minutes apart are one trigger, and such a group is left out whole when a gate ran twice in it or it spans more than ten minutes), gate runner-minutes by outcome (the data holds whole job seconds; the page sums them and shows 0.1 minute; measured time of a run of unknown class shows as unclassified; runs whose jobs were not read are counted, not given zero minutes), job queue time of the last 14 days by the UTC hour the job started, E2E plan mix (a passed run whose jobs were not read, or a re-run that kept an earlier attempt's `E2E plan` job, shows as unknown), gate triggers, and flaky and infrastructure failures. Each view has a table. The wait view groups and checks pushes against every retained day too, so a push on the first shown day keeps the gate runs of the day before. The queue view and the 7-day wait tile read every retained day, whatever `--days` is, because a run is stored on its creation day and a re-run can start days later. With no stored day, for example after the last day is pruned, the site still deploys and shows no days, so an old deployment cannot keep expired data.

- `scripts/ci/ci_changes.json` lists dated CI changes. Each view by day marks each date with a dashed line and a number, and lists the numbered dates with their changes under the chart. Add an entry when a change should show its effect.
- The `site` job has `contents: read` only. The `deploy` job has only `pages: write` and `id-token: write`, and runs only `actions/deploy-pages`.
- One-time setup: Settings > Pages > Source MUST be "GitHub Actions".

## PostgreSQL model-based Work lifecycle sequences (#1285)

`tests/pg/test_work_lifecycle_model.py` draws seeded random sequences (10 seeds × 14 steps) of Work–Tag links, Work Folder moves, title edits, Work and Tag deletes and replays of earlier operations, sends each through the sync protocol, and compares PostgreSQL with a small reference model after every step: live Works/Tags, links, Folders, titles and every edited scope's revision as the shared decision table predicts (future base → `FUTURE_REVISION`, stale disagreeing base → `REVISION_CONFLICT`, else acknowledged and advanced only on a real change). It also checks that no link or filing dangles, no `entity_revisions` row moves backwards, a Work delete tombstones each of its scopes exactly once, and a replay answers as the first time and leaves every `entity_revisions` row as it was, deleted targets' tombstones included. Revisions are predicted by the model, never copied from the server's answer. The PostgreSQL job has no Hypothesis, so sequences come from a seeded `random.Random`; the generator picks fixtures by creation order and the trace names them `W0`, `T1`, `F0`, so a failure's seed and printed steps replay it exactly; keep a significant counterexample as a named regression test.

## PostgreSQL cross-feature interaction tests (#391, #1461)

Five modules test features in combination. They run in the PostgreSQL helper shards.

- `tests/pg/test_work_interactions.py` builds one connected Work (filed, listed, tagged, credited, opened, with a Research Note that names a Concept and an Argument) and a bystander Work. It takes each row of a covering array over operation, target state (live, deleted, created again), job state (ran, queued) and delivery (once, repeated, repeated later). `tests/pairwise.py` builds the rows: every pair of values, and every operation, target and job triple for the operations a job finishes. Seeded sequences run the same operations and run single jobs between them.
- `tests/pg/test_work_delete_contract.py` states the side effects of a Work delete row by row over every table: what MUST be removed, the only other rows that MAY change, the revisions that MUST advance by one, and that a failed delete changes nothing. A new table is covered without a change to the test.
- `tests/pg/test_work_pdf_replace_contract.py` states the side effects of a PDF replacement in the same way: the File row, the Work row, the removed text, the two jobs and the cleanup claims MUST change, and no other row MAY change. A failed replacement changes no row. A refused replacement has its new bytes claimed and removed.
- `tests/pg/test_restore_equivalence_contract.py` states that a restored Library equals the Library that was backed up. Before a job runs, the Library MUST hold no derived row and the consistency check MUST confirm nothing. After the jobs, each content table, the stored bytes, the derived rows and each list, search and graph read MUST equal those before the backup. The bytes only the replaced catalogue named MUST be held. Another Library MUST keep every row, its queued job and its read answers.
- `tests/pg/test_library_consistency.py` plants each inconsistency that `prks admin check-consistency` reports.

`tests/pg/library_invariants.py` holds the shared assertions. After each commit the production consistency check MUST confirm nothing, every list, search and graph read MUST name live entities of the acting Library only, and the reads MUST show the effect of the operation and keep the bystander Work in its place; a derived index MAY be behind while its job is queued. A row with queued jobs asserts that a job of the subject Work is queued before the operation. After the jobs ran, the check MUST find nothing and a full `derived.rebuild` MUST change no derived row.

A failure reports the row, or the seed and the steps so far. A new interaction test MUST come with planted defects in `scripts/ci/planted_defects.py` that its assertions kill.

### Interaction report on a pull request (#651)

The `Interaction report` job of the test gate writes a table to its job summary. The job is advisory and is not a required check.

- An interaction module names each of its cases when it is imported, and each case that runs appends its outcome, to the file that `PRKS_INTERACTION_EVIDENCE` names (`tests/interaction_evidence.py`). A case is a row, a seed, a contract or a check of the module. A line holds the module, the case and the outcome. It holds no Library content.
- Each test of an interaction module MUST record its outcome with `interaction_evidence.case`. `tests.test_interaction_report` enforces this.
- A line that cannot be written does not change a test outcome. The run marks the evidence as incomplete, and the report then shows no path as `verified`.
- `scripts/ci/interaction_report.py` lists each changed `backend/` path and each changed interaction module. The interaction modules of a path are the ones that kill a planted defect in that path.
- `verified` means that every case that each module of the path named passed. `failed` names the case to repeat. `unverified` means that a named case did not run, that a module named no case, or that the evidence is incomplete. `not covered` means that no interaction module kills a planted defect in the path.
- A path is never `verified` without a passed line for each named case from this run. A shard that stops early, or whose evidence upload fails, leaves its cases not run. The upload cannot fail the shard. The report reads only the evidence of its own run attempt. After a run of the failed jobs again, a shard that did not run again has its cases not run.

To get the report for a local change, run the modules with `PRKS_INTERACTION_EVIDENCE=<dir>/evidence.jsonl`, then run `python scripts/ci/interaction_report.py --base "$(git rev-parse origin/master)" --evidence <dir>`. A new interaction module MUST be added to `MODULES` in the script and MUST call `interaction_evidence.expect`.

## PostgreSQL error-mapping property checks (#391)

The existing Unit / API / contract Test Gate also runs `tests.test_hypothesis_pg_error_mapping`. It uses **synthetic psycopg error objects, not a database** to generate SQLSTATEs, constraint-name near misses and check-field names. The invariants detect accidental retries outside `40001`/`40P01`, 503-vs-500 misclassification, acceptance of unregistered or prefix/suffix-spoofed constraints, and leakage of database driver messages. The fixtures use bounded deterministic test setup with a Hypothesis example limit and no saved example database; on failure, record the minimized case in a permanent regression test.

Run `python -m unittest tests.test_hypothesis_pg_error_mapping -v` with the existing runtime and unit/test dependency pins. These are **pure mapper tests**, not evidence that PostgreSQL, session authorization, or HTTP translation passed: `tests/pg/test_db_errors.py` remains the real disposable-PostgreSQL integration authority. No extra runner or package is installed.

## Adversarial PDF corpus (#1287)

`tests/pdf_corpus.py` generates a small synthetic corpus at test time. It is built from PyMuPDF and hand-written PDF syntax, with fixed metadata so each build of an unencrypted case gives the same bytes (AES-256 draws a random key, so the encrypted case differs), and no third-party document is committed. The cases are:

- a valid control file;
- a truncated file;
- a damaged xref table;
- an AES-256 password file;
- zero pages;
- 400 tiny pages;
- rotated pages;
- a page with no text;
- a font whose ToUnicode map sends codes to control, private-use and non-BMP characters;
- three annotations sharing one `/NM`;
- a `%PDF-` header followed by garbage;
- PNG bytes under a `.pdf` name.

`tests/pg/test_adversarial_pdf_corpus.py` sends each case through the real HTTP routes. The stages are upload into the Processing queue, import, the `text.extract` job, any-mode search, the thumbnail, the reader's byte stream, markup adoption for the shared-id case, and `ingest.store_pdf` linearization. Each stage has one asserted outcome per case, in `EXPECTED`:

- An upload is kept, or refused with `PROCESSING_NOT_A_PDF` and leaves no item.
- An import always creates exactly one Work and one Asset. Import does not parse the PDF.
- Extraction ends `indexed`, `empty` or `failed`, and its job succeeds.
- The thumbnail is an image or the documented 404.
- The reader gets the stored bytes back unchanged.
- A shared annotation id is adopted once.
- Linearization is checked with `PRKS_PDF_LINEARIZE` pinned both ways. Switched off, it reports `disabled` and keeps the source, even with qpdf installed. Switched on, it writes a copy, keeps the source on a qpdf refusal, or reports `missing-qpdf` when qpdf is absent. A qpdf that finishes with warnings (exit 3, as on `damaged_xref`) gives `ok-repaired` when PyMuPDF shows the same pages in its repaired copy (count, size, text, pixels rendered at 72 dpi, links, annotations and form fields, plus the outline, page labels and attachments, compared in a child process stopped after 30 seconds), and `qpdf-warnings` with the source kept otherwise (#1322).

Extraction and linearization each run on a watchdog thread, so a case that hangs fails after 10 seconds instead of blocking the suite (PRKS bounds them itself too: qpdf after 120 seconds, extraction after 300 seconds in a child process, #1321). Where Linux `/proc/self/clear_refs` is available, the peak resident size is reset before the run and its growth is bounded (elsewhere that check is skipped), and the server must still list every imported Work at the end. The whole module runs in about 4 seconds. A changed outcome is a behavior change: update `EXPECTED` only when it is intended, and file any crash, hang or partial import as its own bug.

## HTTP authorization matrix (#1286)

`tests/pg/test_http_authorization_matrix.py` sends one real request per `backend/api` route family (and per route that streams a managed file) over HTTP as seven callers: owner, editor, reader, a revoked member, a signed-out browser, the owner of another Library, and no session. Each row says whether it needs read, edit or Library administration; a caller without the right gets 403 `forbidden` (a member) or 401 `not_authenticated` (everyone else), the refusal names neither the Library nor the seeded entities, and every Library content table is unchanged afterwards. Every caller with the right must get a success, so each row is a real route with a valid request, except three documented route-level refusals that still come after admission: the backup download's 404 without a ready token, the stage route's 415 for a body that is not an archive, and the sync route's 400 for an empty envelope. Where a 2xx alone would not show the route did its work, the row also checks the result: the Research Notes row must save the note it sent, and the Processing import row imports a ready item uploaded just before each request and must report it imported. A `backend/api` module without a row fails `test_every_api_module_has_a_row`, so a new family joins the matrix. Run it with `scripts/test-postgres tests.pg.test_http_authorization_matrix`.

## Library isolation (#1601)

The `tests/pg` harness creates one role per run, `prks_test_<run>_owner`, without `SUPERUSER` or `BYPASSRLS`, makes it the owner of every database it creates and connects as it, so row-level security binds every test as it binds PRKS. The role of `PRKS_TEST_DATABASE_URL` only creates and drops roles and databases. Fixtures that seed rows across Libraries connect with `fixture_conninfo` or call `instance_scope`; product code never does. That scope lasts for the whole connection or transaction, so a statement run there sees every Library and does not test isolation.

`tests/pg/test_library_isolation.py` checks that every `library_id` table forces the one `library_isolation` policy, that a planted wrong predicate cannot read, change or delete another Library's rows, and that each module calling `enter_instance_scope` uses only the reasons `INSTANCE_SCOPE_CALLERS` allows it.

## PostgreSQL crash-point matrix (#1284)

`tests/pg/test_crash_points.py` runs whole write workflows in a child process (`tests/pg/crash_point_child.py`) that `os._exit`s at a named point, so no `finally`, rollback or cleanup of the killed process runs. The parent then restarts as a new process does (backup/restore recovery, the orphan sweep, cleanup claims settled) and checks one shared set of invariants: every key a row names is stored, every stored object is named, no write temporary or leftover claim remains, and imported/ready Processing items are complete. The matrix covers Processing upload (mid-write, after the store, after the commit), Processing import (mid-transaction, after the commit), managed-PDF replacement (after the store, inside the command, after the commit), the cleanup settle (after the unlink) and a backup killed mid-archive. A separate in-process case ends a sync write's connection from the server side (`pg_terminate_backend`) and checks only its own outcome: nothing committed, and the retry applies once. A retry of an acknowledged-but-unanswered request must return the first answer and apply nothing twice. The tests run in the ordinary PostgreSQL helper job on disposable databases and data roots:

```bash
scripts/test-postgres tests.pg.test_crash_points
```

## TypeScript property-based workspace tests (#854)

The frontend has a bounded **fast-check + Vitest** pilot for the canonical workspace tree and tab transitions. This checks generated move/remove/reorder sequences for leaf uniqueness, split-tree validity, identity preservation, and unchanged Main/focus. It imports the real pure workspace transitions; it does not implement a second workspace store or exercise the browser.

After `npm ci` in `frontend-app/`, run the focused suite using `npm test -- src/workspace/workspace.property.test.ts`. The normal Vitest gate discovers it automatically. Each property uses **30 bounded examples** and up to 12 operations. A failing run reports a seed and shrinking path; replay with fast-check's `seed` and `path` options, then retain significant counterexamples as explicit regression tests. No screenshots, user data or hosted service are involved.

## Reconcile properties and the Dafny pilot (#1472)

`frontend-app/src/sync/reconcile.property.test.ts` checks the ACK and edit-base rules (`planAck`, `decideAck`, `pinEditBase`, `newerEditBase`, `acknowledgeEditBase`, `pinnedEdits`) against exact tables, on both `reconcile.ts` and the built `frontend/js/sync-reconcile.js`. It also runs a fixed set of mutants of `reconcile.ts`: each MUST fail a property, and every table branch MUST be reached. `PRKS_FC_SEED` and `PRKS_FC_RUNS` change the seed and run count.

`formal/dafny/` holds a Dafny model of the same rules and a sequence model of one field. The field's cache follows the Folder handler; its edit base and Edit-open pin follow Playlist. `Sequence.dfy` proves S1 (intent, measured from the base pinned when Edit opened) in both models and S2 (provenance) and S3 (no cache regression) in M1. It also proves reachable violations in M0, the current behaviour: the raw-payload stamp (S2), the backward clock step (#1473) and the second sender without Web Locks (#1072). The [advisory workflow](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/formal-dafny.yml) runs weekly and on manual dispatch. A failed scheduled run opens an issue. It installs a pinned Dafny, verifies both files, checks `theorems.json` (a required lemma MUST NOT be removed or have its statement changed), runs `mutants.json` (each MUST fail with a proof failure; a run out of resource or stopped before verification fails the harness), and compares the compiled model with `sync-reconcile.js` (every model branch MUST be hit at least 20 times). It also runs every event sequence of length 8 or less on the compiled `Sequence.dfy` and on an adapter that composes `sync-reconcile.js` as the handlers do; after each event both MUST allow the same events and hold the same state. `PRKS_SEQ_DEPTH` lowers the length while debugging. It is not a required check. A spec or manifest change goes in its own PR; refresh the hashes with `python3 scripts/formal/dafny_theorems.py --write`.

## E2E iteration

The browser runner supports targeted/domain-oriented execution so development does not repeatedly pay the full-suite cost.

Useful modes include:

```bash
python tests/e2e/run.py --smoke
python tests/e2e/run.py --feature <group>
python tests/e2e/run.py --affected
python tests/e2e/run.py --last-failed
python tests/e2e/run.py --dev --feature <group>
```

The advertised full gate runs in parallel; debugging a single failure should normally use one worker.

`tests/e2e/policy.py` is the declarative source for feature groups, affected-file mapping, smoke cases, and related selection policy.

## E2E isolation

Tests use real PRKS server processes and isolated testing storage. Browser contexts isolate browser-local state. This is intentionally stronger than mocking the API because offline/service-worker/PDF/workspace behavior depends on real integration boundaries.

Performance optimizations must preserve those isolation guarantees.

## E2E performance

PRKS has explicit seed caching, sharding/timing history, profiling, diagnostics, and browser lifecycle controls. Do not "optimize" E2E by weakening assertions or turning real end-to-end contracts into mocks simply to reduce runtime.

See [docs/e2e-performance.md](https://github.com/Fooftilly/PRKS/blob/master/docs/e2e-performance.md).

## Static analysis and CI

Repository workflows include CodeQL and static-analysis checks. On a pull request, CodeQL analyses only the languages (Python, JavaScript/TypeScript, Actions) that a changed file can affect ([`scripts/ci/codeql_scope.py`](https://github.com/Fooftilly/PRKS/blob/master/scripts/ci/codeql_scope.py), run from the base commit). The required `Analyze` checks of the other languages pass without an analysis. A file type that the script does not name, or an unreadable diff, analyses every language. The nightly master run, the weekly run and manual runs always analyse all three. Local tooling also covers Python lint/type checks and frontend/static contracts through the project runners/configuration.

The dependency gate verifies dependency declarations/vendor state as part of repository hygiene.

CI jobs start PostgreSQL with the `.github/actions/postgres` step (or, in the runtime smoke, the upgrade check and `scripts/test-postgres`, `scripts/ci/pull_postgres.sh` directly), not with service containers: a service container cannot fall back when its pull fails. The script pulls the digest of `docker-compose.yml` from Docker Hub first. When Docker Hub refuses (its anonymous rate limit answers 429), it pulls the same digest from `mirror.gcr.io` and then from Amazon ECR Public, and it prints a warning that names the registry. An image already on the runner at that digest is used without a pull. Each Docker call has a deadline, so a stalled registry cannot use the time of the next one: in CI 60 seconds per call and 180 seconds for all calls together, which leaves the tests their time; in local runs 300 and 900 seconds, for slow connections. `PRKS_PULL_ATTEMPT_SECONDS` and `PRKS_PULL_BUDGET_SECONDS` change them. In the `.github/actions/postgres` step, the server must accept connections within 90 seconds after the pull (`PRKS_POSTGRES_START_SECONDS`), and no readiness check may take longer than 10 seconds. One push starts about 14 PostgreSQL servers. `tests/test_workflow_supply_chain.py` keeps the digest in one place.

[Import Linter](https://import-linter.readthedocs.io/) checks the backend import layers in [`.importlinter`](https://github.com/Fooftilly/PRKS/blob/master/.importlinter). Domain, database, storage, PDF, media, job and sync code never import the HTTP layer (`backend.api`, `backend.api_contract`, `backend.web`, `backend.server`). Domain, database, storage, PDF, media and job code never import `backend.sync`. `backend.db` imports no domain code. Controllers in `backend.api` and `backend.web` call domain commands. They never import `backend.db.database` or the `backend.db` package re-exports; `backend.db.errors` is allowed. Imports under `TYPE_CHECKING` do not count. The Fast Static Analysis job "Import Linter layer contracts (advisory)" runs it on every pull request. Locally:

```bash
python scripts/ci/install_pinned_python.py imports
PYTHONPATH=. lint-imports --no-cache
```

A broken contract prints the import chain. Move the code to the layer that owns it. Do not add an `ignore_imports` entry to make a new import pass.

The same job runs `python scripts/ci/import_contract_fixtures.py`. It copies the tracked `backend/` tree to a temporary directory and plants imports there; the checkout does not change. For each contract, a negative fixture MUST break it and a positive fixture MUST keep it. The fixture table in the script MUST equal `.importlinter`, so a removed or weakened contract fails. Change the table together with the contract.

Import Linter reads `import` statements only. The invariant check `scripts/check_invariants.py` (INV-IMPORT-001) therefore refuses `importlib.import_module`, `__import__` and `importlib.util.find_spec` in production Python when the module name is a literal that starts with `backend` or `.`, when an `__import__` call has a `level` above 0, or when the name or level is computed outside the reviewed allowlist in `scripts/invariants/boundaries.py`. It resolves each call in its lexical scope, so a shadowed name is not a dynamic import. It does not see a function returned by a helper or kept in a container, `sys.modules`, `runpy` or `exec`.

## UX tour and screenshots

The UX interaction tour is separate from the normal E2E gate because it produces artifacts and has different goals.

README promotional screenshots use dedicated synthetic/public-domain demo tooling:

- `scripts/seed_demo_library.py`;
- `scripts/capture_demo_screenshots.py`.

Never use a real personal research library to generate documentation or UX-audit screenshots.


## Optional PostgreSQL query-cost profile (#858)

Run the **manual**, synthetic-only PostgreSQL query profiler:

```bash
scripts/test-postgres --profile
scripts/test-postgres --profile --sizes 12,48,128 --repetitions 8
```

The wrapper starts a disposable Docker PostgreSQL 18.6 server (the image of `scripts/ci/pull_postgres.sh`, pinned to the `docker-compose.yml` digest) or a temporary local PostgreSQL 18+ cluster
with `shared_preload_libraries=pg_stat_statements` and `compute_query_id=on`,
creates a harness-owned migrated database and extension, seeds synthetic Works,
then deletes the database and server. The profiler **refuses**
`PRKS_TEST_DATABASE_URL`; do not enable the extension or reset its shared
statistics on a real PRKS cluster. A missing preload or extension causes a nonzero exit without emitting connection
strings or SQL text. Ordinary `scripts/test-postgres` and production Compose startup
are unchanged.

Results contain PostgreSQL version, fixture tier, a known facade read operation,
warm call-wall p50/p95 and the top five *per-SQL* aggregate costs (calls,
total/mean execution time, rows, block hits/reads and temporary blocks).
Fingerprints are opaque and **not stable between clusters or PostgreSQL major
versions**. The profiler does not select or print SQL text: PostgreSQL's
representative text can contain literals even after normalization. Synthetic
fixtures only; never upload real research content. Cache-warm facade call
durations are **not** HTTP latency and cannot be compared directly with PRKS's
request-level p50/p95; run repeated like-for-like benchmarks before claiming
a performance improvement. This is advisory and never runs in mandatory PR CI.

## Advisory checks on pull requests

An advisory job MUST NOT fail a pull request's check. On a pull request its scan and test steps run with `continue-on-error`, and the job's last step adds the warning annotation "Advisory check did not pass" when one of them failed. The job log and summary keep the details. Setup steps (checkout, installs) still fail the job. On master, on a schedule and on manual dispatch the same steps fail the job as before, so a scheduled-check issue opens and the weekly CI report reads the failure. `tests/test_advisory_checks.py` lists the lenient steps; a new advisory job MUST be added there. The E2E coverage map keeps its own rule: a test failure is a warning, and a run that did not finish fails.

## Advisory runtime-image SBOM pilot (#861)

The manual/path-relevant GitHub Actions workflow [Runtime image SBOM and Grype pilot](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/runtime-sbom-pilot.yml) builds the repository Dockerfile as a disposable local image, then creates a **Syft SPDX JSON SBOM for the built runtime image**, not a source-only Python dependency listing. It runs a pinned Grype scanner against that *same* SBOM without treating unaudited vulnerabilities as build blockers. The workflow runs on explicit dispatch, weekly from master CI, and on path-relevant changes to its workflow, Dockerfile, entrypoint, runtime requirements, dependency inventory, dependency gate, triage summarizer and summarizer regression tests. Other backend/frontend changes do not trigger a new container build. It never touches a release: the release SBOM comes from the image that `release.yml` tested ([releases](https://github.com/Fooftilly/PRKS/blob/master/docs/releases.md)).

To run after the workflow is available on GitHub Actions: **Actions → Runtime image SBOM and Grype pilot (advisory) → Run workflow**. Inspect the job summary for the exact versions of `qpdf` and the Debian packages it needs, total matches, **unique advisory IDs vs unique package/advisory pairs**, OS/Python/binary package groups, fix-listed/wont-fix/not-fixed counts, up to 12 sanitized priority examples, the built image ID, scanner version and Grype database timestamp/age. Download the 7-day **prks-runtime-sbom** and **prks-runtime-grype-advisory** artifacts for per-finding review; the latter contains the raw Grype JSON, image ID and bounded **prks-runtime-triage.json**. To rerun the summary offline, place `prks-runtime.spdx.json`, `prks-runtime.grype.json`, and `prks-runtime-image-id.txt` in a disposable directory, `cd` into that directory, and execute `python3 /path/to/PRKS/scripts/ci/summarize_runtime_sbom.py`. It reads only those fixed basenames, plus the repository `Dockerfile` for its `apt-get install` packages, and writes `prks-runtime-triage.json` and `prks-runtime-triage.md` there (stdlib-only; never use real library material). Tool versions are pinned, but the vulnerability database updates independently, so check its freshness and the scan time before comparing reports. The Dockerfile pins its base images by digest, and the summary fails when the SBOM has no version for a Dockerfile APT package. APT versions themselves follow Debian updates. For a published release, the workflow attests the build provenance of the attached SBOM ([SECURITY.md](https://github.com/Fooftilly/PRKS/blob/master/SECURITY.md#release-images-and-sbom)).

This pilot covers OS packages (including `qpdf`) and Python packages actually present in the packaged runtime, which source-only dependency review can miss. It has no enforcement threshold. The SBOM format is SPDX JSON only; a CycloneDX SBOM needs a concrete interoperability requirement first. Triage decisions and their expiry follow [Vulnerability Triage](https://github.com/Fooftilly/PRKS/blob/master/SECURITY.md#vulnerability-triage) in SECURITY.md. Never include user libraries, local secrets, or private runtime state in an image or exported SBOM.


**Triage policy:** The GitHub Dependency Review workflow flags *newly introduced* advisories in supported manifests; the built-image Syft/Grype scan additionally identifies OS packages, native dependencies and interpreter components in the runnable Docker artifact. Python package advisories may appear in both, so do not add or compare their raw totals as independent findings. Check IDs, package/installed version, ecosystem and upstream namespace before classifying overlap. Listed upgrade versions can be incompatible with the pinned runtime (for example a Python-major upgrade); `not-fixed` means a vendor fix is not currently listed; `wont-fix` indicates a vendor does not intend to issue a fix. Neither constitutes PRKS risk acceptance, and the actions differ. Prioritize confirmed, fixable, reachable vulnerabilities separately from unpatched OS packages; record decisions as SECURITY.md describes, never auto-suppress findings. Scanner matches are not proof of exploitability, and fixing them can require Docker base updates, Python runtime changes or an upstream release. This remains advisory and does not alter branch protection or upload scan output to third-party SaaS beyond the existing workflow's GitHub Actions artifacts.


## Advisory Firefox/WebKit cross-browser smoke (#651 C2, #1516)

The [Firefox/WebKit smoke workflow](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/cross-browser-smoke.yml) runs **every Tuesday, on demand, and on PRs that change the smoke itself**. `scheduled-report.yml` opens the issue "Scheduled check failing: Advisory Firefox and WebKit browser smoke" when a scheduled run fails, and closes it on the next pass. The smoke reuses the existing isolated `AppServer`, the pinned Python Playwright package and a fresh browser context per check. Each server is a local `prks_app.py --testing` process with disposable synthetic storage and its own disposable database on the `PRKS_TEST_DATABASE_URL` server (the workflow runs a PostgreSQL 18 service). One server runs as the loopback owner, one has password accounts (`auth="session"`), and each engine gets its own first-run server. The smoke refuses inherited `PRKS_AUTH`/`PRKS_DATABASE_URL` configuration and never accepts an external target. It uses only the synthetic E2E accounts; it never uses a real account.

Firefox and WebKit independently exercise:

- the folder shell, Work detail and CodeMirror editor readiness, **typing synthetic Research Notes and verifying server commit plus the same value after a full page reload**, keyboard opening/dismissal of Settings with restored focus, **real first-page PDF image rendering**, and two distinct mounted Work reading contexts in Main and Secondary panes **before and after a full browser reload**;
- **first-run setup** (`first_run_setup`): token, owner and Library steps; the server must report `ready`. The sign-in page then opens with the handed-over one-time code, adds the owner's first passkey and shows ten recovery codes. The owner signs in with password and passkey, and a reload must open the Library;
- **two-step sign-in** (`password_sign_in`) in the page's sign-in dialog, password then passkey, confirmed by an authenticated API read, and **sign-out** (`sign_out`) with the sidebar Sign out button; the server must then refuse the session and the sign-in dialog must show;
- Playwright has no virtual authenticator for Firefox or WebKit. [`tests/e2e/software_webauthn.py`](https://github.com/Fooftilly/PRKS/blob/master/tests/e2e/software_webauthn.py) replaces `navigator.credentials.create` and `get` in each context with a software authenticator. The page's own WebAuthn code runs unchanged; the engine's authenticator does not run;
- **one offline Research Notes edit** with the service worker active: typed while the context is offline, queued but absent from the server, still in the editor and the queue after an offline reload (`offline_edit_reload`), then sent on reconnect and read back from the server (`offline_sync_reconnect`). In Firefox, the smoke removes the collector route while the context is offline and adds it again before the context goes online (#1549). Playwright's Firefox bypasses the cache on a page with a route, and Firefox then fails a forced-offline reload before the service worker gets it. The offline context reaches no network, so the off-origin check still covers every online request.

PDF readiness reuses the existing Chromium E2E page/tab helpers; both panes must render images rather than merely show a tiled layout. In the shell checks, unexpected app JavaScript/console errors, off-origin requests, and HTTP 5xx fail through the existing Playwright collector. Setup, sign-in and offline pages log expected 401 responses and failed offline requests, so those checks fail on page (script) errors only, as their Chromium E2E tests do. The synthetic WebKit pilot alone tolerates up to three exact, browser-generated ResizeObserver loop notifications (a standard mechanism for deferring layout observations to the next paint), provided they carry no JavaScript exception type or script URL; four or more in the same session still fail as a potential persistent layout loop. Firefox, Chromium, and every other error remain strict. Results list only engine versions and completed check identifiers, without screenshots, PDFs, page HTML, titles, or private URLs. A failure names only the engine, the check and the exception type. **This does not prove annotation durability, comprehensive reader parity, every offline family, or every browser feature.** The existing Chromium full E2E remains required and authoritative; this does not add Firefox/WebKit to that gate or claim v1.0 browser support.

**Known engine gaps.** A check that cannot pass in one engine because of the engine MUST get an open owner issue and an entry in `KNOWN_ENGINE_GAPS` (`scripts/ci/cross_browser_smoke.py`), listed here. The gap still runs and MUST still occur: if it stops occurring, the smoke fails until the entry is removed. Each engine's gaps and issues are in the JSON report and the job summary. There are no current gaps.

Local usage with the existing pinned runtime and dev/test packages:

```bash
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.playwright-browsers"
python -m playwright install --with-deps firefox webkit
python -m unittest -v tests.test_cross_browser_smoke
python scripts/ci/cross_browser_smoke.py --engines firefox webkit
```

The browser installation can require Linux system packages. On developer machines where package installation needs elevated privileges, use the platform-supported Playwright install procedure; do not change the PRKS server or relax browser checks to get a green result.

## Advisory axe-core browser accessibility smoke (#856)

The opt-in [Advisory axe-core accessibility smoke](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/axe-playwright-advisory.yml) GitHub Actions workflow uses **PRKS's existing Python unittest/Playwright Chromium E2E harness and disposable synthetic `--testing` server**. It runs when the pilot workflow/tests change or when manually dispatched; normal full/sharded/affected E2E does **not** discover its additional test without `PRKS_E2E_AXE=1`. It does not create another frontend E2E framework, use an external accessibility SaaS, or alter the required check names.

The workflow installs the existing `frontend-app` npm lockfile's pinned **axe-core 4.14.0** as a *dev-only* tool and injects its local `axe.min.js` into a real browser after application readiness. A five-state, single-server sequence covers document/app shell (with the routed `#page-content` excluded but global language/title and workspace chrome preserved), Vue Folder library, seeded Work detail, synthetic-PDF viewer and Settings dialog. The Work detail subtree includes its PDF viewer, so per-surface rule counts may overlap and must not be summed as independent findings. Axe's WCAG 2 A/AA and WCAG 2.1 A/AA tags report rule IDs, impact, count and a few sanitized public CSS targets; the Playwright scenario separately verifies keyboard Enter opens Settings and Escape restores focus. Axe cannot by itself prove keyboard order, focus trapping or whole-app usability. Existing `@storybook/addon-a11y` remains useful for component inspection and is not replaced.

Run locally with the normal pinned E2E Python/browser environment and `npm ci --ignore-scripts` in `frontend-app`, then at the repository root:

```bash
PRKS_E2E_AXE=1 python tests/e2e/run.py --jobs 1 --no-pointer-capture \
  tests.e2e.test_axe_a11y.AxeAccessibilityPilotTests.test_advisory_scans_five_real_fixture_surfaces_and_keyboard_focus
```

The manual CI run uploads only a bounded JSON report (`synthetic-axe-advisory`, retained seven days) and a compact GitHub Actions summary. No page HTML, document titles, research text, browser screenshots, real user storage or URL queries belong in reports. A scan failure or missing page still fails this **opt-in** job outside pull requests; existing accessibility violations are recorded as *advisory debt*, not ignored or silently made required. Review affected selectors/rules and link established accessibility defects under #616/#745/#830/#425; measure runtime and reproducibility before considering a narrow blocking smoke or extending Firefox/WebKit.


## Advisory local Playwright visual comparison (#857)

The optional [visual pilot workflow](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/visual-regression-pilot.yml) reuses the existing PRKS isolated `AppServer`, seeded E2E Works/minimal PDF, pinned Python Playwright Chromium and Pillow. It **does not** run a second full E2E test suite, use an external screenshot host, or change protected E2E check names. The extra workflow triggers on its own test/runner changes, **frontend runtime/source assets** (`frontend/**`, `frontend-app/src/**`, public assets, app HTML and Vite config), or manual dispatch. Unit-test-only changes in `frontend-app/src/**` are excluded; backend-only and dependency-only PRs do not trigger the visual workflow. It remains **advisory**, not a required branch-protection check. **The Python app serves committed `frontend/vue/` assets, not the Vue source directory.** Before each visual capture the workflow installs the pinned frontend build dependencies, rebuilds the production Vue bundle and related generated scripts, and refuses to report a visual pass unless all canonical generated assets match their committed versions. A Vue source-only change without updated output therefore fails the visual job rather than producing a misleading screenshot of stale code. This reuses the existing `npm run build --prefix frontend-app` and generated-asset list from Fast Static Analysis, but runs it in the same job as the browser to guarantee the actual captured build. Two **pre-build-check** five-scene runs spanned about 27–28 seconds each including setup/artifact upload on cached runners; the new Node install/build adds measurable cost, so those earlier times are **not** an estimate of current job duration. Review the new job timings before enforcement; revisit the path filter or manual-only policy if runner minutes or false positives prove excessive.

The five synthetic states are Folder library, Work detail with mounted notes/PDF, the synthetic PDF region, split Main/Secondary panes, and Settings dialog. The pilot pins a 1400×900 viewport, DPR 1, `en-US` locale, UTC timezone, light color scheme and reduced motion; it waits for real route/editor/PDF/second-pane readiness and `document.fonts.ready`, with disabled screenshot animations and hidden caret. CI uses `ubuntu-24.04` plus the repository Playwright/browser pins. It does not rely on arbitrary sleeps. The PDF fixture is generated testing data, not a personal research file.

**Reviewable baseline procedure:** The first run with no `tests/visual/baseline.json` produces **candidate only**, not a passing pixel comparison. Retrieve the `synthetic-local-visual` Actions artifact (five PNGs plus the compact `prks-visual-candidate.json`), inspect every PNG for intended layout and synthetic content, then commit the candidate JSON as `tests/visual/baseline.json` in a reviewed PR. Subsequent workflow runs compare each state against this approved reference and return a nonzero result for significant changed pixels or dimensions. On an intentional UI change, manually inspect the candidate/diff artifact against the changed DOM, then explicitly regenerate and review the baseline; **never automatically accept new images**.

The committed JSON stores a small 48×30 RGB sampling fingerprint per scene (zlib/base64, not a full screenshot). The pilot tolerates mild font-antialias variations and is aimed at meaningful visual shifts, not single-pixel precision; the pure unit test deliberately inverts a controlled synthetic image and proves comparison fails. Incomplete scenario readiness, missing baselines in check mode and malformed metadata fail closed. When capture fails, a bounded `prks-visual-failure.json` contains only a fixed stage label, exception **type** and completed scene names (never the raw Playwright exception, URL, selector, document text or Work id); the advisory job summary identifies the interrupted stage. For completed comparisons, each scene reports the exact triggering class: dimensions, mean color change, changed-pixel fraction, both thresholds, or within tolerance. To replay locally from the PRKS checkout root with the same pinned E2E dependencies and Chromium, run `repo="$(pwd)"; temp="$(mktemp -d)"; (cd "$temp" && python "$repo/scripts/ci/visual_regression.py" --mode check)`; check CI environment/commit parity before treating a difference as a regression. Reusing a temporary directory is safe: each capture removes only its prior candidate/results/failure JSON and five known synthetic scene PNGs before starting, so a stale success cannot hide a new failure. The runner does not retry captures or accept new baselines automatically. PNGs/artifacts are fixture-only, retained seven days, not committed and never sent to Argos. Avoid GitHub log dumps containing real file names/URLs; user library content must never be captured. Evaluate Argos adoption separately under #857 after measuring actionable findings, flake rate, runner-minutes and privacy safeguards.


## Schemathesis — bounded read-only API contract pilot (#855)

PRKS serves one OpenAPI document, built from the route table, at `/api/openapi.json` (checked in as `docs/api/openapi.json`). The opt-in [Schemathesis workflow](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/schemathesis-readonly-pilot.yml) verifies the checked-in document against the route table's and the live `GET /api/openapi.json`, then creates a **one-operation copy** containing only `GET /api/publishers` (`listPublishersInUse`); no other operation is passed to the scanner.

The scanner runs on an existing fresh, isolated, loopback `AppServer --testing` with synthetic seeded Works and a populated Publisher catalog. It verifies the actual successful response DTO, a malformed Host refusal (HTTP 421), and then lets pinned **Schemathesis 4.32.5** generate bounded GET query variations. Defaults: seed 855, 25 generated fuzz examples per operation, examples/fuzzing phases only, 75-second process timeout, single worker and 10 requests/sec. It checks server errors, documented status codes, JSON content type and response schemas; no stateful sequences or mutations. NUL is not generated, because the server refuses it in the request target before routing, with a 400 the document does not describe for that operation. Schemathesis generates a small built-in examples phase in addition to the 25-case fuzz bound. The coverage phase is excluded because it generates unexpected-method probes such as TRACE even with a GET filter; this pilot must never send non-GET operations. The process timeout and rate limit are additional safety limits.

Locally, install the existing exact pins with `python scripts/ci/install_pinned_python.py schemathesis`, then run `python scripts/ci/schemathesis_pilot.py` from the repository root. The command itself creates/deletes a **temporary** test server and reads no PRKS production data. Do not run it in a shell with `PRKS_AUTH` configured: the pilot refuses that setting because **it does not have a disposable PostgreSQL-backed session or authority**. This first read-only pass does **not** claim to test PG authentication, capability boundaries, mutation Origin/CSRF checks or app-wide OpenAPI conformance. The 421 Host check is only a host-admission probe, not a replacement for auth testing. Those require separate safe identities/fixtures and a future approved extension of #855.

The workflow runs manually or for changes to the pilot/Publishers schema/dependency pins. Its only reported outcome is a small sanitized route/method/seed/elapsed/exit summary. On failure, reproduce from a new disposable test server with the fixed seed; use `python scripts/ci/schemathesis_pilot.py --debug-local` for full raw Schemathesis details **only on a private local machine**. The flag is rejected in GitHub Actions, and logs are sanitized by default. No generated payloads, raw request/response bodies, cookies, secrets, research documents, database paths or dynamic query strings are uploaded to CI artifacts. Before expanding API coverage, verify the real HTTP contract for the new family and require explicit allowlisting of every method/path. Existing deterministic Pydantic/openapi-core tests remain the primary contract gate.


## Schemathesis — bounded mutation scan of allowlisted families (fuzzing slice 2)

The [mutation scan workflow](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/schemathesis-mutations.yml) runs `scripts/ci/schemathesis_mutations.py`. Unlike the read-only pilot above, it sends writes, so it is held tighter, not looser:

- It targets only a fresh `AppServer --testing` on loopback, on its own disposable PostgreSQL database seeded with synthetic data. It refuses `PRKS_AUTH` in the calling shell.
- It scans three families: Positions, Saved Views and Publishers. Each has an exact operation allowlist in the script. Before the first request, the checked-in `docs/api/openapi.json` is compared with the route table's document and with the live `/api/openapi.json`, and each family's operations (its paths in that document) with the allowlist. Any difference stops the scan before any write.
- Every request carries the instance's own `Origin` and `PRKS-Library-Epoch`, so generated input reaches the route rather than the admission refusal.
- Limits: fixed seed 855, 50 examples per operation, examples and fuzzing phases only (no stateful sequences, no coverage phase), one worker, 50 requests per second, and a 120-second timeout per family.
- It checks for server errors and for status codes, content types and response bodies the document does not describe.
- NUL is not generated. The server refuses NUL in the request target before routing with a 400, and several of the families' read and delete operations do not document a 400.

Its first run found five ways a request got a 500 or no answer at all:

- a body that is not UTF-8;
- JSON nested past the decoder's recursion limit;
- a `\ud800` escape that reached psycopg;
- `%00` in a query or path, which reached a PostgreSQL bind. The Publisher and Tag alias routes decoded their value twice, so `%2500` did too; they now decode once, like every other query value.

`backend/server.py` now answers all of these with 400. They are pinned in `tests/pg/test_http_request_fuzz_regressions.py`, and the scan's own safeguards are in `tests/test_schemathesis_mutations.py`.

To run it locally, start a disposable PostgreSQL server and install the pins with `./.venv/bin/python scripts/ci/install_pinned_python.py schemathesis`. Then run `PATH="$PWD/.venv/bin:$PATH" PRKS_TESTING=1 PRKS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:<port>/postgres ./.venv/bin/python scripts/ci/schemathesis_mutations.py` (the script finds the pinned `st` on `PATH`).

Output is sanitized the same way as the pilot's, and `--debug-local` is likewise refused in GitHub Actions. The workflow is advisory. It runs manually, or when a pull request changes the scanned families, the server, the harness or the pins.

## Disposable PostgreSQL application-read readiness baseline (#765, T06)

`scripts/test-postgres --profile` with `pg_stat_statements` times domain reads, not HTTP or browser work, on 12 and 48 synthetic Works with as many linked Concepts: five Work reads (full list, browse catalog, detail, recently added, ordered batch summaries), the Research Graph concept hierarchy, and an indexed Work-to-Concept mention graph. Every warmup and measured call is checked for exact count, shape and order, and a wrong or missing result aborts before timings are published. Search, pagination, mixed Argument graphs, authenticated HTTP and real libraries remain unmeasured. The [manual profile workflow](https://github.com/Fooftilly/PRKS/blob/master/.github/workflows/pg-stat-profile.yml) runs it in CI.

Run with `python scripts/ci/install_pinned_python.py runtime` and `scripts/test-postgres --profile --sizes 12,48 --repetitions 4` (Docker with an isolated PostgreSQL 18 server, or PostgreSQL 18 binaries). The wrapper **refuses** an externally supplied `PRKS_TEST_DATABASE_URL`, and the profiler verifies the disposable cluster marker, PostgreSQL 18 and the preloaded extension before it creates or migrates any database. Output carries only HMAC query fingerprints and numbers: no SQL text, identifiers or connection strings.

The report separates each operation's first call (not a true cold start) from two warmups and four measured calls (p50/p95). These are per-call wall times on shared runners, not HTTP p50/p95 or throughput, so they support no standalone regression claim. Authenticated HTTP and browser workloads, cold starts and larger datasets are the next step under #765; do not broaden the E2E shards or add a parallel benchmark framework for them.
