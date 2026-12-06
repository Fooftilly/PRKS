"""Constraints of the PG-2 core tables (#624, §6.2, §6.6, §12.1)."""

from __future__ import annotations

import uuid

import psycopg

from tests.pg.harness import PostgresTestCase, fetch_one

ROOT_ID = "SR-" + "a" * 32
LIB = "LIB-" + "1" * 32
USER = "U-" + "2" * 32
RUNNING_COLUMNS = "state, attempts, lease_id, locked_by, locked_until"
RUNNING_VALUES = "'running', 1, gen_random_uuid(), 'w', now()"


class CoreSchemaTests(PostgresTestCase):
    def setUp(self) -> None:
        self.conn = self.connect()
        self.addCleanup(self.conn.rollback)

    def refused(self, error: type[psycopg.Error], statement: str, params: tuple[object, ...] = ()) -> None:
        with self.assertRaises(error):
            with self.conn.transaction():
                self.conn.execute(statement.encode(), params)

    def instance(self, instance_id: str) -> None:
        self.conn.execute(
            "INSERT INTO prks.instance (id, storage_root_id, setup_state, testing) "
            "VALUES (%s, %s, 'bootstrapping', true)",
            (instance_id, ROOT_ID),
        )

    def library_and_owner(self) -> None:
        self.conn.execute("INSERT INTO prks.libraries (id, name) VALUES (%s, 'L')", (LIB,))
        self.conn.execute(
            "INSERT INTO prks.users (id, login_name, display_name) VALUES (%s, 'owner', 'Owner')",
            (USER,),
        )
        self.conn.execute(
            "INSERT INTO prks.library_memberships VALUES (%s, %s, 'owner')", (LIB, USER)
        )

    def test_instance_is_a_singleton_with_start_pairing_columns(self) -> None:
        self.instance("IN-" + "A" * 32)
        row = fetch_one(
            self.conn.execute(
                "SELECT start_generation, start_token, prev_start_token FROM prks.instance"
            )
        )
        self.assertEqual(row, (0, None, None))
        self.conn.execute(
            "UPDATE prks.instance SET start_generation = 1, start_token = 't1', prev_start_token = NULL"
        )
        self.refused(
            psycopg.errors.UniqueViolation,
            "INSERT INTO prks.instance (id, storage_root_id, setup_state, testing) "
            "VALUES (%s, %s, 'ready', true)",
            ("IN-" + "B" * 32, ROOT_ID),
        )
        self.refused(psycopg.errors.CheckViolation, "UPDATE prks.instance SET start_generation = -1")
        self.refused(psycopg.errors.CheckViolation, "UPDATE prks.instance SET setup_state = 'serving'")

    def test_id_formats_are_checked(self) -> None:
        for statement, params in (
            ("INSERT INTO prks.instance (id, storage_root_id, setup_state, testing) "
             "VALUES (%s, %s, 'ready', true)", ("IN-" + "a" * 32, ROOT_ID)),
            ("INSERT INTO prks.instance (id, storage_root_id, setup_state, testing) "
             "VALUES (%s, %s, 'ready', true)", ("IN-" + "A" * 32, "SR-short")),
            ("INSERT INTO prks.libraries (id, name) VALUES (%s, 'L')", ("LIB-" + "1" * 8,)),
            ("INSERT INTO prks.users (id, login_name, display_name) VALUES (%s, 'x', 'x')", ("W-" + "1" * 32,)),
        ):
            with self.subTest(params=params):
                self.refused(psycopg.errors.CheckViolation, statement, params)

    def test_session_needs_and_follows_its_membership(self) -> None:
        self.library_and_owner()
        insert = (
            "INSERT INTO prks.sessions (token_sha256, user_id, library_id, expires_at) "
            "VALUES (%s, %s, %s, now() + interval '1 day')"
        )
        self.refused(psycopg.errors.ForeignKeyViolation, insert, (b"x" * 32, "U-" + "9" * 32, LIB))
        self.conn.execute(insert.encode(), (b"t" * 32, USER, LIB))
        session_id = fetch_one(self.conn.execute("SELECT id FROM prks.sessions"))[0]
        self.assertEqual(session_id.version, 7)  # uuidv7()
        self.conn.execute("DELETE FROM prks.library_memberships")
        self.assertEqual(fetch_one(self.conn.execute("SELECT count(*) FROM prks.sessions"))[0], 0)

    def test_job_epoch_follows_library_and_queued_dedupe_is_unique(self) -> None:
        self.library_and_owner()
        self.refused(
            psycopg.errors.CheckViolation,
            "INSERT INTO prks.jobs (library_id, kind) VALUES (%s, 'search.rebuild')",
            (LIB,),
        )
        self.refused(
            psycopg.errors.CheckViolation,
            "INSERT INTO prks.jobs (library_epoch, kind) VALUES (1, 'jobs.prune')",
        )
        insert = (
            "INSERT INTO prks.jobs (library_id, library_epoch, kind, dedupe_key, state) "
            "VALUES (%s, 1, 'search.rebuild', 'all', %s)"
        )
        self.conn.execute(insert.encode(), (LIB, "queued"))
        self.conn.execute(  # a running twin is allowed
            "INSERT INTO prks.jobs (library_id, library_epoch, kind, dedupe_key, " + RUNNING_COLUMNS + ") "
            "VALUES (%s, 1, 'search.rebuild', 'all', " + RUNNING_VALUES + ")", (LIB,))
        self.refused(psycopg.errors.UniqueViolation, insert, (LIB, "queued"))
        self.refused(psycopg.errors.CheckViolation, insert, (LIB, "paused"))

    def test_one_running_job_per_singleton_key(self) -> None:
        running = (
            "INSERT INTO prks.jobs (kind, singleton_key, " + RUNNING_COLUMNS + ") "
            "VALUES ('objects.sweep', 'sweep', " + RUNNING_VALUES + ")"
        )
        self.conn.execute(running.encode())
        self.conn.execute("INSERT INTO prks.jobs (kind, singleton_key) VALUES ('objects.sweep', 'sweep')")
        self.refused(psycopg.errors.UniqueViolation, running)

    def test_job_columns_agree_with_the_state(self) -> None:
        held = "gen_random_uuid(), 'w', now()"
        insert = (
            "INSERT INTO prks.jobs (kind, state, attempts, max_attempts, lease_id, locked_by, locked_until,"
            " finished_at) VALUES ('test.kind', %s, %s, %s, {lease}, {finished})"
        )
        valid = [
            (insert.format(lease="NULL, NULL, NULL", finished="NULL"), ("queued", 0, 3)),
            (insert.format(lease="NULL, NULL, NULL", finished="NULL"), ("queued", 3, 3)),
            (insert.format(lease=held, finished="NULL"), ("running", 1, 3)),
            (insert.format(lease="NULL, NULL, NULL", finished="now()"), ("succeeded", 1, 3)),
            (insert.format(lease="NULL, NULL, NULL", finished="now()"), ("failed", 3, 3)),
            (insert.format(lease="NULL, NULL, NULL", finished="now()"), ("cancelled", 0, 3)),
        ]
        for statement, params in valid:
            self.conn.execute(statement.encode(), params)
        invalid = {
            "running without a lease": (insert.format(lease="NULL, NULL, NULL", finished="NULL"), ("running", 1, 3)),
            "running without a claim": (insert.format(lease=held, finished="NULL"), ("running", 0, 3)),
            "running with an end": (insert.format(lease=held, finished="now()"), ("running", 1, 3)),
            "queued with a lease": (insert.format(lease=held, finished="NULL"), ("queued", 0, 3)),
            "queued with an end": (insert.format(lease="NULL, NULL, NULL", finished="now()"), ("queued", 0, 3)),
            "ended with a lease": (insert.format(lease=held, finished="now()"), ("failed", 3, 3)),
            "ended without an end": (insert.format(lease="NULL, NULL, NULL", finished="NULL"), ("succeeded", 1, 3)),
            "succeeded without a claim": (insert.format(lease="NULL, NULL, NULL", finished="now()"), ("succeeded", 0, 3)),
            "a lease without its worker": (
                insert.format(lease="gen_random_uuid(), NULL, now()", finished="NULL"), ("running", 1, 3)),
            "a lease without its end": (
                insert.format(lease="gen_random_uuid(), 'w', NULL", finished="NULL"), ("running", 1, 3)),
            "a worker without a lease": (insert.format(lease="NULL, 'w', NULL", finished="NULL"), ("queued", 0, 3)),
            "more claims than allowed": (insert.format(lease="NULL, NULL, NULL", finished="NULL"), ("queued", 4, 3)),
            "a negative claim count": (insert.format(lease="NULL, NULL, NULL", finished="NULL"), ("queued", -1, 3)),
            "no claim allowed": (insert.format(lease="NULL, NULL, NULL", finished="NULL"), ("queued", 0, 0)),
        }
        for name, (statement, params) in invalid.items():
            with self.subTest(name):
                self.refused(psycopg.errors.CheckViolation, statement, params)

    def test_sync_ledger_references_device_user_and_library(self) -> None:
        self.library_and_owner()
        device = uuid.uuid4()
        self.conn.execute("INSERT INTO prks.devices (id, user_id) VALUES (%s, %s)", (device, USER))
        insert = (
            "INSERT INTO prks.sync_operations (op_id, library_id, device_id, user_id, operation_type, "
            "entity_type, entity_id, request_sha256, status, http_status, result) "
            "VALUES (%s, %s, %s, %s, 'CREATE_TAG', 'tag', 'T-1', %s, 'applied', 200, '{}')"
        )
        self.conn.execute(insert.encode(), (uuid.uuid4(), LIB, device, USER, b"h" * 32))
        self.refused(
            psycopg.errors.ForeignKeyViolation, insert, (uuid.uuid4(), LIB, uuid.uuid4(), USER, b"h" * 32)
        )
        self.conn.execute(
            "INSERT INTO prks.entity_revisions (library_id, scope_type, scope_id, revision) "
            "VALUES (%s, 'tag', '[\"T-1\"]', 0)",
            (LIB,),
        )
        self.refused(
            psycopg.errors.UniqueViolation,
            "INSERT INTO prks.entity_revisions (library_id, scope_type, scope_id, revision) "
            "VALUES (%s, 'tag', '[\"T-1\"]', 1)",
            (LIB,),
        )
        self.refused(
            psycopg.errors.CheckViolation,
            "UPDATE prks.entity_revisions SET revision = -1",
        )


# Each foreign key whose two tables both have a ``library_id`` column, with its
# (local, referenced) column pairs in key order. Keys that partitions inherit
# from their parent are left out: the parent's key is the one declared.
LIBRARY_FOREIGN_KEYS_SQL = """
SELECT k.conrelid::regclass::text AS child, k.confrelid::regclass::text AS parent, k.conname,
       array(SELECT ARRAY[ca.attname::text, pa.attname::text]
               FROM unnest(k.conkey, k.confkey) WITH ORDINALITY u(c, p, i)
               JOIN pg_attribute ca ON ca.attrelid = k.conrelid AND ca.attnum = u.c
               JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = u.p
              ORDER BY u.i) AS pairs
  FROM pg_constraint k
 WHERE k.contype = 'f' AND k.conparentid = 0
   AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.conrelid
                AND a.attname = 'library_id' AND NOT a.attisdropped)
   AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.confrelid
                AND a.attname = 'library_id' AND NOT a.attisdropped)
 ORDER BY 1, 3
"""


class LibraryForeignKeyTests(PostgresTestCase):
    def test_a_key_between_library_tables_matches_library_id_to_library_id(self) -> None:
        with self.connect() as conn:
            keys = conn.execute(LIBRARY_FOREIGN_KEYS_SQL).fetchall()
        self.assertTrue(keys)
        for child, parent, name, pairs in keys:
            with self.subTest(constraint=f"{child}.{name}", parent=parent):
                self.assertIn(["library_id", "library_id"], pairs,
                              "a row could reference another Library's row")
