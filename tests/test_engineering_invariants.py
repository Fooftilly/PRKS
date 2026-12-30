"""Regression tests for scripts/check_invariants.py."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from scripts import check_invariants as checker
from scripts.invariants import allowlist_entries, pyright_slice

_ROOT = Path(__file__).resolve().parents[1]


class EngineeringInvariantTests(unittest.TestCase):
    def test_blocks_shutil_copy2_module_alias(self):
        findings = checker.check_source(
            "import shutil as s\ns.copy2('a', 'b')\n",
            "backend/example.py",
        )
        self.assertEqual([f.code for f in findings], ["INV-STORAGE-001"])

    def test_library_isolation_settings_live_only_in_their_module(self):
        """INV-RLS-001: scope settings go through backend/db/library_isolation.py (#1601)."""
        cases = {
            "instance scope": "X = \"SELECT set_config('prks.scope', 'instance', true)\"\n",
            "connection option": "X = '-c prks.scope=instance'\n",
            "library by set_config": "X = \"SELECT set_config('prks.library_id', %s, true)\"\n",
            "library by SET LOCAL": "X = 'SET LOCAL prks.library_id = 1'\n",
            "library connection option": "X = '-c prks.library_id=L-a'\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                codes = [f.code for f in checker.check_source(source, "backend/new_feature.py")]
                self.assertEqual(codes, ["INV-RLS-001"])
                self.assertEqual(checker.check_source(source, "backend/db/library_isolation.py"), [])
        allowed = (
            '"""Entered with prks.scope through enter_instance_scope."""\n'
            "X = \"SELECT current_setting('prks.library_id', true)\"\n"
        )
        self.assertEqual(checker.check_source(allowed, "backend/new_feature.py"), [])

    def test_owned_state_is_written_only_by_its_owner(self):
        """INV-OWNER-001: Library settings and a Work's updated_at have one writer each."""
        settings = "backend/domain/settings/app_settings.py"
        revisions = "backend/domain/works/revisions.py"
        metadata = "backend/domain/works/metadata.py"
        cases = {
            "settings delete": ("DELETE FROM prks.library_settings WHERE key = 'citation_style'", settings),
            "settings upsert": ("INSERT INTO prks.library_settings (library_id, key) VALUES (1, 2)", settings),
            "settings update": ("UPDATE prks.library_settings SET value = 1", settings),
            "settings quoted": ('DELETE FROM "prks"."library_settings" WHERE true', settings),
            "settings ONLY": ("DELETE FROM ONLY prks.library_settings WHERE true", settings),
            "settings comment": ("INSERT /* x */ INTO /* y */ prks.library_settings VALUES (1)", settings),
            "settings lower case": ("delete from library_settings where true", settings),
            "settings truncate list": ("TRUNCATE prks.tags, prks.library_settings", settings),
            "settings merge": ("MERGE INTO prks.library_settings s USING t ON true WHEN MATCHED THEN DELETE", settings),
            "work touch": ("UPDATE prks.works SET updated_at = now() WHERE id = 1", revisions),
            "work touch over lines": ("\nUPDATE prks.works\nSET title = 1,\n    updated_at = now()\nWHERE id = 1", metadata),
            "work touch through an alias": ("UPDATE prks.works AS w SET updated_at = now() WHERE w.id = 1", revisions),
            "work touch in a grouped target": ("UPDATE prks.works SET (title, updated_at) = ('New', now()) WHERE id = 1", metadata),
            "work touch ONLY": ("UPDATE ONLY prks.works SET updated_at = now() WHERE id = 1", revisions),
            "work touch quoted column": ('UPDATE prks.works SET "updated_at" = now() WHERE id = 1', revisions),
            "work touch quoted table": ('UPDATE "prks"."works" SET updated_at = now() WHERE id = 1', revisions),
            "work touch comment": ("UPDATE prks.works SET /* comment */ updated_at = now() WHERE id = 1", revisions),
            "work touch after a subquery": (
                "UPDATE prks.works SET seen = (SELECT max(x) FROM t WHERE a = 1), updated_at = now()", revisions),
            "work touch in an upsert": (
                "INSERT INTO prks.works (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET updated_at = now()", revisions),
            "work column composed": ("UPDATE prks.works SET {} = 1 WHERE id = 1", metadata),
            "work touch in a merge": (
                "merge into prks.works w using (select 1 as id) s on w.id = s.id "
                "when matched then update set updated_at = now()", revisions),
            "work touch in a later merge action": (
                "MERGE INTO prks.works w USING s ON true WHEN MATCHED AND w.x THEN UPDATE SET title = 1 "
                "WHEN MATCHED THEN UPDATE SET updated_at = now() WHEN NOT MATCHED THEN INSERT (a, b) VALUES (1, 2)",
                metadata),
            "work touch after a quoted semicolon": (
                "INSERT INTO prks.works (id, t) VALUES (1, 'a;b') ON CONFLICT (id) DO UPDATE SET updated_at = now()",
                revisions),
            "settings after an inheritance marker": ("TRUNCATE prks.tags *, prks.library_settings", settings),
            "settings through a quoted alias": ('update prks.library_settings as "s" set value = 1', settings),
            "work touch after a literal comment marker": (
                "INSERT INTO prks.works (id, title) VALUES (1, 'Title -- revised') "
                "ON CONFLICT (id) DO UPDATE SET updated_at = now()", revisions),
            "work touch after a literal block comment marker": (
                "INSERT INTO prks.works (id, title) VALUES (1, 'a /* b') "
                "ON CONFLICT (id) DO UPDATE SET title = 1 /* real */, updated_at = now()", revisions),
            "work touch in the outer upsert of a CTE": (
                "WITH t AS (INSERT INTO prks.tags (id) VALUES (1) ON CONFLICT (id) DO NOTHING RETURNING id) "
                "INSERT INTO prks.works (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET updated_at = now()", revisions),
            "work touch in a CTE": ("WITH u AS (UPDATE prks.works SET updated_at = now() RETURNING id) SELECT 1", revisions),
            "settings delete in a CTE": ("WITH d AS (DELETE FROM prks.library_settings RETURNING key) SELECT 1", settings),
            "settings copy": ("COPY prks.library_settings (key, value) FROM STDIN", settings),
            "work touch after IS DISTINCT FROM": (
                "UPDATE prks.works SET hidden = title IS DISTINCT FROM '', updated_at = now()", revisions),
            "work touch through a quoted alias": (
                'update prks.works as "w" set updated_at = now() where "w".library_id = %(library_id)s', revisions),
            "settings after a quoted row verb": (
                'WITH q AS (SELECT 1 AS "INSERT INTO prks.library_settings") '
                'DELETE FROM "prks"."library_settings" WHERE true', settings),
            "work touch after a $ inside a name": (
                "WITH t AS (SELECT 1 AS marker$$tag$) UPDATE prks.works SET updated_at = now()", revisions),
        }
        for label, (statement, owner) in cases.items():
            with self.subTest(case=label):
                source = "X = %r\n" % statement
                codes = [f.code for f in checker.check_source(source, "backend/domain/new_feature.py")]
                self.assertEqual(codes, ["INV-OWNER-001"])
                self.assertEqual(checker.check_source(source, owner), [])
        composed = {
            "f-string": 'X = f"UPDATE prks.works SET {column} = now()"\n',
            "plus chain": "X = {c: 'UPDATE prks.works SET ' + c + ' = 1, updated_at = now() WHERE id = 1' for c in C}\n",
            "psycopg": 'X = sql.SQL("UPDATE {} SET updated_at = now()").format(sql.Identifier("prks", "works"))\n',
            "psycopg delete": 'X = sql.SQL("DELETE FROM {} WHERE true").format(target)\n',
            "unreadable": "X = 'UPDATE prks.works SET updated_at + 1'\n",
            "unreadable lower case": "X = 'update prks.works w x set title = 1'\n",
            "table name composed in part": "X = f'DELETE FROM prks.library_{suffix} WHERE true'\n",
            "quoted composed table name": 'X = f\'DELETE FROM prks."{table}" WHERE true\'\n',
            "composed schema": "X = f'DELETE FROM {schema}.library_settings WHERE true'\n",
            "composed member of a grouped target": (
                'X = f"UPDATE prks.works SET (last_opened_at, {column}) = (now(), now()) WHERE true"\n'),
            "quoted composed member of a grouped target": (
                'X = f\'UPDATE prks.works SET (last_opened_at, "{column}") = (now(), now()) WHERE true\'\n'),
        }
        for label, source in composed.items():
            with self.subTest(case=label):
                codes = {f.code for f in checker.check_source(source, "backend/domain/new_feature.py")}
                self.assertEqual(codes, {"INV-OWNER-001"})
        restore = 'X = sql.SQL("DELETE FROM {} WHERE library_id = {}").format(target, lib)\n'
        self.assertEqual(checker.check_source(restore, "backend/domain/maintenance/restore.py"), [])
        allowed = (
            '"""UPDATE prks.works SET updated_at = now() in a docstring."""\n'
            "A = 'SELECT value FROM prks.library_settings'\n"
            "B = 'UPDATE prks.works SET last_opened_at = now() WHERE updated_at < now()'\n"
            "D = 'UPDATE prks.works SET last_opened_at = GREATEST(last_opened_at, updated_at) WHERE id = 1'\n"
            "F = 'UPDATE prks.works SET (title, abstract) = (updated_at::text, NULL) WHERE id = 1'\n"
            "C = 'UPDATE prks.assets SET updated_at = now()'\n"
            "G = 'INSERT INTO prks.works (id, updated_at) VALUES (1, now())'\n"
            "H = f'DELETE FROM derived.{table} WHERE true'\n"
            "I = 'SELECT 1 FROM prks.library_settings FOR UPDATE'\n"
            "J = 'Update the settings, then insert into the list'\n"
            "K = 'MERGE INTO prks.works w USING s ON true WHEN MATCHED THEN UPDATE SET title = 1'\n"
            "L = \"INSERT INTO prks.works (id, t) VALUES (1, 'a;b') ON CONFLICT (id) DO UPDATE SET title = 1\"\n"
            "M = 'INSERT INTO prks.works (id) VALUES (1); "
            "INSERT INTO prks.tags (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET updated_at = now()'\n"
            "N = 'TRUNCATE prks.tags *, prks.people'\n"
            "O = 'update prks.works as \"w\" set title = 1 where \"w\".id = 1'\n"
            "P = 'Could not update the Work; set it again'\n"
        )
        self.assertEqual(checker.check_source(allowed, "backend/domain/new_feature.py"), [])
        for statement in (
            "SELECT 'DELETE FROM prks.library_settings' AS example",
            "SELECT $q$UPDATE prks.works SET updated_at = now()$q$, E'it\\'s; DELETE FROM prks.library_settings'",
            "WITH inserted AS (INSERT INTO prks.works (id) VALUES (1) ON CONFLICT (id) DO NOTHING RETURNING id) "
            "INSERT INTO prks.playlists (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET updated_at = now()",
            "INSERT INTO prks.works (id, title) VALUES (1, 'Title -- revised') ON CONFLICT (id) DO UPDATE SET title = 'x'",
            "UPDATE prks.works SET title = 'set updated_at = now()' WHERE id = 1",
            "UPDATE prks.tags SET last_error = ARRAY[1, 2]::text",
            "COPY prks.library_settings TO STDOUT",
            'COPY "%s" TO STDOUT' % ('a""' * 40),
            'SELECT 1 AS "UPDATE", 2 AS "INSERT INTO prks.library_settings"',
            'UPDATE prks.works SET ("last,opened", title) = (now(), 1)',
            "Update",
        ):
            with self.subTest(allowed=statement):
                self.assertEqual(checker.check_source("X = %r\n" % statement, "backend/domain/new_feature.py"), [])
        derived = "X = f'UPDATE derived.{table} SET refreshed_at = now()'\n"
        self.assertEqual(checker.check_source(derived, "backend/domain/new_feature.py"), [])

    def test_research_state_and_jobs_are_written_only_by_their_owners(self):
        """INV-OWNER-001: Research tables, Projects, Passages, the job queue and processing drafts have their writing modules."""
        cases = {
            "concept": ("UPDATE prks.concepts SET name = 'x' WHERE id = 1", "backend/domain/research/concepts.py"),
            "concept alias": ("DELETE FROM prks.concept_aliases WHERE true", "backend/domain/research/concepts.py"),
            "concept key": ("INSERT INTO prks.concept_keys (key) VALUES (1)", "backend/domain/research/concepts.py"),
            "concept parent": ("DELETE FROM prks.concept_parents WHERE true", "backend/domain/research/concepts.py"),
            "position": ("UPDATE prks.positions SET name = 'x'", "backend/domain/research/positions.py"),
            "argument": ("UPDATE prks.arguments SET kind = 'stance'", "backend/domain/research/arguments.py"),
            "argument source": ("UPDATE prks.argument_sources SET work_id = 'W'", "backend/domain/research/arguments.py"),
            "argument target position": (
                "DELETE FROM prks.argument_target_positions WHERE true", "backend/domain/research/arguments.py"),
            "argument target argument": (
                "INSERT INTO prks.argument_target_arguments (argument_id) VALUES (1)",
                "backend/domain/research/arguments.py"),
            "draft tag insert": (
                "INSERT INTO prks.processing_item_tags (item_id, tag_id) VALUES (1, 2)",
                "backend/domain/processing/items.py"),
            "draft tag delete": (
                "DELETE FROM prks.processing_item_tags WHERE tag_id = 2", "backend/domain/processing/items.py"),
            "project": ("UPDATE prks.research_projects SET title = 't'", "backend/domain/projects/projects.py"),
            "question": ("DELETE FROM prks.research_questions WHERE true", "backend/domain/projects/questions.py"),
            "project link": (
                "UPDATE prks.research_project_links SET work_id = 'W'", "backend/domain/projects/links.py"),
            "note": ("UPDATE prks.notes SET body = 't'", "backend/domain/notes/notes.py"),
            "passage": ("UPDATE prks.passages SET work_id = 'W'", "backend/domain/passages/passages.py"),
            "draft role move": (
                "UPDATE prks.processing_item_roles SET person_id = 'P'", "backend/domain/processing/items.py"),
            "draft text": (
                "UPDATE prks.processing_item_drafts SET title = 't'", "backend/domain/processing/items.py"),
            "draft created": (
                "INSERT INTO prks.processing_item_drafts (item_id) VALUES (1)", "backend/domain/processing/uploads.py"),
            "item revision": (
                "UPDATE prks.processing_items SET revision = revision + 1", "backend/domain/processing/items.py"),
            "imported Work": (
                "UPDATE prks.processing_items SET imported_work_id = 'W'", "backend/domain/processing/imports.py"),
            "job": ("UPDATE prks.jobs SET state = 'done'", "backend/jobs/queue.py"),
            "job prune": ("DELETE FROM prks.jobs WHERE true", "backend/jobs/prune.py"),
        }
        for label, (statement, owner) in cases.items():
            with self.subTest(case=label):
                source = "X = %r\n" % statement
                for elsewhere in ("backend/domain/works/merge.py", "backend/domain/people/merge.py",
                                  "backend/jobs/worker.py", "backend/domain/organization/tags.py"):
                    codes = [f.code for f in checker.check_source(source, elsewhere)]
                    self.assertEqual(codes, ["INV-OWNER-001"])
                self.assertEqual(checker.check_source(source, owner), [])
        reads = "X = 'SELECT id FROM prks.arguments WHERE id = 1 FOR NO KEY UPDATE'\n"
        self.assertEqual(checker.check_source(reads, "backend/domain/works/merge.py"), [])
        draft_reads = "X = 'SELECT tag_id FROM prks.processing_item_tags WHERE item_id = 1'\n"
        self.assertEqual(checker.check_source(draft_reads, "backend/domain/organization/tags.py"), [])

    def test_blocks_banned_callables_stored_on_attributes(self):
        """``self.cp = shutil.copy2; self.cp(...)`` keeps the callable's identity."""
        cases = {
            "copy2": ("import shutil\n", "shutil.copy2", "INV-STORAGE-001"),
            "os_replace": ("import os\n", "os.replace", "INV-DURABILITY-001"),
            "os_fsync": ("import os\n", "os.fsync", "INV-DURABILITY-002"),
        }
        for label, (imports, callable_name, code) in cases.items():
            with self.subTest(case=label):
                source = (
                    imports
                    + "class Pub:\n"
                    + "    def publish(self, a, b):\n"
                    + f"        self.fn = {callable_name}\n"
                    + "        self.fn(a, b)\n"
                )
                codes = [f.code for f in checker.check_source(source, "backend/new_feature.py")]
                self.assertEqual(codes, [code])

    def test_blocks_modules_stored_on_attributes(self):
        """``self.s = shutil; self.s.copy2(...)`` keeps the module identity."""
        cases = {
            "copy2": ("shutil", "copy2", "INV-STORAGE-001"),
            "os_replace": ("os", "replace", "INV-DURABILITY-001"),
            "os_fsync": ("os", "fsync", "INV-DURABILITY-002"),
        }
        for label, (module, attr, code) in cases.items():
            with self.subTest(case=label):
                source = (
                    f"import {module}\n"
                    "class Pub:\n"
                    "    def publish(self, a, b):\n"
                    f"        self.m = {module}\n"
                    f"        self.m.{attr}(a, b)\n"
                    "        m = self.m\n"
                    f"        m.{attr}(a, b)\n"
                )
                codes = [f.code for f in checker.check_source(source, "backend/new_feature.py")]
                self.assertEqual(codes, [code, code])

    def test_blocks_constant_getattr_banned_callables(self):
        cases = {
            "copy2": ("shutil", "copy2", "INV-STORAGE-001"),
            "os_replace": ("os", "replace", "INV-DURABILITY-001"),
        }
        for label, (module, attr, code) in cases.items():
            with self.subTest(case=label):
                source = f"import {module}\ndef f(a, b):\n    getattr({module}, '{attr}')(a, b)\n"
                codes = [f.code for f in checker.check_source(source, "backend/new_feature.py")]
                self.assertEqual(codes, [code])

    def test_blocks_saved_and_path_constant_getattr(self):
        cases = {
            "saved_copy2": (
                "import shutil\ndef f(a, b):\n    cp = getattr(shutil, 'copy2')\n    cp(a, b)\n",
                ["INV-STORAGE-001"],
            ),
            "path_instance_replace": (
                "from pathlib import Path\ndef f(a, b):\n    getattr(Path(a), 'replace')(b)\n",
                ["INV-DURABILITY-001"],
            ),
            "saved_os_replace": (
                "import os\ndef f(a, b):\n    rep = getattr(os, 'replace')\n    rep(a, b)\n",
                ["INV-DURABILITY-001"],
            ),
            "walrus_getattr_copy2": (
                "import shutil\ndef f(a, b):\n    (cp := getattr(shutil, 'copy2'))(a, b)\n",
                ["INV-STORAGE-001"],
            ),
            "walrus_attribute_copy2": (
                "import shutil\ndef f(a, b):\n    (cp := shutil.copy2)(a, b)\n",
                ["INV-STORAGE-001"],
            ),
            "walrus_os_replace": (
                "import os\ndef f(a, b):\n    (rep := os.replace)(a, b)\n",
                ["INV-DURABILITY-001"],
            ),
            "walrus_getattr_fsync": (
                "import os\ndef f(fd):\n    (fn := getattr(os, 'fsync'))(fd)\n",
                ["INV-DURABILITY-002"],
            ),
            "inline_partial_copy2": (
                "import functools, shutil\ndef f(a, b):\n    functools.partial(shutil.copy2)(a, b)\n",
                ["INV-STORAGE-001"],
            ),
            "walrus_inline_partial_copy2": (
                "import functools, shutil\ndef f(a, b):\n    (cp := functools.partial(shutil.copy2))(a, b)\n",
                ["INV-STORAGE-001"],
            ),
            "inline_partial_os_replace": (
                "import functools, os\ndef f(a, b):\n    functools.partial(os.replace)(a, b)\n",
                ["INV-DURABILITY-001"],
            ),
            "inline_partial_fsync": (
                "import functools, os\ndef f(fd):\n    functools.partial(os.fsync)(fd)\n",
                ["INV-DURABILITY-002"],
            ),
            "path_class_replace": (
                "from pathlib import Path\ndef f(a, b):\n    getattr(Path, 'replace')(Path(a), b)\n",
                ["INV-DURABILITY-001"],
            ),
        }
        for label, (source, expected) in cases.items():
            with self.subTest(case=label):
                codes = [f.code for f in checker.check_source(source, "backend/new_feature.py")]
                self.assertEqual(codes, expected)

    def test_blocks_direct_import_alias(self):
        findings = checker.check_source(
            "from shutil import copyfile as cp\ncp('a', 'b')\n",
            "backend/example.py",
        )
        self.assertEqual([f.code for f in findings], ["INV-STORAGE-001"])

    def test_alias_reuse_across_functions_keeps_storage_violation(self):
        """Same alias may bind shutil in one function and os in another.

        A tree-wide final alias map would let the later binding overwrite the
        earlier one and misclassify (or drop) INV-STORAGE-001.
        """
        source_copy_first = (
            "def publish():\n"
            "    import shutil as s\n"
            "    s.copy2('a', 'b')\n"
            "\n"
            "def commit():\n"
            "    import os as s\n"
            "    s.replace('a', 'b')\n"
        )
        source_replace_first = (
            "def commit():\n"
            "    import os as s\n"
            "    s.replace('a', 'b')\n"
            "\n"
            "def publish():\n"
            "    import shutil as s\n"
            "    s.copy2('a', 'b')\n"
        )
        cases = (
            ("copy_then_replace", source_copy_first),
            ("replace_then_copy", source_replace_first),
        )
        for label, source in cases:
            with self.subTest(order=label):
                findings = checker.check_source(source, "backend/example.py")
                codes = sorted(f.code for f in findings)
                self.assertEqual(
                    codes,
                    ["INV-DURABILITY-001", "INV-STORAGE-001"],
                )

    def test_import_os_path_still_binds_os_for_replace(self):
        """``import os.path`` binds the name ``os``; dotted ``as`` must not."""
        findings = checker.check_source(
            "import os.path\nos.replace('a', 'b')\n",
            "backend/new_feature.py",
        )
        self.assertEqual([f.code for f in findings], ["INV-DURABILITY-001"])
        aliased = checker.check_source(
            "import os.path as p\nos.replace('a', 'b')\n",
            "backend/new_feature.py",
        )
        # ``os`` was never bound; ``os.replace`` is an unresolved Name path.
        self.assertEqual(aliased, [])

    def test_import_resolution_honors_deferred_imports_and_shadowing(self):
        """The shared lexical model also serves the os/shutil invariants."""
        deferred = checker.check_source(
            "def commit():\n    os.replace('a', 'b')\n\nimport os\n",
            "backend/new_feature.py",
        )
        self.assertEqual([f.code for f in deferred], ["INV-DURABILITY-001"])
        shadowed = checker.check_source(
            "import shutil\ndef publish(shutil):\n    shutil.copy2('a', 'b')\n",
            "backend/new_feature.py",
        )
        self.assertEqual(shadowed, [])

    def test_replace_is_allowed_only_at_approved_boundary(self):
        allowed = checker.check_source(
            "import os\nos.replace('a', 'b')\n",
            "backend/storage/fs_durability.py",
        )
        derived = checker.check_source(
            "import os\nos.replace('a', 'b')\n",
            "backend/media/derived_cache_publish.py",
        )
        blocked = checker.check_source(
            "import os\nos.replace('a', 'b')\n",
            "backend/new_feature.py",
        )
        # HTTP adapter must not be a file-level escape hatch.
        blocked_server = checker.check_source(
            "import os\nos.replace('a', 'b')\n",
            "backend/server.py",
        )
        self.assertEqual(allowed, [])
        self.assertEqual(derived, [])
        self.assertEqual([f.code for f in blocked], ["INV-DURABILITY-001"])
        self.assertEqual([f.code for f in blocked_server], ["INV-DURABILITY-001"])

    def test_fsync_is_allowed_only_at_approved_boundary(self):
        allowed = checker.check_source(
            "from os import fsync\nfsync(1)\n",
            "backend/storage/fs_durability.py",
        )
        blocked_feature = checker.check_source(
            "from os import fsync as sync\nsync(1)\n",
            "backend/new_feature.py",
        )
        # The StorageBackend must not be an fsync island: bare os.fsync there
        # is still INV-DURABILITY-002 (use fsync_open_file / fsync_directory).
        blocked_pdf = checker.check_source(
            "from os import fsync\nfsync(1)\n",
            "backend/storage/objects.py",
        )
        self.assertEqual(allowed, [])
        self.assertEqual([f.code for f in blocked_feature], ["INV-DURABILITY-002"])
        self.assertEqual([f.code for f in blocked_pdf], ["INV-DURABILITY-002"])

    # --- INV-BACKUP-001: ZipFile.extractall() ------------------------------

    def _backup_codes(self, source: str, relpath: str = "backend/example.py") -> list[str]:
        return [f.code for f in checker.check_source(source, relpath)]

    def test_blocks_zipfile_extractall_binding_forms(self):
        """Every realistic ZipFile import/binding shape must fail the gate."""
        cases = {
            "module_with": (
                "import zipfile\n"
                "with zipfile.ZipFile(path) as archive:\n"
                "    archive.extractall(dest)\n"
            ),
            "module_alias_with": (
                "import zipfile as z\n"
                "with z.ZipFile(path) as archive:\n"
                "    archive.extractall(dest)\n"
            ),
            "from_import_with": (
                "from zipfile import ZipFile\n"
                "with ZipFile(path) as archive:\n"
                "    archive.extractall(dest)\n"
            ),
            "class_alias_assign": (
                "from zipfile import ZipFile as Z\n"
                "archive = Z(path)\n"
                "archive.extractall(dest)\n"
            ),
            "module_assign": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "archive.extractall(dest)\n"
            ),
            "module_chained": (
                "import zipfile\n"
                "zipfile.ZipFile(path).extractall(dest)\n"
            ),
            "from_import_chained": (
                "from zipfile import ZipFile\n"
                "ZipFile(path).extractall(dest)\n"
            ),
            "annotated_assign": (
                "import zipfile\n"
                "archive: zipfile.ZipFile = zipfile.ZipFile(path)\n"
                "archive.extractall(dest)\n"
            ),
            "attribute_returned_before_the_method_that_sets_it": (
                "import zipfile\n"
                "class Reader:\n"
                "    def unpack(self, dest):\n"
                "        self._archive().extractall(dest)\n"
                "    def _archive(self):\n"
                "        return self.archive\n"
                "    def open(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
            ),
            "walrus": (
                "import zipfile\n"
                "if (archive := zipfile.ZipFile(path)):\n"
                "    archive.extractall(dest)\n"
            ),
            "multi_item_with": (
                "import zipfile\n"
                "with open(log) as fh, zipfile.ZipFile(path) as archive:\n"
                "    archive.extractall(dest)\n"
            ),
            "async_with": (
                "import zipfile\n"
                "async def restore():\n"
                "    async with zipfile.ZipFile(path) as archive:\n"
                "        archive.extractall(dest)\n"
            ),
            "annotated_parameter": (
                "import zipfile\n"
                "def restore(archive: zipfile.ZipFile, dest):\n"
                "    archive.extractall(dest)\n"
            ),
            "optional_parameter": (
                "from __future__ import annotations\n"
                "from zipfile import ZipFile\n"
                "def restore(archive: ZipFile | None, dest):\n"
                "    archive.extractall(dest)\n"
            ),
            "string_annotation_parameter": (
                "import zipfile\n"
                "def restore(archive: 'zipfile.ZipFile', dest):\n"
                "    archive.extractall(dest)\n"
            ),
            "unbound_method_via_module": (
                "import zipfile\n"
                "zipfile.ZipFile.extractall(archive, dest)\n"
            ),
            "unbound_method_via_class_alias": (
                "from zipfile import ZipFile as Z\n"
                "Z.extractall(archive, dest)\n"
            ),
            "method_reference_escape": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "extract = archive.extractall\n"
                "extract(dest)\n"
            ),
            "getattr_literal": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "getattr(archive, 'extractall')(dest)\n"
            ),
            "pyzipfile_subclass": (
                "import zipfile\n"
                "with zipfile.PyZipFile(path) as archive:\n"
                "    archive.extractall(dest)\n"
            ),
            "import_inside_function": (
                "def restore(path, dest):\n"
                "    import zipfile as zf_mod\n"
                "    with zf_mod.ZipFile(path) as archive:\n"
                "        archive.extractall(dest)\n"
            ),
            "closure_reads_enclosing_binding": (
                "import zipfile\n"
                "def restore(path, dest):\n"
                "    archive = zipfile.ZipFile(path)\n"
                "    def run():\n"
                "        archive.extractall(dest)\n"
                "    run()\n"
            ),
            # Function bodies run after the module finished importing.
            "deferred_module_import": (
                "def restore(path, dest):\n"
                "    zipfile.ZipFile(path).extractall(dest)\n"
                "\n"
                "import zipfile\n"
            ),
            # Class attributes are not visible to method bodies by bare name.
            "class_attribute_does_not_hide_module_archive": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "class Restore:\n"
                "    archive = None\n"
                "    def run(self, dest):\n"
                "        archive.extractall(dest)\n"
            ),
            "wildcard_import": (
                "from zipfile import *\n"
                "archive = ZipFile(path)\n"
                "archive.extractall(dest)\n"
            ),
            "tuple_unpacking": (
                "import zipfile\n"
                "archive, label = zipfile.ZipFile(path), 'backup'\n"
                "archive.extractall(dest)\n"
            ),
            "loop_over_constructors": (
                "import zipfile\n"
                "for archive in (zipfile.ZipFile(a), zipfile.ZipFile(b)):\n"
                "    archive.extractall(dest)\n"
            ),
            "comprehension_over_constructors": (
                "import zipfile\n"
                "[a.extractall(dest) for a in (zipfile.ZipFile(path),)]\n"
            ),
            # Only a definite rebinding clears the archive classification.
            "conditional_rebinding_keeps_archive": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "if staged:\n"
                "    archive = load_bundle()\n"
                "archive.extractall(dest)\n"
            ),
            "loop_carried_binding": (
                "import zipfile\n"
                "def restore(paths, dest):\n"
                "    for path in paths:\n"
                "        if ready:\n"
                "            archive.extractall(dest)\n"
                "        archive = zipfile.ZipFile(path)\n"
            ),
            "class_alias_by_assignment": (
                "import zipfile\n"
                "Z = zipfile.ZipFile\n"
                "Z(path).extractall(dest)\n"
            ),
            "getattr_on_class": (
                "from zipfile import ZipFile\n"
                "getattr(ZipFile, 'extractall')(archive, dest)\n"
            ),
            # Instance / object attribute ownership shapes.
            "self_attribute_same_method": (
                "import zipfile\n"
                "class Restore:\n"
                "    def run(self, path, dest):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "        self.archive.extractall(dest)\n"
            ),
            "self_attribute_assigned_in_init": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest):\n"
                "        self.archive.extractall(dest)\n"
            ),
            "self_attribute_method_before_init": (
                "import zipfile\n"
                "class Restore:\n"
                "    def run(self, dest):\n"
                "        self.archive.extractall(dest)\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
            ),
            "self_attribute_with_target": (
                "import zipfile\n"
                "class Restore:\n"
                "    def open(self, path):\n"
                "        with zipfile.ZipFile(path) as self.archive:\n"
                "            pass\n"
                "    def run(self, dest):\n"
                "        self.archive.extractall(dest)\n"
            ),
            "self_attribute_annotated": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive: zipfile.ZipFile = open_archive(path)\n"
                "    def run(self, dest):\n"
                "        self.archive.extractall(dest)\n"
            ),
            "class_attribute_annotation": (
                "import zipfile\n"
                "class Restore:\n"
                "    archive: zipfile.ZipFile\n"
                "    def run(self, dest):\n"
                "        self.archive.extractall(dest)\n"
            ),
            "classmethod_cls_attribute": (
                "import zipfile\n"
                "class Restore:\n"
                "    archive = zipfile.ZipFile('backup.zip')\n"
                "    @classmethod\n"
                "    def run(cls, dest):\n"
                "        cls.archive.extractall(dest)\n"
            ),
            "self_attribute_via_local_alias": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest):\n"
                "        archive = self.archive\n"
                "        archive.extractall(dest)\n"
            ),
            "self_attribute_in_method_closure": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest):\n"
                "        def go():\n"
                "            self.archive.extractall(dest)\n"
                "        go()\n"
            ),
            "self_attribute_from_same_module_base": (
                "import zipfile\n"
                "class Base:\n"
                "    def __init__(self, path):\n"
                "        self._zf = zipfile.ZipFile(path)\n"
                "class Restore(Base):\n"
                "    def run(self, dest):\n"
                "        self._zf.extractall(dest)\n"
            ),
            "object_attribute_in_function": (
                "import zipfile\n"
                "def restore(holder, path, dest):\n"
                "    holder.archive = zipfile.ZipFile(path)\n"
                "    holder.archive.extractall(dest)\n"
            ),
            # Control flow: later loop iterations, handlers and match arms.
            "for_loop_carried_over_prior_binding": (
                "import zipfile\n"
                "prev = None\n"
                "for path in paths:\n"
                "    if prev is not None:\n"
                "        prev.extractall(dest)\n"
                "    prev = zipfile.ZipFile(path)\n"
            ),
            "while_loop_carried_over_prior_binding": (
                "import zipfile\n"
                "prev = None\n"
                "while more():\n"
                "    if prev is not None:\n"
                "        prev.extractall(dest)\n"
                "    prev = zipfile.ZipFile(next_path())\n"
            ),
            "try_handler_sees_body_binding": (
                "import zipfile\n"
                "archive = load_bundle()\n"
                "try:\n"
                "    archive = zipfile.ZipFile(path)\n"
                "    validate()\n"
                "except OSError:\n"
                "    archive.extractall(dest)\n"
            ),
            "match_case_binding": (
                "import zipfile\n"
                "archive = load_bundle()\n"
                "match kind:\n"
                "    case 'zip':\n"
                "        archive = zipfile.ZipFile(path)\n"
                "archive.extractall(dest)\n"
            ),
            # Scope declarations and escaping walrus targets.
            "global_declared_module_later_rebound": (
                "import zipfile\n"
                "def restore(path, dest):\n"
                "    global zipfile\n"
                "    zipfile.ZipFile(path).extractall(dest)\n"
                "    zipfile = None\n"
            ),
            "global_archive_assigned_in_other_function": (
                "import zipfile\n"
                "archive = None\n"
                "def open_archive(path):\n"
                "    global archive\n"
                "    archive = zipfile.ZipFile(path)\n"
                "def restore(dest):\n"
                "    archive.extractall(dest)\n"
            ),
            "nonlocal_archive_assigned_in_closure": (
                "import zipfile\n"
                "def restore(path, dest):\n"
                "    archive = None\n"
                "    def open_archive():\n"
                "        nonlocal archive\n"
                "        archive = zipfile.ZipFile(path)\n"
                "    open_archive()\n"
                "    def run():\n"
                "        archive.extractall(dest)\n"
                "    run()\n"
            ),
            "comprehension_walrus_escapes": (
                "import zipfile\n"
                "archive = load_bundle()\n"
                "[(archive := zipfile.ZipFile(p)) for p in paths]\n"
                "archive.extractall(dest)\n"
            ),
            # Conditional / boolean value selection.
            "conditional_expression_value": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path) if use_zip else load_bundle(path)\n"
                "archive.extractall(dest)\n"
            ),
            "boolean_fallback_value": (
                "import zipfile\n"
                "archive = cached or zipfile.ZipFile(path)\n"
                "archive.extractall(dest)\n"
            ),
            "self_attribute_used_before_local_rebinding": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest):\n"
                "        self.archive.extractall(dest)\n"
                "        self.archive = None\n"
            ),
            # Same-module subclasses inherit ZipFile.extractall.
            "subclass_constructor": (
                "import zipfile\n"
                "class SafeZip(zipfile.ZipFile):\n"
                "    pass\n"
                "SafeZip(path).extractall(dest)\n"
            ),
            "subclass_self_call": (
                "import zipfile\n"
                "class SafeZip(zipfile.ZipFile):\n"
                "    def unpack(self, dest):\n"
                "        self.extractall(dest)\n"
            ),
            "subclass_super_call": (
                "import zipfile\n"
                "class SafeZip(zipfile.ZipFile):\n"
                "    def extractall(self, dest):\n"
                "        return super().extractall(dest)\n"
            ),
            "indirect_subclass_with": (
                "from zipfile import ZipFile\n"
                "class Base(ZipFile):\n"
                "    pass\n"
                "class Restore(Base):\n"
                "    pass\n"
                "with Restore(path) as archive:\n"
                "    archive.extractall(dest)\n"
            ),
            "subclass_unbound_method": (
                "import zipfile\n"
                "class SafeZip(zipfile.ZipFile):\n"
                "    pass\n"
                "SafeZip.extractall(archive, dest)\n"
            ),
            # A handler can start after any statement of the try body.
            "try_handler_sees_mid_body_binding": (
                "import zipfile\n"
                "archive = None\n"
                "try:\n"
                "    archive = zipfile.ZipFile(path)\n"
                "    validate(archive)\n"
                "    archive = None\n"
                "except ValueError:\n"
                "    archive.extractall(dest)\n"
            ),
            # Match captures of the whole subject.
            "match_capture_pattern": (
                "import zipfile\n"
                "match zipfile.ZipFile(path):\n"
                "    case archive:\n"
                "        archive.extractall(dest)\n"
            ),
            "match_as_pattern": (
                "import zipfile\n"
                "match zipfile.ZipFile(path):\n"
                "    case zipfile.ZipFile() as archive:\n"
                "        archive.extractall(dest)\n"
            ),
            # The while test runs before the body and before leaving the loop.
            "while_test_walrus_in_body": (
                "import zipfile\n"
                "archive = None\n"
                "while (archive := zipfile.ZipFile(next_path())):\n"
                "    archive.extractall(dest)\n"
            ),
            "while_test_walrus_after_loop": (
                "import zipfile\n"
                "archive = load_bundle()\n"
                "while (archive := zipfile.ZipFile(next_path())):\n"
                "    pass\n"
                "archive.extractall(dest)\n"
            ),
            # A nested global/nonlocal rebinding reaches the owner's own uses.
            "global_rebinding_seen_by_owner_scope": (
                "import zipfile\n"
                "archive = load_bundle()\n"
                "def open_archive(path):\n"
                "    global archive\n"
                "    archive = zipfile.ZipFile(path)\n"
                "open_archive(path)\n"
                "archive.extractall(dest)\n"
            ),
            "nonlocal_rebinding_seen_by_owner_scope": (
                "import zipfile\n"
                "def restore(path, dest):\n"
                "    archive = load_bundle()\n"
                "    def open_archive():\n"
                "        nonlocal archive\n"
                "        archive = zipfile.ZipFile(path)\n"
                "    open_archive()\n"
                "    archive.extractall(dest)\n"
            ),
            "match_capture_in_closure": (
                "import zipfile\n"
                "match zipfile.ZipFile(path):\n"
                "    case archive:\n"
                "        def inner():\n"
                "            archive.extractall(dest)\n"
                "        inner()\n"
            ),
            "match_capture_loop_carried": (
                "import zipfile\n"
                "archive = load_bundle()\n"
                "for path in paths:\n"
                "    archive.extractall(dest)\n"
                "    match zipfile.ZipFile(path):\n"
                "        case archive:\n"
                "            pass\n"
            ),
            # Same-module helpers that return a zipfile archive.
            "helper_returned_archive": (
                "import zipfile\n"
                "def open_backup(path):\n"
                "    return zipfile.ZipFile(path)\n"
                "archive = open_backup(path)\n"
                "archive.extractall(dest)\n"
            ),
            "helper_defined_after_use": (
                "import zipfile\n"
                "def restore(path, dest):\n"
                "    open_backup(path).extractall(dest)\n"
                "def open_backup(path):\n"
                "    return zipfile.ZipFile(path)\n"
            ),
            "helper_returns_validated_local": (
                "import zipfile\n"
                "def open_backup(path):\n"
                "    archive = zipfile.ZipFile(path)\n"
                "    validate(archive)\n"
                "    return archive\n"
                "open_backup(path).extractall(dest)\n"
            ),
            "helper_return_annotation": (
                "import zipfile\n"
                "def open_backup(path) -> zipfile.ZipFile:\n"
                "    return make_archive(path)\n"
                "open_backup(path).extractall(dest)\n"
            ),
            "helper_chain": (
                "import zipfile\n"
                "def outer(path):\n"
                "    return middle(path)\n"
                "def middle(path):\n"
                "    return inner(path)\n"
                "def inner(path):\n"
                "    return zipfile.ZipFile(path)\n"
                "outer(path).extractall(dest)\n"
            ),
            "helper_on_some_path": (
                "import zipfile\n"
                "def open_backup(path, is_zip):\n"
                "    if is_zip:\n"
                "        return zipfile.ZipFile(path)\n"
                "    return load_bundle(path)\n"
                "open_backup(path, is_zip).extractall(dest)\n"
            ),
            "method_helper": (
                "import zipfile\n"
                "class Restore:\n"
                "    def run(self, dest):\n"
                "        self._open().extractall(dest)\n"
                "    def _open(self):\n"
                "        return zipfile.ZipFile(self.path)\n"
            ),
            "base_class_method_helper": (
                "import zipfile\n"
                "class Base:\n"
                "    def _open(self):\n"
                "        return zipfile.ZipFile(self.path)\n"
                "class Restore(Base):\n"
                "    def run(self, dest):\n"
                "        with self._open() as archive:\n"
                "            archive.extractall(dest)\n"
            ),
            "super_method_helper": (
                "import zipfile\n"
                "class Base:\n"
                "    def _open(self):\n"
                "        return zipfile.ZipFile(self.path)\n"
                "class Restore(Base):\n"
                "    def run(self, dest):\n"
                "        super()._open().extractall(dest)\n"
            ),
            "async_helper": (
                "import zipfile\n"
                "async def open_backup(path):\n"
                "    return zipfile.ZipFile(path)\n"
                "async def restore(path, dest):\n"
                "    archive = await open_backup(path)\n"
                "    archive.extractall(dest)\n"
            ),
            # A parameter default runs whenever the caller omits it.
            "function_parameter_default": (
                "import zipfile\n"
                "def restore(dest, archive=zipfile.ZipFile('backup.zip')):\n"
                "    archive.extractall(dest)\n"
            ),
            "keyword_only_parameter_default": (
                "import zipfile\n"
                "def restore(dest, *, archive=zipfile.ZipFile('backup.zip')):\n"
                "    archive.extractall(dest)\n"
            ),
            "lambda_parameter_default": (
                "import zipfile\n"
                "restore = lambda archive=zipfile.ZipFile(path): archive.extractall(dest)\n"
            ),
            "annotated_class_alias": (
                "import zipfile\n"
                "Z: type[zipfile.ZipFile] = zipfile.ZipFile\n"
                "Z(path).extractall(dest)\n"
            ),
            "walrus_receiver": (
                "import zipfile\n"
                "(archive := zipfile.ZipFile(path)).extractall(dest)\n"
            ),
            # A partial attribute rebinding keeps the class record in play on
            # the paths that did not rebind it.
            "self_attribute_rebound_on_one_branch": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest, use_bundle):\n"
                "        if use_bundle:\n"
                "            self.archive = load_bundle()\n"
                "        self.archive.extractall(dest)\n"
            ),
            "self_attribute_rebound_in_else_only": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest, keep):\n"
                "        if keep:\n"
                "            pass\n"
                "        else:\n"
                "            self.archive = load_bundle()\n"
                "        self.archive.extractall(dest)\n"
            ),
            "self_attribute_rebound_in_try": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest):\n"
                "        try:\n"
                "            self.archive = load_bundle()\n"
                "        except OSError:\n"
                "            pass\n"
                "        self.archive.extractall(dest)\n"
            ),
            "self_attribute_rebound_later_in_loop": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest, items):\n"
                "        for _ in items:\n"
                "            self.archive.extractall(dest)\n"
                "            self.archive = load_bundle()\n"
            ),
            # A branch that falls through still reaches the join.
            "non_terminating_else_reaches_join": (
                "import zipfile\n"
                "def restore(path, dest, custom):\n"
                "    archive = zipfile.ZipFile(path)\n"
                "    if custom:\n"
                "        archive = load_bundle()\n"
                "    else:\n"
                "        log()\n"
                "    archive.extractall(dest)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(form=label):
                findings = checker.check_source(source, "backend/example.py")
                self.assertEqual([f.code for f in findings], ["INV-BACKUP-001"])
                message = findings[0].message
                self.assertIn("ZipFile.extractall()", message)
                self.assertIn("forbidden", message)
                self.assertIn("backup_restore", message)

    def test_zipfile_extractall_has_no_production_allowlist(self):
        """Even the backup/restore module itself may not call extractall()."""
        source = (
            "import zipfile\n"
            "with zipfile.ZipFile(path) as archive:\n"
            "    archive.extractall(dest)\n"
        )
        for relpath in (
            "backend/backup_restore.py",
            "backend/storage/fs_durability.py",
            "backend/server.py",
            "prks_app.py",
        ):
            with self.subTest(path=relpath):
                self.assertEqual(self._backup_codes(source, relpath), ["INV-BACKUP-001"])

    def test_zipfile_extractall_does_not_classify_unrelated_receivers(self):
        """High-signal rule: only receivers proven to come from zipfile."""
        cases = {
            # An application object that happens to expose extractall().
            "unrelated_object": (
                "class Bundle:\n"
                "    def extractall(self, dest):\n"
                "        pass\n"
                "Bundle().extractall(dest)\n"
            ),
            # A ZipFile-named class that is not zipfile's.
            "shadowing_local_class": (
                "class ZipFile:\n"
                "    def extractall(self, dest):\n"
                "        pass\n"
                "ZipFile(path).extractall(dest)\n"
            ),
            # tarfile is a different API and is not part of this invariant.
            "tarfile_archive": (
                "import tarfile\n"
                "with tarfile.open(path) as archive:\n"
                "    archive.extractall(dest)\n"
            ),
            # Validated per-member reads are the approved pattern.
            "validated_member_reads": (
                "import zipfile\n"
                "with zipfile.ZipFile(path) as archive:\n"
                "    for info in archive.infolist():\n"
                "        data = archive.read(info)\n"
                "        archive.extract(info, dest)\n"
            ),
            # zipfile imported but extractall() receiver is unrelated.
            "zipfile_imported_unrelated_receiver": (
                "import zipfile\n"
                "archive = load_bundle(path)\n"
                "archive.extractall(dest)\n"
            ),
            "unrelated_getattr": (
                "import zipfile\n"
                "getattr(bundle, 'extractall')(dest)\n"
            ),
            # A definite rebinding replaces the archive classification.
            "definite_rebinding": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "archive.close()\n"
                "archive = load_bundle()\n"
                "archive.extractall(dest)\n"
            ),
            "reassigned_class_alias": (
                "from zipfile import ZipFile as Z\n"
                "Z = Bundle\n"
                "archive = Z(path)\n"
                "archive.extractall(dest)\n"
            ),
            # A rebinding replaces the archive on its own branch, and a join
            # where every path rebinds drops it.
            "branch_local_rebinding": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "if use_bundle:\n"
                "    archive = load_bundle()\n"
                "    archive.extractall(dest)\n"
            ),
            "every_branch_rebinds": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "if use_bundle:\n"
                "    archive = load_bundle()\n"
                "else:\n"
                "    archive = load_other()\n"
                "archive.extractall(dest)\n"
            ),
            # A definite rebinding of an attribute on the current path wins
            # over the class-level record.
            "self_attribute_definite_rebinding": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest):\n"
                "        self.archive = load_bundle()\n"
                "        self.archive.extractall(dest)\n"
            ),
            # A capture of part of the subject, or of an unrelated subject,
            # is an ordinary local.
            "match_subpart_capture": (
                "import zipfile\n"
                "match zipfile.ZipFile(path):\n"
                "    case Wrapper(inner=part):\n"
                "        part.extractall(dest)\n"
            ),
            "match_capture_shadows_archive": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "match load_bundle():\n"
                "    case archive:\n"
                "        archive.extractall(dest)\n"
            ),
            # return/raise paths never reach the code after the branch.
            "archive_path_returns_before_use": (
                "import zipfile\n"
                "def restore(path, dest, custom):\n"
                "    archive = zipfile.ZipFile(path)\n"
                "    if custom:\n"
                "        archive = load_bundle()\n"
                "    else:\n"
                "        return\n"
                "    archive.extractall(dest)\n"
            ),
            "archive_path_raises_before_use": (
                "import zipfile\n"
                "def restore(path, dest, ok):\n"
                "    archive = zipfile.ZipFile(path)\n"
                "    if not ok:\n"
                "        raise ValueError(path)\n"
                "    else:\n"
                "        archive = load_bundle()\n"
                "    archive.extractall(dest)\n"
            ),
            "self_attribute_rebound_on_every_branch": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    def run(self, dest, use_bundle):\n"
                "        if use_bundle:\n"
                "            self.archive = load_bundle()\n"
                "        else:\n"
                "            self.archive = load_other()\n"
                "        self.archive.extractall(dest)\n"
            ),
            "parameter_default_none": (
                "import zipfile\n"
                "def restore(dest, bundle=None):\n"
                "    bundle.extractall(dest)\n"
            ),
            # Helpers are classified by what they return.
            "helper_returns_unrelated_value": (
                "import zipfile\n"
                "def open_bundle(path):\n"
                "    return load_bundle(path)\n"
                "open_bundle(path).extractall(dest)\n"
            ),
            "helper_reads_archive_returns_other": (
                "import zipfile\n"
                "def load(path):\n"
                "    with zipfile.ZipFile(path) as archive:\n"
                "        return Bundle(archive.read('manifest.json'))\n"
                "load(path).extractall(dest)\n"
            ),
            "super_method_returns_unrelated_value": (
                "import zipfile\n"
                "class Base:\n"
                "    def _open(self):\n"
                "        return load_bundle(self.path)\n"
                "class Restore(Base):\n"
                "    def _open(self):\n"
                "        return zipfile.ZipFile(self.path)\n"
                "    def run(self, dest):\n"
                "        super()._open().extractall(dest)\n"
            ),
            "helper_name_shadowed_by_parameter": (
                "import zipfile\n"
                "def open_backup(path):\n"
                "    return zipfile.ZipFile(path)\n"
                "def restore(open_backup, path, dest):\n"
                "    open_backup(path).extractall(dest)\n"
            ),
            # Only zipfile subclasses make ``self`` an archive.
            "unrelated_class_self_call": (
                "import zipfile\n"
                "class Bundle:\n"
                "    def unpack(self, dest):\n"
                "        self.extractall(dest)\n"
            ),
            # Archive attributes are per class, per attribute name.
            "same_attribute_on_unrelated_class": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "class Bundle:\n"
                "    def run(self, dest):\n"
                "        self.archive.extractall(dest)\n"
            ),
            "different_attribute_same_class": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "        self.bundle = load_bundle()\n"
                "    def run(self, dest):\n"
                "        self.bundle.extractall(dest)\n"
            ),
            "staticmethod_first_parameter_is_not_self": (
                "import zipfile\n"
                "class Restore:\n"
                "    def __init__(self, path):\n"
                "        self.archive = zipfile.ZipFile(path)\n"
                "    @staticmethod\n"
                "    def run(self, dest):\n"
                "        self.archive.extractall(dest)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(form=label):
                self.assertEqual(self._backup_codes(source), [])

    def test_zipfile_binding_does_not_leak_across_functions(self):
        """A ZipFile binding in one function must not taint a sibling scope."""
        cases = {
            "sibling_parameter": (
                "import zipfile\n"
                "def open_archive(path):\n"
                "    archive = zipfile.ZipFile(path)\n"
                "    return archive.namelist()\n"
                "\n"
                "def unpack(archive, dest):\n"
                "    archive.extractall(dest)\n"
            ),
            "sibling_local": (
                "import zipfile\n"
                "def open_archive(path):\n"
                "    with zipfile.ZipFile(path) as archive:\n"
                "        return archive.namelist()\n"
                "\n"
                "def unpack(dest):\n"
                "    archive = load_bundle()\n"
                "    archive.extractall(dest)\n"
            ),
            "function_import_does_not_leak": (
                "def open_archive(path):\n"
                "    from zipfile import ZipFile\n"
                "    return ZipFile(path).namelist()\n"
                "\n"
                "class ZipFile:\n"
                "    pass\n"
                "\n"
                "def unpack(path, dest):\n"
                "    ZipFile(path).extractall(dest)\n"
            ),
            "module_binding_shadowed_by_parameter": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "def unpack(archive, dest):\n"
                "    archive.extractall(dest)\n"
            ),
            "module_binding_shadowed_by_local": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "def unpack(dest):\n"
                "    archive = load_bundle()\n"
                "    archive.extractall(dest)\n"
            ),
            "class_import_shadowed_by_parameter": (
                "from zipfile import ZipFile\n"
                "def unpack(ZipFile, path, dest):\n"
                "    ZipFile(path).extractall(dest)\n"
            ),
            "module_import_shadowed_by_parameter": (
                "import zipfile\n"
                "def unpack(zipfile, path, dest):\n"
                "    zipfile.ZipFile(path).extractall(dest)\n"
            ),
            "module_binding_shadowed_by_comprehension": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "[archive.extractall(dest) for archive in bundles]\n"
            ),
            "module_binding_shadowed_by_lambda": (
                "import zipfile\n"
                "archive = zipfile.ZipFile(path)\n"
                "unpack = lambda archive: archive.extractall(dest)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(form=label):
                self.assertEqual(self._backup_codes(source), [])

        # The same source still fails when the extraction sits in the scope
        # that owns the ZipFile binding.
        in_scope = (
            "import zipfile\n"
            "def open_archive(path, dest):\n"
            "    archive = zipfile.ZipFile(path)\n"
            "    archive.extractall(dest)\n"
            "\n"
            "def unpack(archive, dest):\n"
            "    archive.extractall(dest)\n"
        )
        findings = checker.check_source(in_scope, "backend/example.py")
        self.assertEqual([(f.code, f.line) for f in findings], [("INV-BACKUP-001", 4)])

    def test_repo_scan_reports_zipfile_extractall_in_backend_and_prks_app(self):
        source = (
            "from zipfile import ZipFile as Z\n"
            "archive = Z('backup.zip')\n"
            "archive.extractall('out')\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "backend" / "services").mkdir(parents=True)
            (root / "backend" / "services" / "restore_helper.py").write_text(
                source, encoding="utf-8"
            )
            (root / "prks_app.py").write_text(source, encoding="utf-8")
            findings = checker.check_repo(root)
            self.assertEqual(
                sorted((f.code, f.path, f.line) for f in findings),
                [
                    ("INV-BACKUP-001", "backend/services/restore_helper.py", 3),
                    ("INV-BACKUP-001", "prks_app.py", 3),
                ],
            )

    def test_repo_scan_ignores_zipfile_extractall_in_tests_and_scripts(self):
        """Test fixtures and tooling may unpack archives; they are not production."""
        source = (
            "import zipfile\n"
            "with zipfile.ZipFile('fixture.zip') as archive:\n"
            "    archive.extractall('tmp')\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "backend").mkdir()
            (root / "tests" / "support").mkdir(parents=True)
            (root / "scripts").mkdir()
            (root / "tests" / "support" / "archive_fixture.py").write_text(
                source, encoding="utf-8"
            )
            (root / "scripts" / "unpack_fixture.py").write_text(source, encoding="utf-8")
            self.assertEqual(checker.check_repo(root), [])
            scanned = [
                p.relative_to(root).as_posix()
                for p in checker.iter_production_python(root)
            ]
            self.assertEqual(scanned, [])

    def test_current_backend_passes(self):
        findings = checker.check_repo(_ROOT)
        self.assertEqual(findings, [], "\n".join(f.render() for f in findings))

    def test_repo_scan_reports_new_violation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "backend").mkdir()
            (root / "backend" / "bad.py").write_text(
                "import shutil\nshutil.copy2('a', 'b')\n",
                encoding="utf-8",
            )
            findings = checker.check_repo(root)
            self.assertEqual([f.code for f in findings], ["INV-STORAGE-001"])

    def test_repo_scan_covers_prks_app_entry(self):
        """Startup/orchestration in prks_app.py must not bypass INV-* rules."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "backend").mkdir()
            (root / "prks_app.py").write_text(
                "import shutil\nshutil.copy2('a', 'b')\n",
                encoding="utf-8",
            )
            findings = checker.check_repo(root)
            self.assertEqual([f.code for f in findings], ["INV-STORAGE-001"])
            self.assertEqual(findings[0].path, "prks_app.py")
            scanned = [
                p.relative_to(root).as_posix()
                for p in checker.iter_production_python(root)
            ]
            self.assertIn("prks_app.py", scanned)

    def _write_valid_pyright_tree(self, root: Path) -> None:
        (root / "backend" / "storage").mkdir(parents=True)
        for scope in checker.PYRIGHT_TYPED_SLICE_SCOPES:
            if scope.endswith(".py"):
                (root / scope).parent.mkdir(parents=True, exist_ok=True)
                (root / scope).write_text("", encoding="utf-8")
            else:
                (root / scope).mkdir(parents=True, exist_ok=True)
        for path in checker.PYRIGHT_TYPED_SLICE_STRICT:
            if path.endswith(".py"):
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_text("", encoding="utf-8")
            else:
                (root / path).mkdir(parents=True, exist_ok=True)
        (root / ".github" / "workflows").mkdir(parents=True)
        (root / "pyrightconfig.json").write_text(
            json.dumps(
                {
                    "include": ["prks_app.py", "backend"],
                    "typeCheckingMode": "off",
                    "reportUndefinedVariable": "error",
                    "reportUnboundVariable": "error",
                    "reportUnusedExcept": "error",
                }
            ),
            encoding="utf-8",
        )
        (root / "pyrightconfig.typed-slice.json").write_text(
            json.dumps(
                {
                    "include": list(checker.PYRIGHT_TYPED_SLICE_SCOPES),
                    "strict": list(checker.PYRIGHT_TYPED_SLICE_STRICT),
                    "exclude": ["**/__pycache__"],
                    "typeCheckingMode": "standard",
                    "reportUndefinedVariable": "error",
                    "reportUnboundVariable": "error",
                    "reportUnusedExcept": "error",
                }
            ),
            encoding="utf-8",
        )
        (root / ".github" / "workflows" / "static-analysis.yml").write_text(
            (
                "jobs:\n"
                "  pyright:\n"
                "    steps:\n"
                "      - run: pyright --project pyrightconfig.json\n"
                "      - run: pyright --project pyrightconfig.typed-slice.json\n"
            ),
            encoding="utf-8",
        )

    def test_pyright_typed_slice_config_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            self.assertEqual(checker.check_pyright_configs(root), [])

    def test_pyright_typed_slice_scopes_are_pinned(self):
        # #1429: whole trees, so a new module is checked without editing a list.
        self.assertEqual(
            checker.PYRIGHT_TYPED_SLICE_SCOPES,
            ("backend", "prks_app.py", "scripts", "tests"),
        )

    def test_pyright_typed_slice_include_order_is_irrelevant(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
            typed["include"] = [
                scope if scope.endswith(".py") else scope + "/"
                for scope in reversed(checker.PYRIGHT_TYPED_SLICE_SCOPES)
            ]
            (root / "pyrightconfig.typed-slice.json").write_text(
                json.dumps(typed), encoding="utf-8"
            )
            self.assertEqual(checker.check_pyright_configs(root), [])

    def _rewrite_typed_slice(self, root: Path, **changes: object) -> None:
        path = root / "pyrightconfig.typed-slice.json"
        typed = json.loads(path.read_text())
        typed.update(changes)
        path.write_text(json.dumps(typed), encoding="utf-8")

    def test_pyright_typed_slice_strict_list_is_a_ratchet(self):
        """Strict-clean paths cannot leave the strict list; extra ones may join."""
        dropped = checker.PYRIGHT_TYPED_SLICE_STRICT[0]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            self._rewrite_typed_slice(
                root, strict=[p for p in checker.PYRIGHT_TYPED_SLICE_STRICT if p != dropped]
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-004"])
            self.assertIn(repr([dropped]), findings[0].message)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            self._rewrite_typed_slice(root, strict=None)
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-004"])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            (root / "tests" / "extra.py").write_text("", encoding="utf-8")
            self._rewrite_typed_slice(
                root,
                strict=[*checker.PYRIGHT_TYPED_SLICE_STRICT, "tests/extra.py"],
            )
            self.assertEqual(checker.check_pyright_configs(root), [])

    def test_pyright_typed_slice_rejects_missing_strict_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            self._rewrite_typed_slice(
                root, strict=[*checker.PYRIGHT_TYPED_SLICE_STRICT, "backend/gone.py"]
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-004"])
            self.assertIn("'backend/gone.py' does not exist", findings[0].message)

    def test_pyright_typed_slice_rejects_strict_path_outside_include(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            (root / "tools").mkdir(exist_ok=True)
            (root / "tools" / "uncovered.py").write_text("", encoding="utf-8")
            self._rewrite_typed_slice(
                root, strict=[*checker.PYRIGHT_TYPED_SLICE_STRICT, "tools/uncovered.py"]
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-004"])
            self.assertIn("outside every typed-slice include scope", findings[0].message)

    def test_pyright_typed_slice_strict_pins_are_included(self):
        for path in checker.PYRIGHT_TYPED_SLICE_STRICT:
            with self.subTest(path=path):
                self.assertTrue(pyright_slice._under_typed_slice_scope(path))

    def test_pyright_typed_slice_rejects_dropped_scope(self):
        for dropped in checker.PYRIGHT_TYPED_SLICE_SCOPES:
            with self.subTest(dropped=dropped), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                self._write_valid_pyright_tree(root)
                typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
                typed["include"] = [s for s in typed["include"] if s != dropped]
                (root / "pyrightconfig.typed-slice.json").write_text(
                    json.dumps(typed), encoding="utf-8"
                )
                findings = checker.check_pyright_configs(root)
                self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
                self.assertIn(f"missing [{dropped!r}]", findings[0].message)

    def test_pyright_typed_slice_rejects_backend_file_list(self):
        """Narrowing ``backend`` back to a list of files loses every new module (#1429)."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
            typed["include"] = [
                "backend/storage",
                "backend/domain/entity_ids.py",
                "prks_app.py",
                "scripts",
                "tests",
            ]
            (root / "pyrightconfig.typed-slice.json").write_text(
                json.dumps(typed), encoding="utf-8"
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
            self.assertIn("missing ['backend']", findings[0].message)

    def test_pyright_typed_slice_rejects_unreviewed_extra_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
            typed["include"].append("tests")
            (root / "pyrightconfig.typed-slice.json").write_text(
                json.dumps(typed), encoding="utf-8"
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])

    def test_pyright_typed_slice_rejects_missing_scope_on_disk(self):
        """Pyright exits 0 for a missing include path, so the checker must not."""
        for rel in (
            scope for scope in checker.PYRIGHT_TYPED_SLICE_SCOPES
            if scope.endswith(".py")
        ):
            with self.subTest(rel=rel), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                self._write_valid_pyright_tree(root)
                (root / rel).unlink()
                findings = checker.check_pyright_configs(root)
                self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
                self.assertIn(rel, findings[0].message)

    def test_pyright_typed_slice_rejects_suppression_of_new_scopes(self):
        protected_files = [
            scope for scope in checker.PYRIGHT_TYPED_SLICE_SCOPES
            if scope.endswith(".py")
        ]
        cases = {
            "ignore": [
                *protected_files,
                "backend/domain/entity_ids.py",
                "backend/runtime/log_safety.py",
                "backend/*.py",
                "**/log_safety.py",
                "backend/domain/research/research_markup.py",
                "backend/pdf/pdf_linearize.py",
                "**/derived_cache_publish.py",
                "backend/domain/research/research_*.py",
            ],
            "exclude": [
                *protected_files,
                "backend/domain/entity_ids.py",
                "./backend/runtime/log_safety.py",
                "backend/domain/*_ids.py",
                "backend/domain/research/research_markup.py",
                "./backend/pdf/pdf_linearize.py",
                "backend/media/derived_cache_*.py",
                "backend/pdf/pdf_*.py",
            ],
        }
        for key, patterns in cases.items():
            for pattern in patterns:
                with self.subTest(key=key, pattern=pattern), tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    self._write_valid_pyright_tree(root)
                    typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
                    typed[key] = ["**/__pycache__", pattern] if key == "exclude" else [pattern]
                    (root / "pyrightconfig.typed-slice.json").write_text(
                        json.dumps(typed), encoding="utf-8"
                    )
                    findings = checker.check_pyright_configs(root)
                    self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
                    self.assertIn(key, findings[0].message)

    def test_pyright_typed_slice_parent_glob_reports_every_covered_scope_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
            typed["ignore"] = ["backend"]
            (root / "pyrightconfig.typed-slice.json").write_text(
                json.dumps(typed), encoding="utf-8"
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
            self.assertIn("would suppress backend;", findings[0].message)
            self.assertNotIn("prks_app.py", findings[0].message)

    def test_pyright_typed_slice_rejects_excluding_one_backend_module(self):
        """A backend file that fails type checking is fixed, not excluded (#1429)."""
        for key in ("exclude", "ignore"):
            with self.subTest(key=key), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                self._write_valid_pyright_tree(root)
                typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
                typed[key] = ["**/__pycache__", "backend/domain/objects/status.py"]
                (root / "pyrightconfig.typed-slice.json").write_text(
                    json.dumps(typed), encoding="utf-8"
                )
                findings = checker.check_pyright_configs(root)
                self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
                self.assertIn("would suppress backend;", findings[0].message)

    def test_pyright_typed_slice_allows_unrelated_backend_exclude(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
            typed["exclude"] = ["**/__pycache__", "docs"]
            (root / "pyrightconfig.typed-slice.json").write_text(
                json.dumps(typed), encoding="utf-8"
            )
            self.assertEqual(checker.check_pyright_configs(root), [])

    def test_pyright_typed_slice_rejects_off_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            typed = root / "pyrightconfig.typed-slice.json"
            typed.write_text(
                json.dumps(
                    {
                        "include": list(checker.PYRIGHT_TYPED_SLICE_INCLUDE),
                        "strict": list(checker.PYRIGHT_TYPED_SLICE_STRICT),
                        "typeCheckingMode": "off",
                        "reportUndefinedVariable": "error",
                        "reportUnboundVariable": "error",
                        "reportUnusedExcept": "error",
                    }
                ),
                encoding="utf-8",
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
            self.assertIn("typeCheckingMode", findings[0].message)

    def test_pyright_typed_slice_rejects_basic_mode(self):
        """The slice was raised to standard; dropping back must fail."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            typed_path = root / "pyrightconfig.typed-slice.json"
            typed = json.loads(typed_path.read_text())
            typed["typeCheckingMode"] = "basic"
            typed_path.write_text(json.dumps(typed), encoding="utf-8")
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
            self.assertIn("typeCheckingMode", findings[0].message)

    def test_pyright_dataflow_requires_backend_include(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            (root / "pyrightconfig.json").write_text(
                json.dumps(
                    {
                        "include": ["prks_app.py"],
                        "typeCheckingMode": "off",
                        "reportUndefinedVariable": "error",
                        "reportUnboundVariable": "error",
                        "reportUnusedExcept": "error",
                    }
                ),
                encoding="utf-8",
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-001"])
            self.assertIn("backend", findings[0].message)

    def test_pyright_typed_slice_rejects_ignore_of_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
            typed["ignore"] = ["backend/storage"]
            (root / "pyrightconfig.typed-slice.json").write_text(
                json.dumps(typed), encoding="utf-8"
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
            self.assertIn("ignore", findings[0].message)

    def test_pyright_typed_slice_rejects_exclude_of_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
            typed["exclude"] = ["**/__pycache__", "backend/storage"]
            (root / "pyrightconfig.typed-slice.json").write_text(
                json.dumps(typed), encoding="utf-8"
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
            self.assertIn("exclude", findings[0].message)

    def test_pyright_typed_slice_rejects_parent_globs(self):
        """Globs that can match backend/storage or anything under it must fail."""
        cases = (
            "backend/**/storage/**",
            "backend/**/storage",
            "**/storage/**/*",
            "**/backend/**/storage/**",
            "backend/**/*",
            "**",
            "backend/**",
            "**/backend/**",
            "backend/*",
            "**/storage/**",
            "backend/storage/services/**",
            "backend/storage/services/*",
            "backend/storage/config.*",
            "./backend/storage",
            "backend/./storage",
            "./backend/**",
            "backend/../backend/storage",
            "backend/./storage/**",
            "../backend/storage",
            "**/..",
        )
        for pattern in cases:
            with self.subTest(pattern=pattern):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    self._write_valid_pyright_tree(root)
                    typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
                    typed["exclude"] = ["**/__pycache__", pattern]
                    (root / "pyrightconfig.typed-slice.json").write_text(
                        json.dumps(typed), encoding="utf-8"
                    )
                    findings = checker.check_pyright_configs(root)
                    self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-002"])
                    self.assertIn(pattern, findings[0].message)

    def test_pyright_dataflow_rejects_ignore_of_backend(self):
        """Data-flow ignore/exclude must not silence the backend include root."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            dataflow = json.loads((root / "pyrightconfig.json").read_text())
            dataflow["ignore"] = ["backend"]
            (root / "pyrightconfig.json").write_text(
                json.dumps(dataflow), encoding="utf-8"
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-001"])
            self.assertIn("ignore", findings[0].message)
            self.assertIn("backend", findings[0].message)

    def test_pyright_typed_slice_allows_pycache_excludes(self):
        """Genuine cache-only excludes must not trip INV-PYRIGHT-002."""
        for pattern in ("**/__pycache__", "**/__pycache__/**", "__pycache__"):
            with self.subTest(pattern=pattern):
                self.assertFalse(pyright_slice._path_covers_typed_slice(pattern))
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    self._write_valid_pyright_tree(root)
                    typed = json.loads((root / "pyrightconfig.typed-slice.json").read_text())
                    typed["exclude"] = [pattern]
                    (root / "pyrightconfig.typed-slice.json").write_text(
                        json.dumps(typed), encoding="utf-8"
                    )
                    findings = checker.check_pyright_configs(root)
                    self.assertEqual(findings, [])

    def test_pyright_typed_slice_rejects_missing_ci_reference(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            (root / ".github" / "workflows" / "static-analysis.yml").write_text(
                "jobs:\n  pyright:\n    steps:\n      - run: pyright --project pyrightconfig.json\n",
                encoding="utf-8",
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-003"])

    def test_pyright_ci_rejects_comment_only_filename(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            (root / ".github" / "workflows" / "static-analysis.yml").write_text(
                (
                    "jobs:\n"
                    "  pyright:\n"
                    "    steps:\n"
                    "      - run: pyright --project pyrightconfig.json\n"
                    "      # - run: pyright --project pyrightconfig.typed-slice.json\n"
                    "      - run: echo pyrightconfig.typed-slice.json\n"
                ),
                encoding="utf-8",
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-003"])
            self.assertIn("typed-slice", findings[0].message)

    def test_pyright_ci_rejects_echo_of_pyright_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            (root / ".github" / "workflows" / "static-analysis.yml").write_text(
                (
                    "jobs:\n"
                    "  pyright:\n"
                    "    steps:\n"
                    "      - run: pyright --project pyrightconfig.json\n"
                    '      - run: echo "pyright --project pyrightconfig.typed-slice.json"\n'
                ),
                encoding="utf-8",
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-003"])
            self.assertIn("typed-slice", findings[0].message)

    def test_pyright_ci_rejects_commented_out_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_valid_pyright_tree(root)
            (root / ".github" / "workflows" / "static-analysis.yml").write_text(
                (
                    "jobs:\n"
                    "  pyright:\n"
                    "    steps:\n"
                    "      - run: pyright --project pyrightconfig.json\n"
                    "      # kept for docs: pyright --project pyrightconfig.typed-slice.json\n"
                ),
                encoding="utf-8",
            )
            findings = checker.check_pyright_configs(root)
            self.assertEqual([f.code for f in findings], ["INV-PYRIGHT-003"])

    def test_current_repo_pyright_configs_pass(self):
        findings = checker.check_pyright_configs(_ROOT)
        self.assertEqual(findings, [], "\n".join(f.render() for f in findings))



def _codes(source: str, relpath: str = "backend/new_feature.py") -> list[str]:
    return [f.code for f in checker.check_source(source, relpath)]


class PathReplaceDurabilityTests(unittest.TestCase):
    """INV-DURABILITY-001 also covers pathlib.Path.replace (#187)."""

    def test_blocks_path_replace_binding_forms(self):
        cases = {
            "direct_constructor": (
                "from pathlib import Path\n"
                "Path(src).replace(dst)\n"
            ),
            "imported_alias": (
                "from pathlib import Path as P\n"
                "P(src).replace(dst)\n"
            ),
            "module": (
                "import pathlib\n"
                "pathlib.Path(src).replace(dst)\n"
            ),
            "module_alias_assigned_instance": (
                "import pathlib as pl\n"
                "p = pl.Path(src)\n"
                "p.replace(dst)\n"
            ),
            "class_alias_and_local_alias": (
                "from pathlib import Path\n"
                "PathCls = Path\n"
                "q = PathCls(src)\n"
                "r = q\n"
                "r.replace(dst)\n"
            ),
            "posix_path": (
                "from pathlib import PosixPath\n"
                "PosixPath(src).replace(dst)\n"
            ),
            "div_join": (
                "from pathlib import Path\n"
                "(Path(base) / 'x.pdf').replace(dst)\n"
            ),
            "path_method_chain": (
                "from pathlib import Path\n"
                "tmp = Path(src).resolve().with_suffix('.tmp')\n"
                "tmp.replace(dst)\n"
            ),
            "parent_attribute": (
                "from pathlib import Path\n"
                "Path(src).parent.replace(dst)\n"
            ),
            "cwd_factory": (
                "from pathlib import Path\n"
                "Path.cwd().replace(dst)\n"
            ),
            "annotated_parameter": (
                "from pathlib import Path\n"
                "def publish(tmp: Path, dst):\n"
                "    tmp.replace(dst)\n"
            ),
            "annotated_optional_string": (
                "import pathlib\n"
                "def publish(tmp: 'pathlib.Path | None', dst):\n"
                "    tmp.replace(dst)\n"
            ),
            "annotated_local": (
                "from pathlib import Path\n"
                "tmp: Path = make()\n"
                "tmp.replace(dst)\n"
            ),
            "unbound_class_call": (
                "from pathlib import Path\n"
                "Path.replace(Path(src), dst)\n"
            ),
            "method_reference": (
                "from pathlib import Path\n"
                "publish = Path(src).replace\n"
                "publish(dst)\n"
            ),
            "walrus": (
                "from pathlib import Path\n"
                "if (tmp := Path(src)).exists():\n"
                "    tmp.replace(dst)\n"
            ),
            "may_alias_branch": (
                "from pathlib import Path\n"
                "tmp = Path(src) if flag else str(src)\n"
                "tmp.replace(dst)\n"
            ),
            "deferred_import": (
                "def publish():\n"
                "    Path(src).replace(dst)\n"
                "from pathlib import Path\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source), ["INV-DURABILITY-001"])

    def test_annotation_applies_to_imported_values(self):
        """An imported *value* annotated as Path / ZipFile is an instance."""
        path_value = (
            "from pathlib import Path\n"
            "from backend.settings import TMP\n"
            "tmp: Path = TMP\n"
            "tmp.replace(dst)\n"
        )
        self.assertEqual(_codes(path_value), ["INV-DURABILITY-001"])
        zip_value = (
            "from zipfile import ZipFile\n"
            "from backend.archives import current\n"
            "zf: ZipFile = current\n"
            "zf.extractall(dest)\n"
        )
        self.assertEqual(_codes(zip_value), ["INV-BACKUP-001"])
        class_alias = (
            "from pathlib import Path\n"
            "P: type[Path] = Path\n"
            "P.cwd()\n"
            "'x'.replace('a', 'b')\n"
        )
        self.assertEqual(_codes(class_alias), [])

    def test_path_replace_message_names_boundary(self):
        [finding] = checker.check_source(
            "from pathlib import Path\nPath(src).replace(dst)\n", "backend/new_feature.py"
        )
        self.assertIn("pathlib.Path.replace()", finding.message)
        self.assertIn("backend.storage.fs_durability", finding.message)

    def test_path_replace_uses_the_os_replace_boundary(self):
        source = "from pathlib import Path\nPath(src).replace(dst)\n"
        self.assertEqual(_codes(source, "backend/storage/fs_durability.py"), [])
        self.assertEqual(_codes(source, "backend/server.py"), ["INV-DURABILITY-001"])

    def test_unrelated_replace_calls_pass(self):
        cases = {
            "unknown_object": "record.replace(title='x')\n",
            "string_literal": "'a-b'.replace('-', '_')\n",
            "string_name": "name = 'a-b'\nname.replace('-', '_')\n",
            "str_of_path": (
                "from pathlib import Path\n"
                "text = str(Path(src))\n"
                "text.replace('/', '_')\n"
            ),
            "path_name_attribute": (
                "from pathlib import Path\n"
                "Path(src).name.replace('.pdf', '')\n"
            ),
            "datetime_replace": (
                "import datetime\n"
                "datetime.datetime.now().replace(microsecond=0)\n"
            ),
            "shadowed_by_parameter": (
                "from pathlib import Path\n"
                "def f(Path):\n"
                "    Path(src).replace(dst)\n"
            ),
            "shadowed_by_other_import": (
                "from pathlib import Path\n"
                "from mylib import Path\n"
                "Path(src).replace(dst)\n"
            ),
            "shadowed_by_assignment": (
                "from pathlib import Path\n"
                "Path = Template\n"
                "Path(src).replace(dst)\n"
            ),
            "rebound_to_string": (
                "from pathlib import Path\n"
                "p = Path(src)\n"
                "p = p.name\n"
                "p.replace('a', 'b')\n"
            ),
            "rebound_to_literal": (
                "from pathlib import Path\n"
                "p = Path(src)\n"
                "p = 'text'\n"
                "p.replace('t', 'x')\n"
            ),
            "binding_does_not_leak_across_functions": (
                "from pathlib import Path\n"
                "def a():\n"
                "    p = Path(src)\n"
                "def b(p):\n"
                "    p.replace('a', 'b')\n"
            ),
            "pure_path_name": (
                "import pathlib\n"
                "pathlib.PurePath(src).name.replace('a', 'b')\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source), [])

    def test_os_replace_still_reported(self):
        self.assertEqual(
            _codes("import os as o\no.replace('a', 'b')\n"), ["INV-DURABILITY-001"]
        )


class ManagedPdfRemovalTests(unittest.TestCase):
    """INV-STORAGE-002: raw managed-object deletes bypass the StorageBackend."""

    # These fixtures also list or resolve the managed directory before they
    # remove from it, which is INV-STORAGE-005 on its own line.
    _ALSO_LISTS_MANAGED_DIR = frozenset(
        {
            "os_fwalk_root",
            "os_scandir_entry_path",
            "os_walk_root",
            "path_glob_loop",
            "path_iterdir_comprehension",
            "path_walk_root",
            "scandir_context_manager_assigned",
            "scandir_context_manager_conditional",
            "scandir_context_manager_entries",
            "scandir_context_manager_walrus",
            "server_style_realpath",
        }
    )

    def test_blocks_raw_managed_pdf_removals(self):
        cases = {
            "people_dir_portrait_namespace": (
                "from pathlib import Path\n"
                "def prune(people_dir, fname):\n"
                "    Path(people_dir, fname).unlink()\n"
            ),
            "local_path_target": (
                "import os\n"
                "def drop(storage, key):\n"
                "    with storage.local_path(key) as path:\n"
                "        os.remove(path)\n"
            ),
            "os_remove_pure_path_joinpath": (
                "import os\n"
                "from pathlib import PurePath\n"
                "def drop(pdfs_dir, name):\n"
                "    os.remove(PurePath(pdfs_dir).joinpath(name))\n"
            ),
            "os_unlink_relpath_join": (
                "import os\n"
                "def drop(pdfs_dir, name):\n"
                "    os.unlink(os.path.relpath(os.path.join(pdfs_dir, name)))\n"
            ),
            "constant_getattr_remove": (
                "import os\n"
                "def drop(pdfs_dir, name):\n"
                "    getattr(os, 'remove')(os.path.join(pdfs_dir, name))\n"
            ),
            "saved_constant_getattr_remove": (
                "import os\n"
                "def drop(pdfs_dir, name):\n"
                "    rm = getattr(os, 'remove')\n"
                "    rm(os.path.join(pdfs_dir, name))\n"
            ),
            "constant_getattr_stored_on_attribute": (
                "import os\n"
                "class Cleaner:\n"
                "    def drop(self, pdfs_dir, name):\n"
                "        self.rm = getattr(os, 'remove')\n"
                "        self.rm(os.path.join(pdfs_dir, name))\n"
            ),
            "constant_getattr_path_unlink": (
                "from pathlib import Path\n"
                "def drop(pdfs_dir, name):\n"
                "    getattr(Path(pdfs_dir) / name, 'unlink')()\n"
            ),
            "inline_partial_remove": (
                "import functools, os\n"
                "def drop(pdfs_dir, name):\n"
                "    functools.partial(os.remove)(os.path.join(pdfs_dir, name))\n"
            ),
            "walrus_inline_partial_remove": (
                "import functools, os\n"
                "def drop(pdfs_dir, name):\n"
                "    (rm := functools.partial(os.remove))(os.path.join(pdfs_dir, name))\n"
            ),
            "inline_partial_unbound_path_unlink": (
                "import functools\n"
                "from pathlib import Path\n"
                "def drop(pdfs_dir, name):\n"
                "    functools.partial(Path.unlink)(Path(pdfs_dir) / name)\n"
            ),
            "inline_partial_prebound_remove_reports_once": (
                "import functools, os\n"
                "def drop(pdfs_dir, name):\n"
                "    functools.partial(os.remove, os.path.join(pdfs_dir, name))()\n"
            ),
            "remove_stored_on_attribute": (
                "import os\n"
                "class Cleaner:\n"
                "    def drop(self, pdfs_dir, name):\n"
                "        self.rm = os.remove\n"
                "        self.rm(os.path.join(pdfs_dir, name))\n"
            ),
            "unbound_path_rename_args_spread_then_dict_target": (
                "import os\n"
                "from pathlib import Path\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    Path.rename(*[Path(scratch)], **{'target': Path(os.path.join(pdfs_dir, name))})\n"
            ),
            "path_rename_args_spread_then_dict_target": (
                "import os\n"
                "from pathlib import Path\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    Path(scratch).rename(*[], **{'target': Path(os.path.join(pdfs_dir, name))})\n"
            ),
            "os_rename_args_spread_then_dict_spread_destination": (
                "import os\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    os.rename(*[scratch], **{'dst': os.path.join(pdfs_dir, name)})\n"
            ),
            "shutil_move_args_spread_then_dict_spread_destination": (
                "import os, shutil\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    shutil.move(*[scratch], **{'dst': os.path.join(pdfs_dir, name)})\n"
            ),
            "os_renames_args_spread_then_dict_spread_destination": (
                "import os\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    os.renames(*[scratch], **{'new': os.path.join(pdfs_dir, name)})\n"
            ),
            "os_rename_dict_spread_destination": (
                "import os\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    os.rename(scratch, **{'dst': os.path.join(pdfs_dir, name)})\n"
            ),
            "shutil_move_dict_spread_destination": (
                "import os, shutil\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    shutil.move(scratch, **{'dst': os.path.join(pdfs_dir, name)})\n"
            ),
            "os_renames_dict_spread_destination": (
                "import os\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    os.renames(scratch, **{'new': os.path.join(pdfs_dir, name)})\n"
            ),
            "walrus_saved_path_rename": (
                "from pathlib import Path\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    move = Path(scratch).rename\n"
                "    (m := move)(Path(pdfs_dir) / name)\n"
            ),
            "saved_path_rename_on_attribute": (
                "from pathlib import Path\n"
                "class Pub:\n"
                "    def publish(self, pdfs_dir, scratch, name):\n"
                "        self.move = Path(scratch).rename\n"
                "        self.move(Path(pdfs_dir) / name)\n"
            ),
            "saved_path_rename_copied_from_attribute": (
                "from pathlib import Path\n"
                "class Pub:\n"
                "    def publish(self, pdfs_dir, scratch, name):\n"
                "        self.move = Path(scratch).rename\n"
                "        x = self.move\n"
                "        x(Path(pdfs_dir) / name)\n"
            ),
            "saved_path_rename_onto_managed_destination": (
                "from pathlib import Path\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    move = Path(scratch).rename\n"
                "    move(Path(pdfs_dir) / name)\n"
            ),
            "os_rename_spread_then_keyword_destination": (
                "import os\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    os.rename(*[scratch], dst=os.path.join(pdfs_dir, name))\n"
            ),
            "shutil_move_spread_then_keyword_destination": (
                "import os, shutil\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    shutil.move(*[scratch], dst=os.path.join(pdfs_dir, name))\n"
            ),
            "os_renames_spread_then_keyword_destination": (
                "import os\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    os.renames(*[scratch], new=os.path.join(pdfs_dir, name))\n"
            ),
            "os_renames_keyword_managed_destination": (
                "import os\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    os.renames(old=scratch, new=os.path.join(pdfs_dir, name))\n"
            ),
            "os_renames_keyword_managed_source": (
                "import os\n"
                "def archive(pdfs_dir, name, elsewhere):\n"
                "    os.renames(old=os.path.join(pdfs_dir, name), new=elsewhere)\n"
            ),
            "os_rename_overwrites_managed_destination": (
                "import os\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    os.rename(scratch, os.path.join(pdfs_dir, name))\n"
            ),
            "shutil_move_keyword_managed_destination": (
                "import os, shutil\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    shutil.move(src=scratch, dst=os.path.join(pdfs_dir, name))\n"
            ),
            "path_rename_onto_managed_destination": (
                "from pathlib import Path\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    Path(scratch).rename(Path(pdfs_dir) / name)\n"
            ),
            "unbound_path_rename_onto_managed_destination": (
                "from pathlib import Path\n"
                "def publish(pdfs_dir, scratch, name):\n"
                "    Path.rename(Path(scratch), Path(pdfs_dir) / name)\n"
            ),
            "os_remove_pure_path_join": (
                "import os\n"
                "from pathlib import PurePath\n"
                "def drop(pdfs_dir, name):\n"
                "    os.remove(PurePath(pdfs_dir) / name)\n"
            ),
            "os_remove_normcase_join": (
                "import os\n"
                "def drop(pdfs_dir, name):\n"
                "    os.remove(os.path.normcase(os.path.join(pdfs_dir, name)))\n"
            ),
            "scandir_context_manager_walrus": (
                "import os\n"
                "def wipe(pdfs_dir):\n"
                "    with (cm := os.scandir(pdfs_dir)) as entries:\n"
                "        for entry in entries:\n"
                "            os.remove(entry.path)\n"
            ),
            "scandir_context_manager_assigned": (
                "import os\n"
                "def wipe(pdfs_dir):\n"
                "    cm = os.scandir(pdfs_dir)\n"
                "    with cm as entries:\n"
                "        for entry in entries:\n"
                "            os.remove(entry.path)\n"
            ),
            "scandir_context_manager_conditional": (
                "import os\n"
                "def wipe(pdfs_dir, other, flag):\n"
                "    with (os.scandir(pdfs_dir) if flag else os.scandir(other)) as entries:\n"
                "        for entry in entries:\n"
                "            os.remove(entry.path)\n"
            ),
            "scandir_context_manager_entries": (
                "import os\n"
                "def wipe(pdfs_dir):\n"
                "    with os.scandir(pdfs_dir) as entries:\n"
                "        for entry in entries:\n"
                "            os.remove(entry.path)\n"
            ),
            "os_rename_out_of_managed_dir": (
                "import os\n"
                "def archive(pdfs_dir, name, dest):\n"
                "    os.rename(os.path.join(pdfs_dir, name), dest)\n"
            ),
            "shutil_move_keyword_src": (
                "import os, shutil\n"
                "def archive(pdfs_dir, name, dest):\n"
                "    shutil.move(src=os.path.join(pdfs_dir, name), dst=dest)\n"
            ),
            "path_rename_managed": (
                "from pathlib import Path\n"
                "def archive(pdfs_dir, name, dest):\n"
                "    (Path(pdfs_dir) / name).rename(dest)\n"
            ),
            "unbound_path_rename": (
                "from pathlib import Path\n"
                "def archive(pdfs_dir, name, dest):\n"
                "    Path.rename(Path(pdfs_dir) / name, dest)\n"
            ),
            "shutil_rmtree_managed_dir": (
                "import shutil\n"
                "def wipe(pdfs_dir):\n"
                "    shutil.rmtree(pdfs_dir)\n"
            ),
            "shutil_rmtree_alias_keyword": (
                "from shutil import rmtree as nuke\n"
                "def wipe(db):\n"
                "    nuke(path=db.storage.pdfs_dir, ignore_errors=True)\n"
            ),
            "os_remove_join": (
                "import os\n"
                "def drop(pdfs_dir, name):\n"
                "    os.remove(os.path.join(pdfs_dir, name))\n"
            ),
            "os_remove_fsencoded_join": (
                "import os\n"
                "def drop(pdfs_dir, name):\n"
                "    os.remove(os.fsencode(os.path.join(pdfs_dir, name)))\n"
            ),
            "os_module_alias": (
                "import os as operating_system\n"
                "def drop(self, name):\n"
                "    path = operating_system.path.join(self.storage.pdfs_dir, name)\n"
                "    operating_system.remove(path)\n"
            ),
            "from_import_alias": (
                "import os\n"
                "from os import remove as rm\n"
                "def drop(pdfs_dir, name):\n"
                "    rm(os.path.join(pdfs_dir, name))\n"
            ),
            "local_function_alias": (
                "import os\n"
                "def drop(pdfs_dir, name):\n"
                "    delete = os.unlink\n"
                "    delete(f'{pdfs_dir}/{name}')\n"
            ),
            "path_unlink_constructor": (
                "from pathlib import Path\n"
                "def drop(pdfs_dir, name):\n"
                "    Path(pdfs_dir, name).unlink(missing_ok=True)\n"
            ),
            "path_unlink_div_alias": (
                "import pathlib as pl\n"
                "def drop(db, name):\n"
                "    target = pl.Path(db.storage.pdfs_dir) / name\n"
                "    victim = target\n"
                "    victim.unlink()\n"
            ),
            "path_unlink_bound_method": (
                "from pathlib import Path\n"
                "def drop(pdfs_dir, name):\n"
                "    unlink = (Path(pdfs_dir) / name).unlink\n"
                "    unlink()\n"
            ),
            "path_glob_loop": (
                "from pathlib import Path\n"
                "def purge(pdfs_dir):\n"
                "    for path in Path(pdfs_dir).glob('*.pdf'):\n"
                "        path.unlink()\n"
            ),
            "path_iterdir_comprehension": (
                "from pathlib import Path\n"
                "def purge(db):\n"
                "    for path in [p for p in Path(db.storage.pdfs_dir).iterdir()]:\n"
                "        path.unlink()\n"
            ),
            "path_as_posix_string": (
                "import os\n"
                "from pathlib import Path\n"
                "def drop(pdfs_dir, name):\n"
                "    path = (Path(pdfs_dir) / name).as_posix()\n"
                "    os.remove(path)\n"
            ),
            "path_walk_root": (
                "from pathlib import Path\n"
                "def purge(pdfs_dir):\n"
                "    for root, _, files in Path(pdfs_dir).walk():\n"
                "        (root / files[0]).unlink()\n"
            ),
            "path_unlink_unbound_alias": (
                "from pathlib import Path\n"
                "def drop(pdfs_dir, name):\n"
                "    delete = Path.unlink\n"
                "    delete(Path(pdfs_dir) / name)\n"
            ),
            "os_scandir_entry_path": (
                "import os\n"
                "def purge(pdfs_dir):\n"
                "    for entry in os.scandir(pdfs_dir):\n"
                "        os.remove(entry.path)\n"
            ),
            "os_walk_root": (
                "import os\n"
                "def purge(pdfs_dir):\n"
                "    for root, _, files in os.walk(pdfs_dir):\n"
                "        os.remove(os.path.join(root, files[0]))\n"
            ),
            "os_fwalk_root": (
                "import os\n"
                "def purge(pdfs_dir):\n"
                "    for root, _, files, _ in os.fwalk(pdfs_dir):\n"
                "        os.remove(os.path.join(root, files[0]))\n"
            ),
            "path_unlink_unbound": (
                "from pathlib import Path\n"
                "def drop(pdfs_dir, name):\n"
                "    Path.unlink(Path(pdfs_dir) / name)\n"
            ),
            "str_format_join": (
                "import os\n"
                "def drop(pdfs_dir, name):\n"
                "    os.remove('{}/{}'.format(pdfs_dir, name))\n"
            ),
            "server_style_realpath": (
                "import os\n"
                "def drop(pdfs_dir, name):\n"
                "    base = os.path.realpath(pdfs_dir)\n"
                "    full = os.path.normpath(os.path.join(base, os.path.basename(name)))\n"
                "    os.remove(full)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                expected = ["INV-STORAGE-002"]
                if label in self._ALSO_LISTS_MANAGED_DIR:
                    expected.append("INV-STORAGE-005")
                self.assertEqual(sorted(_codes(source)), expected)
        self.assertLessEqual(self._ALSO_LISTS_MANAGED_DIR, set(cases))

    def test_removal_message_names_capability(self):
        [finding] = checker.check_source(
            "import os\ndef drop(pdfs_dir, n):\n    os.remove(os.path.join(pdfs_dir, n))\n",
            "backend/new_feature.py",
        )
        self.assertIn("os.remove()", finding.message)
        self.assertIn("StorageBackend", finding.message)

    def test_os_replace_of_managed_source_is_a_removal(self):
        """Replacing *from* a managed name drops it like os.rename, even in a
        file whose os.replace durability boundary is allowlisted."""
        source = (
            "import os\n"
            "def move_out(pdfs_dir, name, dest):\n"
            "    os.replace(os.path.join(pdfs_dir, name), dest)\n"
        )
        self.assertEqual(
            sorted(_codes(source)), ["INV-DURABILITY-001", "INV-STORAGE-002"]
        )
        self.assertEqual(
            _codes(source, "backend/storage/objects.py"), ["INV-STORAGE-002"]
        )

    def test_replace_onto_managed_destination_is_reported(self):
        """Replacing *onto* a managed name overwrites its bytes, even in a file
        whose os.replace durability boundary is allowlisted."""
        cases = {
            "os_replace": (
                "import os\n"
                "def publish(tmp, people_dir, n):\n"
                "    os.replace(tmp, os.path.join(people_dir, n))\n"
            ),
            "os_replace_dst_keyword": (
                "import os\n"
                "def publish(tmp, people_dir):\n"
                "    os.replace(tmp, dst=people_dir)\n"
            ),
            "unbound_path_replace": (
                "from pathlib import Path\n"
                "def publish(tmp, pdfs_dir, n):\n"
                "    Path.replace(Path(tmp), Path(pdfs_dir) / n)\n"
            ),
            "bound_path_replace": (
                "from pathlib import Path\n"
                "def publish(tmp, pdfs_dir, n):\n"
                "    Path(tmp).replace(Path(pdfs_dir) / n)\n"
            ),
            "saved_bound_path_replace": (
                "from pathlib import Path\n"
                "def publish(tmp, pdfs_dir, n):\n"
                "    put = Path(tmp).replace\n"
                "    put(target=Path(pdfs_dir) / n)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(
                    _codes(source, "backend/media/derived_cache_publish.py"),
                    ["INV-STORAGE-002"],
                )
                self.assertEqual(
                    sorted(_codes(source)), ["INV-DURABILITY-001", "INV-STORAGE-002"]
                )
        unmanaged = (
            "import os\n"
            "from pathlib import Path\n"
            "def publish(tmp, thumbs_dir, n):\n"
            "    os.replace(tmp, os.path.join(thumbs_dir, n))\n"
            "    Path(tmp).replace(Path(thumbs_dir) / n)\n"
        )
        self.assertEqual(_codes(unmanaged, "backend/media/derived_cache_publish.py"), [])

    def test_path_move_of_managed_source_or_destination_is_reported(self):
        """Python 3.14 ``Path.move`` / ``move_into`` take the source away and
        may overwrite the destination, like ``rename``, in every module."""
        lp = "from pathlib import Path\ndef f(storage, key, scratch):\n    with storage.local_path(key) as p:\n"
        cases = {
            "bound_move_source": lp + "        Path(p).move(scratch)\n",
            "bound_move_destination": lp + "        Path(scratch).move(target=p)\n",
            "bound_move_into_source": lp + "        Path(p).move_into(scratch)\n",
            "bound_move_into_destination": lp + "        Path(scratch).move_into(target_dir=p)\n",
            "unbound_move_source": lp + "        Path.move(Path(p), scratch)\n",
            "unbound_move_destination": lp + "        Path.move(Path(scratch), p)\n",
            "unbound_move_into_destination": (
                lp + "        Path.move_into(Path(scratch), target_dir=p)\n"
            ),
            "saved_move_source": lp + "        move = Path(p).move\n",
            "saved_move_destination": (
                "from pathlib import Path\n"
                "def f(storage, key, scratch):\n"
                "    move = Path(scratch).move_into\n"
                "    with storage.local_path(key) as p:\n"
                "        move(p)\n"
            ),
        }
        for label, source in cases.items():
            for relpath in ("backend/new_feature.py", "backend/storage/objects.py"):
                with self.subTest(case=label, relpath=relpath):
                    self.assertEqual(_codes(source, relpath), ["INV-STORAGE-002"])
        unmanaged = (
            "from pathlib import Path\n"
            "def f(scratch, other):\n"
            "    Path(scratch).move(other)\n"
            "    Path(scratch).move_into(target_dir=other)\n"
            "    Path.move(Path(scratch), other)\n"
        )
        self.assertEqual(_codes(unmanaged), [])

    def test_getattr_and_walrus_move_destinations_are_reported(self):
        """A constant ``getattr``, a walrus or a ``getattr`` of a stored
        attribute names the same bound move as ``p.move``."""
        lp = (
            "from pathlib import Path\n"
            "def f(storage, key, scratch, people_dir):\n"
            "    with storage.local_path(key) as p:\n"
        )
        cases = {
            "getattr_move": lp + "        getattr(Path(scratch), 'move')(p)\n",
            "getattr_move_into_target_dir": (
                lp + "        getattr(Path(scratch), 'move_into')(target_dir=people_dir)\n"
            ),
            "getattr_rename": lp + "        getattr(Path(scratch), 'rename')(p)\n",
            "walrus_move": lp + "        (m := Path(scratch).move)(p)\n",
            "walrus_getattr_rename": lp + "        (m := getattr(Path(scratch), 'rename'))(p)\n",
            "getattr_of_stored_attribute": (
                "from pathlib import Path\n"
                "class H:\n"
                "    def f(self, storage, key, scratch):\n"
                "        self.mv = Path(scratch).move\n"
                "        with storage.local_path(key) as p:\n"
                "            getattr(self, 'mv')(p)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source), ["INV-STORAGE-002"])
        replace = lp + "        getattr(Path(scratch), 'replace')(p)\n"
        self.assertEqual(sorted(_codes(replace)), ["INV-DURABILITY-001", "INV-STORAGE-002"])
        self.assertEqual(
            _codes(replace, "backend/media/derived_cache_publish.py"), ["INV-STORAGE-002"]
        )
        unmanaged = (
            "from pathlib import Path\n"
            "def f(scratch, other):\n"
            "    getattr(Path(scratch), 'move')(other)\n"
            "    getattr(Path(scratch), 'move_into')(target_dir=other)\n"
        )
        self.assertEqual(_codes(unmanaged), [])

    def test_unrelated_file_cleanup_passes(self):
        cases = {
            "pure_path_other_dir": (
                "import os\n"
                "from pathlib import PurePath\n"
                "def prune(thumbs_dir, name):\n"
                "    os.remove(PurePath(thumbs_dir) / name)\n"
            ),
            "scandir_context_manager_other_dir": (
                "import os\n"
                "def prune(thumbs_dir):\n"
                "    with os.scandir(thumbs_dir) as entries:\n"
                "        for entry in entries:\n"
                "            os.remove(entry.path)\n"
            ),
            "rename_scratch_file": (
                "import os, tempfile\n"
                "def rotate(log_dir):\n"
                "    os.rename(os.path.join(log_dir, 'a.log'), os.path.join(log_dir, 'a.1'))\n"
            ),
            "rmtree_scratch_dir": (
                "import shutil, tempfile\n"
                "def cleanup():\n"
                "    scratch = tempfile.mkdtemp()\n"
                "    shutil.rmtree(scratch)\n"
            ),
            "thumbnail_cache": (
                "import os\n"
                "def prune(thumbs_dir, fname):\n"
                "    os.remove(os.path.join(thumbs_dir, fname))\n"
            ),
            "index_files": (
                "import os\n"
                "def discard(db_path):\n"
                "    for suffix in ('', '-wal'):\n"
                "        os.remove(db_path + suffix)\n"
            ),
            "processing_inbox_source": (
                "import os\n"
                "def finish(source_abs):\n"
                "    os.remove(source_abs)\n"
            ),
            "backup_archive": (
                "import os\n"
                "def cleanup(archive_path):\n"
                "    os.unlink(archive_path)\n"
            ),
            "rebound_away_from_managed": (
                "import os\n"
                "def f(pdfs_dir, cache_dir, n):\n"
                "    path = os.path.join(pdfs_dir, n)\n"
                "    path = os.path.join(cache_dir, n)\n"
                "    os.remove(path)\n"
            ),
            "shadowed_os": (
                "def f(os, pdfs_dir, n):\n"
                "    os.remove(pdfs_dir + n)\n"
            ),
            "cache_dir_glob": (
                "from pathlib import Path\n"
                "def purge(thumbs_dir):\n"
                "    for path in Path(thumbs_dir).glob('*.webp'):\n"
                "        path.unlink()\n"
            ),
            "cache_scandir": (
                "import os\n"
                "def purge(thumbs_dir):\n"
                "    for entry in os.scandir(thumbs_dir):\n"
                "        os.remove(entry.path)\n"
            ),
            "unrelated_unlink_method": (
                "def f(pdfs_dir, link):\n"
                "    link.unlink(pdfs_dir)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source), [])


class ManagedObjectFilesystemCallTests(unittest.TestCase):
    """INV-STORAGE-005: no filesystem call on a managed-object path outside backend/storage/."""

    _CASES = {
        "os_stat_join": (
            "import os\n"
            "def size(pdfs_dir, name):\n"
            "    return os.stat(os.path.join(pdfs_dir, name)).st_size\n"
        ),
        "os_path_getsize_config_attribute": (
            "import os\n"
            "def size(config, name):\n"
            "    return os.path.getsize(os.path.join(config.pdfs_dir, name))\n"
        ),
        "os_path_exists": (
            "import os\n"
            "def f(pdfs_dir, n):\n"
            "    return os.path.exists(os.path.join(pdfs_dir, n))\n"
        ),
        "from_os_path_import_isfile_alias": (
            "import os\n"
            "from os.path import isfile as is_there\n"
            "def f(pdfs_dir, n):\n"
            "    return is_there(os.path.join(pdfs_dir, n))\n"
        ),
        "os_path_module_alias": (
            "from os import path as osp\n"
            "def f(pdfs_dir, n):\n"
            "    return osp.getmtime(osp.join(pdfs_dir, n))\n"
        ),
        "os_path_realpath_dir": (
            "import os\n"
            "def root(pdfs_dir):\n"
            "    return os.path.realpath(pdfs_dir)\n"
        ),
        "os_listdir_people_dir": (
            "import os\n"
            "def names(people_dir):\n"
            "    return os.listdir(people_dir)\n"
        ),
        "constant_getattr_stat": (
            "import os\n"
            "def f(pdfs_dir, n):\n"
            "    return getattr(os, 'stat')(os.path.join(pdfs_dir, n))\n"
        ),
        "saved_stat_alias": (
            "import os\n"
            "def f(pdfs_dir, n):\n"
            "    st = os.stat\n"
            "    return st(f'{pdfs_dir}/{n}')\n"
        ),
        "partial_prebound_stat": (
            "import functools, os\n"
            "def f(pdfs_dir, n):\n"
            "    return functools.partial(os.stat, os.path.join(pdfs_dir, n))()\n"
        ),
        "builtin_open_read": (
            "import os\n"
            "def read(pdfs_dir, n):\n"
            "    with open(os.path.join(pdfs_dir, n), 'rb') as fh:\n"
            "        return fh.read()\n"
        ),
        "io_open_keyword": (
            "import io, os\n"
            "def read(pdfs_dir, n):\n"
            "    return io.open(file=os.path.join(pdfs_dir, n))\n"
        ),
        "path_stat": (
            "from pathlib import Path\n"
            "def f(pdfs_dir, n):\n"
            "    return (Path(pdfs_dir) / n).stat()\n"
        ),
        "path_read_bytes": (
            "from pathlib import Path\n"
            "def f(pdfs_dir, n):\n"
            "    return Path(pdfs_dir, n).read_bytes()\n"
        ),
        "path_exists_saved_bound_method": (
            "from pathlib import Path\n"
            "def f(pdfs_dir, n):\n"
            "    there = (Path(pdfs_dir) / n).exists\n"
            "    return there()\n"
        ),
        "path_iterdir": (
            "from pathlib import Path\n"
            "def f(people_dir):\n"
            "    return list(Path(people_dir).iterdir())\n"
        ),
        "unbound_path_stat": (
            "from pathlib import Path\n"
            "def f(pdfs_dir, n):\n"
            "    return Path.stat(Path(pdfs_dir) / n)\n"
        ),
        "tempfile_dir": (
            "import os, tempfile\n"
            "def stage(pdfs_dir):\n"
            "    return tempfile.mkstemp(dir=os.path.realpath(pdfs_dir))\n"
        ),
        "shutil_copytree": (
            "import shutil\n"
            "def snapshot(pdfs_dir, dest):\n"
            "    shutil.copytree(pdfs_dir, dest)\n"
        ),
        "local_path_target": (
            "import os\n"
            "def size(storage, key):\n"
            "    with storage.local_path(key) as path:\n"
            "        return os.path.getsize(path)\n"
        ),
        "local_path_target_walrus": (
            "import os\n"
            "def size(storage, key):\n"
            "    with (cm := storage.local_path(key)) as path:\n"
            "        return os.stat(path)\n"
        ),
        "readable_path_target": (
            "from backend.storage.objects import readable_path\n"
            "def read(storage, key):\n"
            "    with readable_path(storage, key) as path:\n"
            "        with open(path, 'rb') as fh:\n"
            "            return fh.read()\n"
        ),
        "readable_path_module_attribute": (
            "from pathlib import Path\n"
            "from backend.storage import objects\n"
            "def read(storage, key):\n"
            "    with objects.readable_path(storage, key, suffix='.pdf') as path:\n"
            "        return Path(path).stat()\n"
        ),
        "bound_hardlink_to_managed_argument": (
            "from pathlib import Path\n"
            "def f(storage, key, scratch):\n"
            "    with storage.local_path(key) as path:\n"
            "        Path(scratch).hardlink_to(path)\n"
        ),
        "bound_symlink_to_managed_argument": (
            "from pathlib import Path\n"
            "def f(storage, key, scratch):\n"
            "    with storage.local_path(key) as path:\n"
            "        Path(scratch).symlink_to(target=path)\n"
        ),
        "bound_samefile_managed_argument": (
            "import os\n"
            "from pathlib import Path\n"
            "def f(pdfs_dir, n, scratch):\n"
            "    return Path(scratch).samefile(os.path.join(pdfs_dir, n))\n"
        ),
        "saved_bound_hardlink_to": (
            "from pathlib import Path\n"
            "def f(storage, key, scratch):\n"
            "    link = Path(scratch).hardlink_to\n"
            "    with storage.local_path(key) as path:\n"
            "        link(path)\n"
        ),
        "constant_getattr_bound_symlink_to": (
            "from pathlib import Path\n"
            "def f(storage, key, scratch):\n"
            "    with storage.local_path(key) as path:\n"
            "        getattr(Path(scratch), 'symlink_to')(path)\n"
        ),
        "bound_copy_managed_source": (
            "from pathlib import Path\n"
            "def f(storage, key, scratch):\n"
            "    with storage.local_path(key) as path:\n"
            "        Path(path).copy(scratch)\n"
        ),
        "bound_copy_managed_destination": (
            "from pathlib import Path\n"
            "def f(storage, key, scratch):\n"
            "    with storage.local_path(key) as path:\n"
            "        Path(scratch).copy(target=path)\n"
        ),
        "bound_copy_into_managed_destination": (
            "from pathlib import Path\n"
            "def f(people_dir, scratch):\n"
            "    Path(scratch).copy_into(target_dir=people_dir)\n"
        ),
        "unbound_copy_managed_destination": (
            "from pathlib import Path\n"
            "def f(storage, key, scratch):\n"
            "    with storage.local_path(key) as path:\n"
            "        Path.copy(Path(scratch), path)\n"
        ),
        "unbound_copy_into_managed_source": (
            "from pathlib import Path\n"
            "def f(pdfs_dir, n, scratch):\n"
            "    Path.copy_into(Path(pdfs_dir) / n, scratch)\n"
        ),
        "saved_copy_managed_destination": (
            "from pathlib import Path\n"
            "def f(storage, key, scratch):\n"
            "    copy = Path(scratch).copy\n"
            "    with storage.local_path(key) as path:\n"
            "        copy(path)\n"
        ),
        "saved_copy_into_managed_source": (
            "from pathlib import Path\n"
            "def f(pdfs_dir, n, scratch):\n"
            "    copy = (Path(pdfs_dir) / n).copy_into\n"
            "    copy(scratch)\n"
        ),
        "getattr_of_stored_bound_hardlink_to": (
            "from pathlib import Path\n"
            "class H:\n"
            "    def f(self, storage, key, scratch):\n"
            "        self.link = Path(scratch).hardlink_to\n"
            "        with storage.local_path(key) as path:\n"
            "            getattr(self, 'link')(path)\n"
        ),
        "make_archive_root_dir": (
            "import shutil\n"
            "def snapshot(people_dir, dest):\n"
            "    return shutil.make_archive(dest, 'zip', root_dir=people_dir)\n"
        ),
        "zipfile_on_managed_path": (
            "import os, zipfile\n"
            "def read(pdfs_dir, n):\n"
            "    return zipfile.ZipFile(os.path.join(pdfs_dir, n))\n"
        ),
        "tarfile_open_on_managed_path": (
            "import os, tarfile\n"
            "def read(pdfs_dir, n):\n"
            "    return tarfile.open(os.path.join(pdfs_dir, n))\n"
        ),
    }

    def test_blocks_filesystem_calls_on_managed_object_paths(self):
        for label, source in self._CASES.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source), ["INV-STORAGE-005"])

    def test_covers_prks_app_and_every_backend_package(self):
        source = self._CASES["os_stat_join"]
        for relpath in ("prks_app.py", "backend/server.py", "backend/domain/new.py", "backend/media/x.py"):
            with self.subTest(relpath=relpath):
                self.assertEqual(_codes(source, relpath), ["INV-STORAGE-005"])

    def test_message_names_the_backend(self):
        [finding] = checker.check_source(self._CASES["os_stat_join"], "backend/new_feature.py")
        self.assertIn("os.stat()", finding.message)
        self.assertIn("outside backend/storage/", finding.message)
        self.assertIn("StorageBackend", finding.message)

    def test_storage_package_owns_the_layout(self):
        for label, source in self._CASES.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, "backend/storage/objects.py"), [])

    def test_a_people_dir_listing_removal_is_reported(self):
        source = (
            "import os\n"
            "def prune(people_dir, safe):\n"
            "    for fname in os.listdir(people_dir):\n"
            "        if fname.startswith(safe + '_'):\n"
            "            os.remove(os.path.join(people_dir, fname))\n"
        )
        self.assertEqual(
            _codes(source), ["INV-STORAGE-005", "INV-STORAGE-002"]
        )

    def test_one_finding_per_call_owned_by_another_rule(self):
        """A removal is INV-STORAGE-002, a copy INV-STORAGE-001 and an adapter
        write INV-ADAPTER-001; the same line is not INV-STORAGE-005 too."""
        cases = {
            "removal_of_resolved_path": (
                "import os\n"
                "def drop(pdfs_dir, n):\n"
                "    os.remove(os.path.realpath(os.path.join(pdfs_dir, n)))\n",
                "backend/new_feature.py",
                ["INV-STORAGE-002"],
            ),
            "shutil_copy2": (
                "import os, shutil\n"
                "def copy(pdfs_dir, n, dest):\n"
                "    shutil.copy2(os.path.join(pdfs_dir, n), dest)\n",
                "backend/new_feature.py",
                ["INV-STORAGE-001"],
            ),
            "adapter_write": (
                "import os\n"
                "def f(n, d):\n"
                "    open(os.path.join(pdfs_dir, n), 'wb').write(d)\n",
                "backend/server.py",
                ["INV-ADAPTER-001"],
            ),
            "adapter_exclusive_create": (
                "import os\n"
                "def f(n):\n"
                "    open(os.path.join(pdfs_dir, n), 'xb')\n",
                "backend/server.py",
                ["INV-ADAPTER-001"],
            ),
        }
        for label, (source, relpath, expected) in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, relpath), expected)

    def test_unrelated_and_handed_on_paths_pass(self):
        cases = {
            "string_join_only": (
                "import os\n"
                "def name(pdfs_dir, n):\n"
                "    return os.path.basename(os.path.join(pdfs_dir, n))\n"
            ),
            "other_component_dirs": (
                "import os\n"
                "def f(thumbs_dir, db_path, n):\n"
                "    os.stat(os.path.join(thumbs_dir, n))\n"
                "    return os.path.exists(db_path)\n"
            ),
            "readable_path_handed_to_pdf_engine": (
                "import pymupdf\n"
                "from backend.storage.objects import readable_path\n"
                "def render(storage, key):\n"
                "    with readable_path(storage, key) as path:\n"
                "        return pymupdf.open(path)\n"
            ),
            "local_path_handed_to_helper": (
                "from backend.pdf.pdf_linearize import is_pdf_linearized\n"
                "def check(storage, key):\n"
                "    with storage.local_path(key) as path:\n"
                "        return is_pdf_linearized(path)\n"
            ),
            "open_read_through_backend": (
                "def read(storage, key):\n"
                "    with storage.open_read(key) as fh:\n"
                "        return fh.read()\n"
            ),
            "local_path_target_rebound": (
                "import os\n"
                "def f(storage, key, scratch):\n"
                "    with storage.local_path(key) as path:\n"
                "        path = scratch\n"
                "        return os.stat(path)\n"
            ),
            "unrelated_context_manager": (
                "import os, tempfile\n"
                "def f():\n"
                "    with tempfile.TemporaryDirectory() as scratch:\n"
                "        return os.listdir(scratch)\n"
            ),
            "shadowed_os": "def f(os, pdfs_dir):\n    return os.stat(pdfs_dir)\n",
            "bound_copy_unmanaged": (
                "from pathlib import Path\n"
                "def f(scratch, other):\n"
                "    Path(scratch).copy(other)\n"
                "    Path.copy_into(Path(scratch), target_dir=other)\n"
            ),
            "bound_hardlink_to_unmanaged": (
                "from pathlib import Path\n"
                "def f(scratch, other):\n"
                "    link = Path(scratch).hardlink_to\n"
                "    link(other)\n"
                "    Path(scratch).symlink_to(Path(other))\n"
                "    return Path(scratch).samefile(other)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source), [])

    def test_documented_limits(self):
        """The limits boundaries.py states: none of these is reported."""
        cases = {
            "helper_parameter_renamed": (
                "import os\n"
                "def _size(path):\n"
                "    return os.path.getsize(path)\n"
                "def size(pdfs_dir, n):\n"
                "    return _size(os.path.join(pdfs_dir, n))\n"
            ),
            "root_and_literal_namespace_dir": (
                "import os\n"
                "def f(config, n):\n"
                "    return os.stat(os.path.join(config.root, 'pdfs', n))\n"
            ),
            "context_manager_stored_first": (
                "import os\n"
                "def f(storage, key):\n"
                "    cm = storage.local_path(key)\n"
                "    with cm as path:\n"
                "        return os.stat(path)\n"
            ),
            "exit_stack": (
                "import contextlib, os\n"
                "def f(storage, key):\n"
                "    with contextlib.ExitStack() as stack:\n"
                "        path = stack.enter_context(storage.local_path(key))\n"
                "        return os.stat(path)\n"
            ),
            "computed_getattr": (
                "import os\n"
                "def f(pdfs_dir, op):\n"
                "    return getattr(os, op)(pdfs_dir)\n"
            ),
            "archive_member_write": (
                "import os\n"
                "def add(archive, pdfs_dir, n):\n"
                "    archive.write(os.path.join(pdfs_dir, n))\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source), [])


class HttpAdapterBoundaryTests(unittest.TestCase):
    """INV-ADAPTER-001/002: backend/server.py stays a thin HTTP adapter."""

    _SERVER = "backend/server.py"

    def test_existing_durability_invariants_cover_the_adapter(self):
        """The #188 durability/removal primitives are owned by existing rules
        with no server.py exemption; this pins that adapter coverage."""
        cases = {
            "shutil_copy2": (
                "import shutil\ndef f(a, b):\n    shutil.copy2(a, b)\n",
                "INV-STORAGE-001",
            ),
            "shutil_copyfile_alias": (
                "from shutil import copyfile as cp\ndef f(a, b):\n    cp(a, b)\n",
                "INV-STORAGE-001",
            ),
            "os_replace": ("import os\ndef f(a, b):\n    os.replace(a, b)\n", "INV-DURABILITY-001"),
            "path_replace": (
                "from pathlib import Path\ndef f(a, b):\n    Path(a).replace(b)\n",
                "INV-DURABILITY-001",
            ),
            "os_fsync": ("import os\ndef f(fd):\n    os.fsync(fd)\n", "INV-DURABILITY-002"),
            "managed_os_remove": (
                "import os\ndef f(n):\n    os.remove(os.path.join(pdfs_dir, n))\n",
                "INV-STORAGE-002",
            ),
            "managed_path_unlink": (
                "from pathlib import Path\ndef f(n):\n    (Path(pdfs_dir) / n).unlink()\n",
                "INV-STORAGE-002",
            ),
            "managed_shutil_move": (
                "import shutil\ndef f(n, d):\n    shutil.move(os.path.join(pdfs_dir, n), d)\n",
                "INV-STORAGE-002",
            ),
        }
        for label, (source, code) in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), [code])

    def test_blocks_exclusive_create_in_adapter(self):
        cases = {
            "open_xb": "def f(p):\n    with open(p, 'xb') as fh:\n        fh.write(b'')\n",
            "open_keywords": "def f(p):\n    open(file=p, mode='x')\n",
            "local_alias": "o = open\ndef f(p):\n    o(p, 'xb')\n",
            "io_open_module_alias": "import io as i\ndef f(p):\n    i.open(p, 'xb')\n",
            "io_open_import_alias": "from io import open as op\ndef f(p):\n    op(p, 'xb')\n",
            "builtins_getattr": (
                "import builtins\ndef f(p):\n    getattr(builtins, 'open')(p, 'xb')\n"
            ),
            "walrus_callee": "def f(p):\n    (o := open)(p, 'xb')\n",
            "stored_on_attribute": (
                "class H:\n    def f(self, p):\n        self.o = open\n        self.o(p, 'xb')\n"
            ),
            "partial_prebound_mode": (
                "import functools\ndef f(p):\n    o = functools.partial(open, p, 'xb')\n    o()\n"
            ),
            "partial_mode_at_call": (
                "from functools import partial\ndef f(p):\n    o = partial(open, p)\n    o('xb')\n"
            ),
            "opaque_mode": "def f(p, mode):\n    open(p, mode)\n",
            "os_open_excl": (
                "import os\ndef f(p):\n"
                "    os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)\n"
            ),
            "os_open_import_aliases": (
                "from os import open as oo, O_CREAT, O_EXCL as X\ndef f(p):\n    oo(p, O_CREAT | X)\n"
            ),
            "os_open_opaque_flags": (
                "import os\ndef f(p):\n    flags = os.O_CREAT | os.O_EXCL\n    os.open(p, flags)\n"
            ),
            "path_open_x": "from pathlib import Path\ndef f(n):\n    Path(n).open('xb')\n",
            "path_open_unbound": (
                "import pathlib\ndef f(n):\n    pathlib.Path.open(pathlib.Path(n), mode='xb')\n"
            ),
            "path_open_getattr": (
                "from pathlib import Path\ndef f(n):\n    getattr(Path(n), 'open')('xb')\n"
            ),
            "path_touch_exclusive": (
                "from pathlib import Path\ndef f(n):\n    Path(n).touch(exist_ok=False)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), ["INV-ADAPTER-001"])

    def test_blocks_managed_pdf_store_in_adapter(self):
        """Non-exclusive writes are adapter-legal except into a managed-PDF path."""
        cases = {
            "open_wb": "import os\ndef f(n, d):\n    open(os.path.join(pdfs_dir, n), 'wb').write(d)\n",
            "open_append": "def f(n):\n    open(os.path.join(pdfs_dir, n), 'ab')\n",
            "path_open_update": (
                "from pathlib import Path\ndef f(n):\n    (Path(pdfs_dir) / n).open('r+b')\n"
            ),
            "write_bytes": (
                "from pathlib import Path\ndef f(n, d):\n    (Path(pdfs_dir) / n).write_bytes(d)\n"
            ),
            "saved_write_bytes": (
                "from pathlib import Path\ndef f(n, d):\n"
                "    w = Path(os.path.join(pdfs_dir, n)).write_bytes\n    w(d)\n"
            ),
            "unbound_write_text": (
                "from pathlib import Path\ndef f(n):\n    Path.write_text(Path(pdfs_dir, n), 'x')\n"
            ),
            "touch": "from pathlib import Path\ndef f(n):\n    (Path(pdfs_dir) / n).touch()\n",
            "os_open_trunc": (
                "import os\ndef f(n):\n"
                "    os.open(os.path.join(pdfs_dir, n), os.O_WRONLY | os.O_TRUNC)\n"
            ),
            "mkstemp_in_managed_dir": "import tempfile\ndef f():\n    tempfile.mkstemp(dir=pdfs_dir)\n",
            "named_temp_in_managed_dir": (
                "from tempfile import NamedTemporaryFile as T\ndef f():\n"
                "    T(delete=False, dir=pdfs_dir)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), ["INV-ADAPTER-001"])

    def test_blocks_process_orchestration_in_adapter(self):
        run = "['qpdf', '--linearize', a, a + '.tmp']"
        # The import and the call (or callable reference) are reported separately.
        both = ["INV-ADAPTER-002", "INV-ADAPTER-002"]
        cases = {
            "subprocess_run": (f"import subprocess\ndef f(a):\n    subprocess.run({run})\n", both),
            "module_alias": (f"import subprocess as sp\ndef f(a):\n    sp.Popen({run})\n", both),
            "import_alias_rebound": (
                f"from subprocess import run as r\ndef f(a):\n    x = r\n    x({run})\n",
                both,
            ),
            "passed_uncalled": (
                "from subprocess import check_call\n"
                f"def f(pool, a):\n    pool.submit(check_call, {run})\n",
                both,
            ),
            "asyncio_subprocess_module": ("from asyncio import subprocess\n", ["INV-ADAPTER-002"]),
            "os_system": ("import os\ndef f(a):\n    os.system('qpdf ' + a)\n", ["INV-ADAPTER-002"]),
            "os_popen_getattr": (
                "import os\ndef f(a):\n    getattr(os, 'popen')('qpdf ' + a)\n",
                ["INV-ADAPTER-002"],
            ),
            "os_posix_spawnp_alias": (
                "from os import posix_spawnp as sp\ndef f(a, env):\n    sp('qpdf', ['qpdf', a], env)\n",
                ["INV-ADAPTER-002"],
            ),
            "stored_on_attribute": (
                "import os\nclass H:\n    def f(self, a):\n"
                "        self.sh = os.system\n        self.sh('qpdf ' + a)\n",
                ["INV-ADAPTER-002"],
            ),
            "inline_partial": (
                "import os, functools\ndef f(a):\n"
                "    functools.partial(os.execv, 'qpdf')(['qpdf', a])\n",
                ["INV-ADAPTER-002"],
            ),
            "asyncio_exec": (
                "import asyncio\nasync def f(a):\n    await asyncio.create_subprocess_exec('qpdf', a)\n",
                ["INV-ADAPTER-002"],
            ),
            "asyncio_subprocess_attribute_exec": (
                "import asyncio\nasync def f(a):\n"
                "    await asyncio.subprocess.create_subprocess_exec('qpdf', a)\n",
                ["INV-ADAPTER-002"],
            ),
            "asyncio_subprocess_attribute_shell": (
                "import asyncio\nasync def f(a):\n"
                "    await asyncio.subprocess.create_subprocess_shell('qpdf ' + a)\n",
                ["INV-ADAPTER-002"],
            ),
            "os_startfile": ("import os\ndef f(p):\n    os.startfile(p)\n", ["INV-ADAPTER-002"]),
            "os_startfile_import_alias": (
                "from os import startfile as sf\ndef f(p):\n    sf(p)\n",
                ["INV-ADAPTER-002"],
            ),
        }
        for label, (source, expected) in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), expected)

    def test_blocks_process_callable_passed_out_of_adapter(self):
        """A process primitive handed to another API (executor, loop, map,
        callback) still runs on the adapter's behalf."""
        cases = {
            "executor_submit": (
                "import os\ndef f(executor, command):\n    executor.submit(os.system, command)\n"
            ),
            "run_in_executor": (
                "import os\ndef f(loop, command):\n"
                "    loop.run_in_executor(None, os.system, command)\n"
            ),
            "pool_map": "import os\ndef f(pool, commands):\n    pool.map(os.system, commands)\n",
            "keyword_callback": "import os\ndef f():\n    dispatch(callback=os.system)\n",
            "local_alias": (
                "import os\ndef f(executor, command):\n"
                "    spawn = os.system\n    executor.submit(spawn, command)\n"
            ),
            "import_alias": (
                "from os import popen as p\ndef f(executor, command):\n"
                "    executor.submit(p, command)\n"
            ),
            "getattr_keyword": "import os\ndef f():\n    dispatch(callback=getattr(os, 'popen'))\n",
            "walrus": "import os\ndef f(pool, cs):\n    pool.map((s := os.system), cs)\n",
            "asyncio_create_subprocess": (
                "import asyncio\ndef f(runner, a):\n"
                "    runner.start(asyncio.create_subprocess_shell, 'qpdf ' + a)\n"
            ),
            "starred_list_literal": (
                "import os\ndef f(executor, command):\n    executor.submit(*[os.system, command])\n"
            ),
            "starred_tuple_literal": (
                "import os\ndef f(executor, command):\n    executor.submit(*(os.popen, command))\n"
            ),
            "double_starred_dict_literal": (
                "import os\ndef f():\n    dispatch(**{'callback': os.system})\n"
            ),
            "partial_of_process_callable": (
                "import os\nfrom functools import partial\ndef f(executor, c):\n"
                "    executor.submit(partial(os.system, c))\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), ["INV-ADAPTER-002"])

    def test_direct_process_call_reports_once(self):
        source = "import os\ndef f(command):\n    os.system(command)\n"
        self.assertEqual(_codes(source, self._SERVER), ["INV-ADAPTER-002"])

    def test_ordinary_callbacks_pass(self):
        cases = {
            "stdlib_callbacks": (
                "import os\ndef f(executor, pool, loop, paths):\n"
                "    executor.submit(os.path.exists, paths[0])\n"
                "    pool.map(os.path.getsize, paths)\n"
                "    loop.run_in_executor(None, os.stat, paths[0])\n"
                "    sorted(paths, key=os.path.basename)\n"
            ),
            "approved_helper_callbacks": (
                "from backend.pdf.pdf_linearize import linearize_pdf_to, is_pdf_linearized\n"
                "def f(executor, paths):\n"
                "    executor.submit(linearize_pdf_to, paths[0], paths[1], context='bulk')\n"
                "    list(filter(is_pdf_linearized, paths))\n"
            ),
            "local_callbacks": (
                "import threading\ndef work(x):\n    return x\n"
                "def f(executor, x):\n"
                "    executor.submit(work, x)\n"
                "    threading.Thread(target=work, args=(x,), daemon=True).start()\n"
                "    dispatch(callback=lambda: work(x))\n"
            ),
            "shadowed_os": "def f(executor, os, c):\n    executor.submit(os.system, c)\n",
            # A list that merely contains the callable is data, not a passed callable.
            "plain_list_argument": "import os\ndef f():\n    consume([os.system])\n",
            "starred_non_literal": "import os\ndef f(executor, items):\n    executor.submit(*items)\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), [])

    def test_blocks_saved_bound_path_open_and_touch(self):
        """A saved bound ``Path.open`` / ``Path.touch`` keeps its method and
        its receiver's managed-PDF provenance until it is called."""
        path = "from pathlib import Path\n"
        cases = {
            "saved_open_managed_write": (
                "def f(n):\n    managed_path = Path(pdfs_dir) / n\n"
                "    writer = managed_path.open\n    writer('wb')\n"
            ),
            "saved_touch_exclusive": (
                "def f(n):\n    path = Path(n)\n    creator = path.touch\n    creator(exist_ok=False)\n"
            ),
            "attribute_stored_open": (
                "class H:\n    def f(self, n):\n        managed_path = Path(pdfs_dir) / n\n"
                "        self.writer = managed_path.open\n        self.writer('wb')\n"
            ),
            "saved_getattr_open_exclusive": (
                "def f(n):\n    managed_path = Path(n)\n"
                "    writer = getattr(managed_path, 'open')\n    writer('xb')\n"
            ),
            "saved_touch_managed": (
                "def f(n):\n    creator = (Path(pdfs_dir) / n).touch\n    creator()\n"
            ),
            "getattr_of_attribute_stored_open_exclusive": (
                "class H:\n    def f(self, n):\n        self.writer = Path(n).open\n"
                "        getattr(self, 'writer')('xb')\n"
            ),
        }
        # Saving a managed Path's method is itself INV-STORAGE-005, on the
        # line before the call that writes.
        saved_managed = {"saved_open_managed_write", "attribute_stored_open", "saved_touch_managed"}
        for label, source in cases.items():
            with self.subTest(case=label):
                expected = ["INV-ADAPTER-001"]
                if label in saved_managed:
                    expected.append("INV-STORAGE-005")
                self.assertEqual(sorted(_codes(path + source, self._SERVER)), expected)
        self.assertEqual(
            _codes(
                path + "def f(n):\n    reader = (Path(pdfs_dir) / n).open\n    reader('rb')\n",
                self._SERVER,
            ),
            ["INV-STORAGE-005"],
        )
        controls = {
            "saved_open_non_managed_write": (
                "def f(n):\n    writer = (Path(thumbs_dir) / n).open\n    writer('wb')\n"
            ),
            "saved_touch_default": "def f(n):\n    creator = Path(n).touch\n    creator()\n",
        }
        for label, source in controls.items():
            with self.subTest(control=label):
                self.assertEqual(_codes(path + source, self._SERVER), [])

    def test_stored_partial_is_checked_as_the_combined_call(self):
        """Construction and invocation are analyzed together; pre-bound
        arguments keep the provenance they had where the partial was built."""
        cases = {
            "open_target_bound_mode_at_call": (
                "import functools, os\ndef f(n):\n"
                "    managed_path = os.path.join(pdfs_dir, n)\n"
                "    writer = functools.partial(open, managed_path)\n    writer('wb')\n"
            ),
            "open_mode_bound_target_at_call": (
                "import functools, os\ndef f(n):\n"
                "    writer = functools.partial(open, mode='wb')\n"
                "    writer(os.path.join(pdfs_dir, n))\n"
            ),
            "os_open_target_bound_flags_at_call": (
                "import functools, os\ndef f(n):\n"
                "    o = functools.partial(os.open, os.path.join(pdfs_dir, n))\n"
                "    o(os.O_WRONLY | os.O_TRUNC)\n"
            ),
            "unbound_path_open_receiver_bound": (
                "import functools\nfrom pathlib import Path\ndef f(n):\n"
                "    w = functools.partial(Path.open, Path(pdfs_dir) / n)\n    w('wb')\n"
            ),
            "attribute_stored_partial": (
                "from functools import partial\nclass H:\n    def f(self, n):\n"
                "        self.w = partial(open, os.path.join(pdfs_dir, n))\n        self.w('ab')\n"
            ),
            "nested_stored_partials": (
                "import functools, os\ndef f(n):\n"
                "    p1 = functools.partial(open, os.path.join(pdfs_dir, n))\n"
                "    p2 = functools.partial(p1, 'wb')\n    p2()\n"
            ),
            "inline_nested_target_rebound_away": (
                "import functools, os\ndef f(n):\n"
                "    p = os.path.join(pdfs_dir, n)\n"
                "    writer = functools.partial(functools.partial(open, p))\n"
                "    p = os.path.join(thumbs_dir, n)\n    writer('wb')\n"
            ),
            "inline_nested_bound_method_receiver": (
                "import functools\nfrom pathlib import Path\ndef f(n):\n"
                "    p = Path(pdfs_dir) / n\n"
                "    writer = functools.partial(functools.partial(p.open))\n"
                "    p = Path(thumbs_dir) / n\n    writer('wb')\n"
            ),
            "exclusive_mode_at_call": (
                "import functools\ndef f(p):\n    o = functools.partial(open, p)\n    o('xb')\n"
            ),
        }
        # A partial that pre-binds a managed path is INV-STORAGE-005 where it
        # is built; the write is INV-ADAPTER-001 where it is invoked.
        prebound_managed = {
            "attribute_stored_partial",
            "inline_nested_bound_method_receiver",
            "inline_nested_target_rebound_away",
            "nested_stored_partials",
            "open_target_bound_mode_at_call",
            "os_open_target_bound_flags_at_call",
            "unbound_path_open_receiver_bound",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                expected = ["INV-ADAPTER-001"]
                if label in prebound_managed:
                    expected.append("INV-STORAGE-005")
                self.assertEqual(sorted(_codes(source, self._SERVER)), expected)
        self.assertLessEqual(prebound_managed, set(cases))
        self.assertEqual(
            _codes(
                "import functools, os\ndef f(n):\n"
                "    reader = functools.partial(open, os.path.join(pdfs_dir, n))\n    reader('rb')\n",
                self._SERVER,
            ),
            ["INV-STORAGE-005"],
        )
        controls = {
            "non_managed_target": (
                "import functools, os\ndef f(n):\n"
                "    writer = functools.partial(open, os.path.join(thumbs_dir, n))\n    writer('wb')\n"
            ),
            "inline_nested_target_rebound_to_managed": (
                "import functools, os\ndef f(n):\n"
                "    p = os.path.join(thumbs_dir, n)\n"
                "    writer = functools.partial(functools.partial(open, p))\n"
                "    p = os.path.join(pdfs_dir, n)\n    writer('wb')\n"
            ),
            "target_rebound_after_construction": (
                "import functools, os\ndef f(n):\n"
                "    p = os.path.join(thumbs_dir, n)\n    writer = functools.partial(open, p)\n"
                "    p = os.path.join(pdfs_dir, n)\n    writer('wb')\n"
            ),
            "unknown_target": "import functools\ndef f(p):\n    w = functools.partial(open, p)\n    w('wb')\n",
        }
        for label, source in controls.items():
            with self.subTest(control=label):
                self.assertEqual(_codes(source, self._SERVER), [])

    def test_blocks_event_loop_process_methods(self):
        cases = {
            "running_loop_exec": (
                "import asyncio\nasync def f(a):\n    loop = asyncio.get_running_loop()\n"
                "    await loop.subprocess_exec(Proto, 'qpdf', a)\n"
            ),
            "event_loop_shell": (
                "import asyncio\nasync def f(a):\n"
                "    await asyncio.get_event_loop().subprocess_shell(Proto, 'qpdf ' + a)\n"
            ),
            "getattr_exec": (
                "import asyncio\nasync def f(a):\n    loop = asyncio.get_running_loop()\n"
                "    await getattr(loop, 'subprocess_exec')(Proto, 'qpdf', a)\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), ["INV-ADAPTER-002"])
        control = (
            "import asyncio\nasync def f(work):\n    loop = asyncio.get_running_loop()\n"
            "    await loop.run_in_executor(None, work)\n    loop.call_soon(work)\n"
            "    runner.subprocess_executor_count()\n"
        )
        self.assertEqual(_codes(control, self._SERVER), [])

    def test_blocks_multiprocessing_process_creation(self):
        cases = {
            "module_alias_process": (
                "import multiprocessing as mp\ndef f(w):\n    mp.Process(target=w).start()\n"
            ),
            "module_alias_pool": (
                "import multiprocessing as mp\ndef f(w, xs):\n    with mp.Pool(2) as pool:\n"
                "        pool.map(w, xs)\n"
            ),
            "import_alias_process": (
                "from multiprocessing import Process as P\ndef f(w):\n    P(target=w).start()\n"
            ),
            "import_alias_pool": "from multiprocessing import Pool as Q\ndef f():\n    Q()\n",
            "pool_module": "import multiprocessing.pool\ndef f():\n    multiprocessing.pool.Pool()\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), ["INV-ADAPTER-002"])
        # Importing or inspecting the module is not process creation.
        control = "import multiprocessing\ndef f():\n    return multiprocessing.cpu_count()\n"
        self.assertEqual(_codes(control, self._SERVER), [])

    def test_no_duplicate_findings(self):
        cases = {
            "direct_call": "import os\ndef f(c):\n    os.system(c)\n",
            "stored_partial_of_process": (
                "import os\nfrom functools import partial\ndef f(c):\n"
                "    p = partial(os.system, c)\n    p()\n"
            ),
            "fully_bound_stored_partial": (
                "import functools, os\ndef f(n):\n"
                "    w = functools.partial(open, os.path.join(pdfs_dir, n), 'wb')\n    w()\n"
            ),
            "asyncio_pipe_argument": (
                "import asyncio\nasync def f(a):\n"
                "    await asyncio.create_subprocess_exec('qpdf', a, stdout=asyncio.subprocess.PIPE)\n"
            ),
            "saved_bound_open": (
                "from pathlib import Path\ndef f(n):\n    w = Path(n).open\n    w('xb')\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(len(_codes(source, self._SERVER)), 1)
        # ``subprocess.PIPE`` is a constant, not a callable passed along:
        # only the import and the call are reported.
        pipe = "import subprocess\ndef f(c):\n    subprocess.run(c, stdout=subprocess.PIPE)\n"
        self.assertEqual(_codes(pipe, self._SERVER), ["INV-ADAPTER-002", "INV-ADAPTER-002"])

    def test_messages_point_to_approved_helpers(self):
        exclusive = checker.check_source("def f(p):\n    open(p, 'xb')\n", self._SERVER)
        store = checker.check_source(
            "def f(n):\n    open(os.path.join(pdfs_dir, n), 'wb')\n", self._SERVER
        )
        process = checker.check_source("import os\ndef f(a):\n    os.system(a)\n", self._SERVER)
        self.assertEqual(len(exclusive), 1)
        self.assertEqual(len(store), 1)
        for finding in [*exclusive, *store]:
            self.assertIn("backend.storage.objects", finding.message)
            self.assertIn("StorageBackend.put_new", finding.message)
        self.assertEqual(len(process), 1)
        self.assertIn("backend.pdf.pdf_linearize", process[0].message)
        self.assertIn("linearize_pdf_to", process[0].message)

    def test_same_orchestration_passes_in_focused_modules(self):
        """The rules are scoped to the adapter: the focused modules that own
        these primitives keep using them."""
        cases = {
            "backend/storage/objects.py": (
                "import os\ndef _create(pdfs_dir, name, data):\n"
                "    with open(os.path.join(pdfs_dir, name), 'xb') as fp:\n"
                "        fp.write(data)\n"
            ),
            "backend/pdf/pdf_linearize.py": (
                "import shutil, subprocess\ndef lin(pdf_path, tmp_path):\n"
                "    qpdf = shutil.which('qpdf')\n"
                "    return subprocess.run([qpdf, '--linearize', pdf_path, tmp_path],\n"
                "                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)\n"
            ),
            "backend/media/derived_cache_publish.py": (
                "import os\ndef stage(tmp_path):\n"
                "    return os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)\n"
            ),
        }
        for relpath, source in cases.items():
            with self.subTest(relpath=relpath):
                self.assertEqual(_codes(source, relpath), [])

    def test_the_route_families_and_the_http_layer_are_the_adapter(self):
        """#1424 moved the routes out of ``backend/server.py``: the rules follow them."""
        for relpath in ("backend/server.py", "backend/api/new_controller.py", "backend/web/new_layer.py"):
            with self.subTest(relpath=relpath):
                self.assertEqual(_codes("import subprocess\n", relpath), ["INV-ADAPTER-002"])

    def test_managed_reads_are_storage_findings_not_adapter_findings(self):
        """A read of a managed path claims no storage authority, but it still
        skips the StorageBackend (INV-STORAGE-005)."""
        cases = {
            "serve_managed_pdf": (
                "import os\ndef get(path):\n"
                "    pdf_path = os.path.join(pdfs_dir, path)\n"
                "    size = os.path.getsize(pdf_path)\n"
                "    with open(pdf_path, 'rb') as f:\n"
                "        return size, f.read()\n",
                2,
            ),
            "default_mode_and_pathlib_reads": (
                "from pathlib import Path\ndef get(n):\n"
                "    p = Path(pdfs_dir) / n\n"
                "    with p.open('rb') as fh:\n"
                "        fh.read()\n"
                "    open(p).close()\n"
                "    return p.read_bytes(), p.stat().st_size\n",
                3,
            ),
        }
        for label, (source, count) in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), ["INV-STORAGE-005"] * count)

    def test_ordinary_adapter_code_passes(self):
        cases = {
            "approved_storage_and_linearize_helpers": (
                "from backend.pdf.pdf_linearize import linearize_pdf_to, is_pdf_linearized\n"
                "def post(storage, key, write):\n"
                "    storage.put_new(key, write)\n"
                "    abs_path = os.path.join(pdfs_dir, key.name)\n"
                "    if abs_path and not is_pdf_linearized(abs_path):\n"
                "        linearize_pdf_to(abs_path, abs_path + '.linearized', context='upload')\n"
            ),
            "non_managed_writes": (
                "import os, tempfile\nfrom pathlib import Path\ndef f(n, d):\n"
                "    with open(os.path.join(thumbs_dir, n), 'wb') as fh:\n"
                "        fh.write(d)\n"
                "    Path(thumbs_dir, n).write_bytes(d)\n"
                "    Path(thumbs_dir, n).touch()\n"
                "    tempfile.mkstemp()\n"
            ),
            "read_only_os_open": "import os\ndef f(p):\n    os.close(os.open(p, os.O_RDONLY))\n",
            "path_parsing": (
                "import os\nfrom urllib.parse import urlparse, unquote\ndef f(raw):\n"
                "    path = unquote(urlparse(raw).path)\n"
                "    return os.path.basename(path), path.replace('/', '_')\n"
            ),
            "unrelated_open_methods": (
                "import fitz, webbrowser\ndef f(p, zf, url):\n"
                "    fitz.open(p)\n    zf.open('member', 'r')\n    webbrowser.open(url)\n"
            ),
            "shadowed_open": "def f(open, p):\n    open(p, 'xb')\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_codes(source, self._SERVER), [])

    def test_repo_scan_reports_adapter_violations(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "backend").mkdir()
            (root / "backend" / "server.py").write_text(
                "import subprocess\ndef f(p):\n    open(p, 'xb')\n",
                encoding="utf-8",
            )
            codes = sorted(f.code for f in checker.check_repo(root))
            self.assertEqual(codes, ["INV-ADAPTER-001", "INV-ADAPTER-002"])


def _schema_codes(source: str, relpath: str = "tests/test_new_feature.py") -> list[str]:
    return [f.code for f in checker.check_test_schema_snapshots(source, relpath)]


# Fixture sources that contain a schema-version *assignment* are concatenated
# from two literals so this module does not itself trip INV-TESTS-001.
_SOURCE_TEXT_SNAPSHOT = (
    'self.assertIn("LATEST_SCHEMA_VERSION = ' + '17", _read(_SCHEMA))\n'
)


class DynamicImportTests(unittest.TestCase):
    """INV-IMPORT-001 (#1513): no dynamic import hides a layer crossing."""

    _DOMAIN = "backend/domain/works/example.py"
    _ALLOWED = "backend/runtime/dependency_check.py"

    def _codes(self, source: str, relpath: str = _DOMAIN) -> list[str]:
        return [f.code for f in checker.check_source(source, relpath)]

    def test_blocks_backend_literals(self):
        cases = {
            "import_module": "import importlib\nimportlib.import_module('backend.web')\n",
            "alias": "from importlib import import_module as load\nload('backend.web')\n",
            "module_alias": "import importlib as il\nil.import_module('backend.api')\n",
            "keyword": "import importlib\nimportlib.import_module(name='backend.web')\n",
            "relative": "import importlib\nimportlib.import_module('.web', 'backend')\n",
            "dunder": "__import__('backend.db')\n",
            "importlib_dunder": "import importlib\nimportlib.__import__('backend.sync')\n",
            "builtins_dunder": "import builtins\nbuiltins.__import__('backend.web')\n",
            "find_spec": "import importlib.util\nimportlib.util.find_spec('backend.sync')\n",
            "util_alias": "from importlib import util\nutil.find_spec('backend.web')\n",
            "find_spec_alias": "from importlib.util import find_spec as fs\nfs('backend.web')\n",
            "nested": "def f():\n    import importlib\n    return importlib.import_module('backend.web')\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(self._codes(source), ["INV-IMPORT-001"])

    def test_blocks_relative_dunder_import_levels(self):
        cases = {
            "positional": "__import__('web', globals(), None, [], 2)\n",
            "keyword": "__import__('web', level=1)\n",
            "builtins": "import builtins\nbuiltins.__import__('web', None, None, (), 1)\n",
            "importlib": "import importlib\nimportlib.__import__('web', level=2)\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(self._codes(source), ["INV-IMPORT-001"])
                self.assertEqual(self._codes(source, self._ALLOWED), ["INV-IMPORT-001"])

    def test_dunder_import_level_zero_is_absolute(self):
        for source in (
            "__import__('json', level=0)\n",
            "__import__('json', None, None, (), 0)\n",
        ):
            with self.subTest(source=source):
                self.assertEqual(self._codes(source), [])

    def test_backend_literal_with_computed_level_is_never_exempt(self):
        source = "def f(level):\n    return __import__('backend.web', level=level)\n"
        self.assertEqual(self._codes(source), ["INV-IMPORT-001"])
        self.assertEqual(self._codes(source, self._ALLOWED), ["INV-IMPORT-001"])

    def test_computed_dunder_import_level_needs_the_allowlist(self):
        cases = {
            "variable": "def f(n):\n    return __import__('json', level=n)\n",
            "starred": "def f(a):\n    return __import__('json', *a)\n",
            "kwargs": "def f(k):\n    return __import__('json', **k)\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(self._codes(source), ["INV-IMPORT-001"])
                self.assertEqual(self._codes(source, self._ALLOWED), [])

    def test_aliases_resolve_in_their_own_scope(self):
        """One name bound to different modules in two functions (review of #1527)."""
        load = "def load():\n    import importlib as lib\n    return lib.import_module('backend.web')\n"
        encode = "def encode():\n    import json as lib\n    return lib.dumps({})\n"
        safe_load = "def load():\n    import importlib as lib\n    return lib.import_module('json')\n"
        other = "def other(lib):\n    return lib.import_module('backend.web')\n"
        cases = {
            "importlib_first": (load + encode, ["INV-IMPORT-001"]),
            "json_first": (encode + load, ["INV-IMPORT-001"]),
            "unrelated_receiver_after": (safe_load + other, []),
            "unrelated_receiver_before": (other + safe_load, []),
        }
        for label, (source, codes) in cases.items():
            with self.subTest(case=label):
                self.assertEqual(self._codes(source), codes)

    def test_shadowed_receivers_are_not_dynamic_imports(self):
        cases = {
            "parameter": "import importlib\ndef f(importlib):\n    return importlib.import_module('backend.web')\n",
            "dunder_parameter": "def f(__import__):\n    return __import__('backend.web')\n",
            "dunder_rebound": "__import__ = print\n__import__('backend.web')\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(self._codes(source), [])

    def test_follows_stored_and_prepared_callees(self):
        cases = {
            "stored": "import importlib\nload = importlib.import_module\nload('backend.web')\n",
            "getattr": "import importlib\ngetattr(importlib, 'import_module')('backend.web')\n",
            "partial": (
                "import importlib\nfrom functools import partial\n"
                "partial(importlib.import_module, 'backend.web')()\n"
            ),
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(self._codes(source), ["INV-IMPORT-001"])

    def test_stored_builtin_dunder_import_keeps_its_identity(self):
        stored = "load = __import__\nload('backend.web')\n"
        self.assertEqual(self._codes(stored), ["INV-IMPORT-001"])
        self.assertEqual(self._codes(stored, self._ALLOWED), ["INV-IMPORT-001"])
        shadowed = "def f(__import__):\n    load = __import__\n    return load('backend.web')\n"
        self.assertEqual(self._codes(shadowed), [])

    def test_saved_partials_are_judged_with_their_bound_arguments(self):
        head = "import importlib\nfrom functools import partial\n"
        cases = {
            "bound_stdlib": ("load = partial(importlib.import_module, 'json')\nload()\n", [], []),
            "bound_backend": (
                "load = partial(importlib.import_module, 'backend.web')\nload()\n",
                ["INV-IMPORT-001"],
                ["INV-IMPORT-001"],
            ),
            "name_at_call": (
                "load = partial(importlib.import_module)\nload('backend.web')\n",
                ["INV-IMPORT-001"],
                ["INV-IMPORT-001"],
            ),
            "computed_at_call": (
                "load = partial(importlib.import_module)\ndef f(n):\n    return load(n)\n",
                ["INV-IMPORT-001"],
                [],
            ),
            "nested": (
                "a = partial(importlib.import_module)\nb = partial(a, 'backend.web')\nb()\n",
                ["INV-IMPORT-001"],
                ["INV-IMPORT-001"],
            ),
        }
        for label, (body, codes, allowed_codes) in cases.items():
            with self.subTest(case=label):
                self.assertEqual(self._codes(head + body), codes)
                self.assertEqual(self._codes(head + body, self._ALLOWED), allowed_codes)

    def test_allowlist_never_exempts_a_backend_literal(self):
        source = "import importlib\nimportlib.import_module('backend.web')\n"
        self.assertEqual(self._codes(source, self._ALLOWED), ["INV-IMPORT-001"])

    def test_blocks_computed_names_outside_the_allowlist(self):
        cases = {
            "variable": "import importlib\ndef f(name):\n    return importlib.import_module(name)\n",
            "fstring": "import importlib\ndef f(n):\n    return importlib.import_module(f'backend.{n}')\n",
            "starred": "import importlib\ndef f(args):\n    return importlib.import_module(*args)\n",
            "find_spec": "import importlib.util\ndef f(n):\n    return importlib.util.find_spec(n)\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(self._codes(source), ["INV-IMPORT-001"])
                self.assertEqual(self._codes(source, self._ALLOWED), [])

    def test_allows_third_party_literals_and_unrelated_methods(self):
        cases = {
            "stdlib": "import importlib\nimportlib.import_module('json')\n",
            "find_spec": "import importlib.util\nimportlib.util.find_spec('pip')\n",
            "dunder": "__import__('json')\n",
            "other_receiver": "def f(loader):\n    return loader.import_module('backend.web')\n",
            "statement": "import backend.web\nfrom backend.db import errors\n",
        }
        for label, source in cases.items():
            with self.subTest(case=label):
                self.assertEqual(self._codes(source), [])

    def test_repo_scan_reports_planted_import_module(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "backend" / "domain").mkdir(parents=True)
            (root / "backend" / "domain" / "planted.py").write_text(
                "import importlib\nWEB = importlib.import_module('backend.web')\n",
                encoding="utf-8",
            )
            [finding] = checker.check_repo(root)
            self.assertEqual(
                (finding.code, finding.path, finding.line),
                ("INV-IMPORT-001", "backend/domain/planted.py", 2),
            )

    def test_allowlist_entry_is_stale_without_a_computed_name(self):
        [entry] = [
            e for e in allowlist_entries.boundary_entries() if e.source == "DYNAMIC_IMPORT_ALLOWLIST"
        ]
        self.assertEqual((entry.path, entry.exempts), (self._ALLOWED, "INV-IMPORT-001"))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / self._ALLOWED
            target.parent.mkdir(parents=True)
            target.write_text(
                "import importlib.util\ndef f(n):\n    return importlib.util.find_spec(n)\n",
                encoding="utf-8",
            )
            self.assertEqual(allowlist_entries.check_allowlist_entries(root, [entry]), [])
            target.write_text(
                "import importlib.util\ndef f():\n    return importlib.util.find_spec('pip')\n",
                encoding="utf-8",
            )
            [finding] = allowlist_entries.check_allowlist_entries(root, [entry])
            self.assertIn("no longer needs the INV-IMPORT-001 exemption", finding.message)


class AllowlistEntryTests(unittest.TestCase):
    """INV-ALLOWLIST-001: an allowlist entry names live code."""

    def _check(self, files: dict[str, str], entries: list[allowlist_entries.Entry]):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for relpath, source in files.items():
                path = root / relpath
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(source, encoding="utf-8")
            return allowlist_entries.check_allowlist_entries(root, entries)

    def test_current_allowlists_name_live_code(self):
        findings = checker.check_allowlists(_ROOT)
        self.assertEqual(findings, [], "\n".join(f.render() for f in findings))

    def test_renamed_allowlisted_function_fails(self):
        entry = allowlist_entries.Entry(
            "FIXTURE", "backend/owner.py", 7, qualname="Owner.publish"
        )
        live = "class Owner:\n    def publish(self):\n        pass\n"
        renamed = live.replace("publish", "publish_now")
        self.assertEqual(self._check({"backend/owner.py": live}, [entry]), [])
        [finding] = self._check({"backend/owner.py": renamed}, [entry])
        self.assertEqual(
            (finding.code, finding.path, finding.line),
            ("INV-ALLOWLIST-001", allowlist_entries.BOUNDARIES_RELPATH, 7),
        )
        self.assertIn("Owner.publish is not defined in backend/owner.py", finding.message)

    def test_removing_code_with_its_entry_passes(self):
        kept = allowlist_entries.Entry("FIXTURE", "backend/owner.py", 3, qualname="keep")
        removed = allowlist_entries.Entry("FIXTURE", "backend/owner.py", 4, qualname="drop")
        files = {"backend/owner.py": "def keep():\n    pass\n"}
        self.assertEqual(len(self._check(files, [kept, removed])), 1)
        self.assertEqual(self._check(files, [kept]), [])

    def test_missing_file_fails(self):
        entry = allowlist_entries.Entry("FIXTURE", "backend/gone.py", 3)
        [finding] = self._check({"backend/other.py": "x = 1\n"}, [entry])
        self.assertIn("backend/gone.py does not exist", finding.message)

    def test_empty_package_entry_fails(self):
        entry = allowlist_entries.Entry("FIXTURE", "backend/api/", 4)
        self.assertEqual(self._check({"backend/api/routes.py": "x = 1\n"}, [entry]), [])
        [finding] = self._check({"backend/other.py": "x = 1\n"}, [entry])
        self.assertIn("backend/api/ has no production Python", finding.message)

    def test_unused_durability_exemption_fails(self):
        entry = allowlist_entries.Entry(
            "OS_REPLACE_ALLOWLIST", "backend/publish.py", 5, exempts="INV-DURABILITY-001"
        )
        used = "import os\ndef f(a, b):\n    os.replace(a, b)\n"
        self.assertEqual(self._check({"backend/publish.py": used}, [entry]), [])
        [finding] = self._check({"backend/publish.py": "def f():\n    pass\n"}, [entry])
        self.assertIn("no longer needs the INV-DURABILITY-001 exemption", finding.message)

    def test_entries_point_at_their_boundaries_line(self):
        lines = (_ROOT / allowlist_entries.BOUNDARIES_RELPATH).read_text(encoding="utf-8").splitlines()
        entries = allowlist_entries.boundary_entries()
        self.assertTrue(entries)
        for entry in entries:
            with self.subTest(entry=entry):
                self.assertIn(entry.path, lines[entry.line - 1])


class SchemaVersionSnapshotTests(unittest.TestCase):
    """INV-TESTS-001 (#103): unrelated tests must not pin the current schema."""

    def test_blocks_assert_equal_pins(self):
        for source in (
            "self.assertEqual(PRKS_SCHEMA_VERSION, 17)\n",
            "self.assertEqual(LATEST_SCHEMA_VERSION, 17)\n",
            "self.assertEqual(17, LATEST_SCHEMA_VERSION)\n",
            "self.assertEquals(PRKS_SCHEMA_VERSION, 3)\n",
            "self.assertEqual(db_migrations.LATEST_SCHEMA_VERSION, 17)\n",
            "assertEqual(PRKS_SCHEMA_VERSION, 17, 'msg')\n",
        ):
            with self.subTest(source=source):
                self.assertEqual(_schema_codes(source), ["INV-TESTS-001"])

    def test_blocks_bare_assert_pins(self):
        for source in (
            "assert PRKS_SCHEMA_VERSION == 17\n",
            "assert 17 == LATEST_SCHEMA_VERSION\n",
            "assert x == db_manager.PRKS_SCHEMA_VERSION == 17\n",
        ):
            with self.subTest(source=source):
                self.assertEqual(_schema_codes(source), ["INV-TESTS-001"])

    def test_blocks_source_text_snapshot(self):
        self.assertEqual(_schema_codes(_SOURCE_TEXT_SNAPSHOT), ["INV-TESTS-001"])
        annotated = 'pattern = "LATEST_SCHEMA_VERSION: int = ' + '17"\n'
        self.assertEqual(_schema_codes(annotated), ["INV-TESTS-001"])

    def test_allows_consistency_and_relative_uses(self):
        for source in (
            "self.assertEqual(PRKS_SCHEMA_VERSION, LATEST_SCHEMA_VERSION)\n",
            "self.assertEqual(_version(path), LATEST_SCHEMA_VERSION)\n",
            "ahead = PRKS_SCHEMA_VERSION + 1\n",
            "self.assertEqual(TEXT_INDEX_SCHEMA_VERSION, 2)\n",
            "self.assertGreaterEqual(LATEST_SCHEMA_VERSION, 17)\n",
            "conn.execute('UPDATE schema_version SET version = 12')\n",
            "assert PRKS_SCHEMA_VERSION != 0\n",
            "f'LATEST_SCHEMA_VERSION = {version}\\n'\n",
        ):
            with self.subTest(source=source):
                self.assertEqual(_schema_codes(source), [])

    def test_migration_focused_allowlist_is_narrow(self):
        self.assertEqual(
            checker.SCHEMA_VERSION_SNAPSHOT_ALLOWLIST,
            {"tests/test_db_migrations.py", "tests/test_schema_change_gate.py"},
        )
        source = "self.assertEqual(LATEST_SCHEMA_VERSION, 17)\n"
        for relpath in checker.SCHEMA_VERSION_SNAPSHOT_ALLOWLIST:
            with self.subTest(relpath=relpath):
                self.assertEqual(_schema_codes(source, relpath), [])

    def test_repo_scan_reports_new_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "tests" / "e2e").mkdir(parents=True)
            (root / "tests" / "test_feature.py").write_text(
                "self.assertEqual(PRKS_SCHEMA_VERSION, 17)\n", encoding="utf-8"
            )
            (root / "tests" / "e2e" / "test_ui.py").write_text(
                _SOURCE_TEXT_SNAPSHOT, encoding="utf-8"
            )
            (root / "tests" / "test_db_migrations.py").write_text(
                "self.assertEqual(LATEST_SCHEMA_VERSION, 17)\n", encoding="utf-8"
            )
            findings = checker.check_test_schema_snapshots_repo(root)
        self.assertEqual(
            sorted((f.code, f.path) for f in findings),
            [
                ("INV-TESTS-001", "tests/e2e/test_ui.py"),
                ("INV-TESTS-001", "tests/test_feature.py"),
            ],
        )

    def test_current_repo_tests_pass(self):
        findings = checker.check_test_schema_snapshots_repo(_ROOT)
        self.assertEqual(findings, [], "\n".join(f.render() for f in findings))


if __name__ == "__main__":
    unittest.main()
