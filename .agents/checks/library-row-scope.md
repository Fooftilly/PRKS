---
files:
  - "backend/domain/**/*.py"
  - "backend/sync/**/*.py"
  - "backend/jobs/**/*.py"
  - "backend/api/**/*.py"
---

# Library-scoped SQL filters every row by its Library

One PostgreSQL database and one data root serve every Library. PostgreSQL
forces row-level security on tables with a `library_id` column
(`docs/postgresql-architecture.md` §9.4 and `backend/AGENTS.md`, Library
isolation). A correctly scoped transaction has that additional protection.
Explicit Library predicates remain required; do not treat their omission as
proof of a cross-Library disclosure without tracing the actual scope.
`library_command` (`backend/domain/identity/library_scope.py`) checks the
actor, the capability, maintenance and the acted-on epoch. `library_query`
checks the actor and `READ_LIBRARY` and reads the current epoch. It does not
check maintenance or fence the read by epoch. Neither helper checks **row
scope**. `LibraryScope.execute` only checks that the text contains
`%(library_id)s`. The caller owns the predicates.

## What breaks the requirement

A Library-scoped table is a table with a `library_id` column, or
`prks.libraries` itself, whose key is `id`. A statement on `prks.libraries`
filters by `id = %(library_id)s` or joins on it. `updates_library=True` only
lets a command write or lock its own Library row. It never allows access to
another Library's row.

In added or changed SQL that touches a Library-scoped table:

- A table in the statement (each `FROM`/`JOIN` source, subquery, CTE, and the
  target of `UPDATE`/`DELETE`/`INSERT … SELECT`/`ON CONFLICT … DO UPDATE`) is
  not limited to the acting Library. A `JOIN` has to match `library_id` too
  (`t.library_id = k.library_id`), not just the id.
- `%(library_id)s` appears but filters nothing useful, for example only in the
  select list, on one table of a join, in an `OR` branch, or
  `%(library_id)s = %(library_id)s`.
- `scope.execute_unscoped(...)` or a raw `tx.execute(...)` reaches a
  Library-scoped table. `execute_unscoped` is only for statements on tables
  without a Library column (users, devices, instance) or for table-free
  expressions. `prks.libraries` is not such a table.
- A `library_id` comes from the request body, the query string, or a sync
  payload instead of `ctx.library_id`/the scope (`LibraryScope.execute`
  refuses a caller-supplied `library_id`. Don't work around that).
- A lookup by a globally unique id (Work, Asset, Tag, Concept…) assumes the id
  belongs to the acting Library and skips the `library_id` predicate.

Exceptions:

- Identity code that establishes the actor before a `LibraryScope` exists. It
  uses raw `tx.execute` with its own verified predicate:
  `authorization.py` `_browser_capabilities` (session, user and membership
  for `ctx.library_id`) and `_worker_capabilities` (live job lease),
  `sessions.resolve_session` (token digest), `RequestContext.for_job` (job
  and lease ids), and sign-in in `login.py` (`_library_of`: the requested
  Library only if the user is a member of it). A request-supplied Library is fine here only
  when a membership, session or lease row for that user proves it. A
  `library_id` that nothing verifies is still a violation.
- Job queue operations bound to a job and lease id (`backend/jobs/queue.py`
  `heartbeat`, `complete`, `fail`, `release`; `backend/jobs/runner.py` lease
  checks), and the instance-wide `claim` and `reap`.
- Object lifecycle reference checks that have to see every Library
  (`backend/domain/objects/lifecycle.py` `settle`, adoption collision checks),
  and instance-level maintenance (for example the search rebuild's walk over
  every row of `prks.libraries`).

Use the reviewed instance-scope boundary and caller registry when a block
must see other Libraries or NULL-Library rows, as specified in
`backend/AGENTS.md`. A comment alone is not authorization to widen scope.
Ordinary Library domain reads and writes have no exception.

## What satisfies it

Every Library-scoped table in the statement is filtered by
`%(library_id)s` (`id = %(library_id)s` on `prks.libraries`) or joined on
`library_id` to a table that is. The PR also adds
or extends a **cross-Library negative test** for each new or changed command
or query in `tests/pg/`: a second Library's actor neither sees the rows nor
changes them (a `not_found`/`None`/empty answer, with the first Library's
rows unchanged afterwards). Existing tests show the pattern:
`test_another_librarys_concepts_are_invisible_and_untouchable`
(`tests/pg/test_concepts.py`) and
`test_another_librarys_id_is_refused_unledgered` in the `*_sync.py` tests.

## Example

Incorrect: the join and subquery omit the required explicit Library
predicates. Row-level security still applies in a correctly scoped transaction.

```python
_OWNER_SQL: LiteralString = """
SELECT k.tag_id, t.name
FROM prks.tag_keys k
JOIN prks.tags t ON t.id = k.tag_id
WHERE k.library_id = %(library_id)s
  AND k.tag_id IN (SELECT tag_id FROM prks.work_tags WHERE work_id = %(work_id)s)
"""
```

Correct: every source is limited to the acting Library.

```python
_OWNER_SQL: LiteralString = """
SELECT k.tag_id, t.name
FROM prks.tag_keys k
JOIN prks.tags t ON t.library_id = k.library_id AND t.id = k.tag_id
WHERE k.library_id = %(library_id)s
  AND k.tag_id IN (SELECT tag_id FROM prks.work_tags
                   WHERE library_id = %(library_id)s AND work_id = %(work_id)s)
"""
```

## Why it matters

Library data is private to its members (#310). Explicit predicates and
row-level security are complementary isolation controls. Tests that use
only one Library cannot establish the cross-Library isolation contract.
`backend/AGENTS.md` ("Layout", `backend/domain/identity/`) asks for the predicate and
the negative test on every command and query.
