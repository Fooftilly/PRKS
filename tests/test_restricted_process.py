"""The restricted child boundary for untrusted documents (#1785).

The probe child (``tests/restricted_probe_child.py``) confines itself and
tries what the boundary must refuse. On Linux the kernel must confine it:
these tests fail, never skip, on a Linux host without Landlock or libseccomp,
because PRKS refuses to process documents there.
"""

import os
import platform
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

import yaml

from backend.runtime import restricted_process
from backend.runtime.restricted_process import ChildBusy, ConfinementUnavailable, Limits

LINUX = platform.system() == "Linux"
PROBE = "tests.restricted_probe_child"


@unittest.skipUnless(LINUX, "confinement is Linux only; other hosts refuse (see the fail-closed test)")
class ConfinementTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory(prefix="prks-restricted-test-")
        self.addCleanup(self.dir.cleanup)
        self.input = self.file("input.pdf", b"%PDF-1.4 input")
        self.file("neighbour.txt", b"not for the child")

    def file(self, name: str, data: bytes) -> str:
        path = os.path.join(self.dir.name, name)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def run_probe(self, mode: str, **limits: int) -> restricted_process.Outcome:
        return restricted_process.run(PROBE, [mode], reads=[self.input],
                                      limits=Limits(seconds=limits.pop("seconds", 30), **limits))

    def test_the_child_reads_its_input_and_writes_only_its_scratch(self) -> None:
        with mock.patch.dict(os.environ, {"PRKS_DATABASE_URL": "postgresql://secret@db/prks"}):
            outcome = self.run_probe("probe")
        self.assertEqual(outcome.status, "ok")
        found = outcome.result
        self.assertEqual(found.pop("read_input"), "allowed")
        self.assertEqual(found.pop("write_scratch"), "allowed")
        self.assertEqual(found.pop("thread"), "allowed")
        self.assertEqual(found.pop("own_limits"), "allowed")
        self.assertIs(found.pop("secret_in_env"), False)
        for probe, answer in found.items():
            with self.subTest(probe=probe):
                self.assertEqual(answer, "PermissionError")
        self.assertFalse(os.path.exists(os.path.join(self.dir.name, "escape.txt")))

    def test_the_parent_never_follows_a_link_the_child_leaves(self) -> None:
        secret = self.file("secret.json", b'{"text": "parent-only"}')
        cases = {
            "symlink": lambda path: os.symlink(secret, path),
            "hard link": lambda path: os.link(secret, path),
            "fifo": os.mkfifo,
        }
        for name, make in cases.items():
            with self.subTest(link=name), tempfile.TemporaryDirectory() as scratch:
                make(os.path.join(scratch, restricted_process.RESULT_NAME))
                make(os.path.join(scratch, restricted_process.OUTPUT_NAME))
                target = os.path.join(scratch, "published")
                self.assertIsNone(restricted_process._read_result(scratch, 1 << 20))
                self.assertFalse(restricted_process._copy_child_file(
                    os.path.join(scratch, restricted_process.OUTPUT_NAME), target, 1 << 20))
                self.assertFalse(os.path.exists(target))

    def test_an_output_past_its_bound_is_not_published(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            produced = os.path.join(scratch, restricted_process.OUTPUT_NAME)
            with open(produced, "wb") as handle:
                handle.write(b"x" * 11)
            target = os.path.join(scratch, "published")
            self.assertFalse(restricted_process._copy_child_file(produced, target, 10))
            self.assertFalse(os.path.exists(target))
            self.assertTrue(restricted_process._copy_child_file(produced, target, 11))
            with open(target, "rb") as handle:
                self.assertEqual(handle.read(), b"x" * 11)

    def test_the_environment_carries_no_setting_of_the_parent(self) -> None:
        with mock.patch.dict(os.environ, {"PRKS_DATABASE_URL": "x", "PRKS_SECRET": "y", "HOME": "/root"}):
            env = restricted_process.child_environment()
        self.assertLessEqual(set(env), {"PYTHONPATH", "LC_ALL", "PYTHONDONTWRITEBYTECODE", "PATH"})

    def test_memory_past_the_limit_is_refused(self) -> None:
        outcome = self.run_probe("memory", memory_bytes=512 * 1024 * 1024)
        self.assertEqual(outcome.result, {"allocate": "MemoryError"})

    def test_output_past_the_file_size_limit_is_refused(self) -> None:
        outcome = self.run_probe("output", output_bytes=1024)
        self.assertEqual(outcome.result, {"write": "OSError"})

    def test_a_child_past_its_time_is_killed_with_its_group(self) -> None:
        started = []
        real = subprocess.Popen

        def popen(*args, **kwargs):
            started.append(real(*args, **kwargs))
            return started[-1]

        with mock.patch.object(restricted_process.subprocess, "Popen", side_effect=popen):
            outcome = self.run_probe("hang", seconds=2)
        self.assertEqual(outcome.status, "timeout")
        self.assertIsNotNone(started[0].returncode)
        with self.assertRaises(ProcessLookupError):
            os.killpg(started[0].pid, 0)

    def run_watched(self, mode: str, **limits: int) -> tuple[restricted_process.Outcome, str, str]:
        started = []
        real = subprocess.Popen

        def popen(*args, **kwargs):
            started.append((real(*args, **kwargs), kwargs["cwd"]))
            return started[-1][0]

        published = os.path.join(self.dir.name, "published.pdf")
        with mock.patch.object(restricted_process.subprocess, "Popen", side_effect=popen):
            outcome = restricted_process.run(PROBE, [mode], reads=[self.input], output_to=published,
                                             limits=Limits(seconds=30, **limits))
        proc, scratch = started[0]
        self.assertIsNotNone(proc.returncode)
        return outcome, scratch, published

    def test_a_child_past_its_scratch_bytes_is_killed_and_publishes_nothing(self) -> None:
        mib = 1024 * 1024
        outcome, scratch, published = self.run_watched("fill", output_bytes=mib, result_bytes=mib)
        self.assertEqual(outcome.status, "scratch_exceeded")
        self.assertIsNone(outcome.output)
        self.assertFalse(os.path.exists(published))
        self.assertFalse(os.path.exists(scratch))

    def test_a_child_that_leaves_too_many_files_is_refused(self) -> None:
        outcome, scratch, published = self.run_watched("entries")
        self.assertEqual(outcome.status, "scratch_exceeded")
        self.assertEqual(outcome.result, {})
        self.assertFalse(os.path.exists(published))
        self.assertFalse(os.path.exists(scratch))

    def test_the_scratch_budget_keeps_room_for_the_output_and_the_result(self) -> None:
        limits = Limits.rewrite(10, self.input)
        self.assertEqual(limits.scratch_bytes, limits.output_bytes + limits.result_bytes)

    def test_a_result_past_its_bound_is_not_read(self) -> None:
        self.assertEqual(self.run_probe("big", result_bytes=1024).status, "crashed")

    def test_a_deeply_nested_result_is_no_result(self) -> None:
        self.assertEqual(self.run_probe("nested").status, "crashed")

    def test_a_child_that_cannot_confine_itself_is_reported_unconfined(self) -> None:
        self.assertEqual(self.run_probe("unconfined").status, "unconfined")

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf is not installed")
    def test_a_native_program_reads_only_its_input(self) -> None:
        import pymupdf

        qpdf = shutil.which("qpdf") or ""
        doc = pymupdf.open()
        doc.new_page()
        valid = self.file("valid.pdf", doc.tobytes())
        doc.close()
        ok = restricted_process.run_program(qpdf, ["--check", valid], reads=[valid], limits=Limits(seconds=30))
        refused = restricted_process.run_program(qpdf, ["--check", os.path.join(self.dir.name, "neighbour.txt")],
                                                 reads=[self.input], limits=Limits(seconds=30))
        self.assertEqual((ok.status, ok.returncode), ("ok", 0))
        self.assertEqual(refused.status, "ok")
        self.assertNotEqual(refused.returncode, 0)

    def test_only_a_listed_program_runs(self) -> None:
        with self.assertRaises(ValueError):
            restricted_process.run_program("/bin/sh", ["-c", "true"], reads=[], limits=Limits(seconds=30))

    def test_a_native_program_may_not_run_another_program(self) -> None:
        shell = os.path.realpath(shutil.which("sh") or "/bin/sh")
        with mock.patch.object(restricted_process, "PROGRAMS", frozenset({os.path.basename(shell)})):
            outcome = restricted_process.run_program(shell, ["-c", "exec /bin/true"], reads=[],
                                                     limits=Limits(seconds=30))
        self.assertEqual(outcome.status, "ok")
        self.assertNotEqual(outcome.returncode, 0)


class MemoryBudgetTests(unittest.TestCase):
    MIB = 1024 * 1024

    def test_a_reservation_waits_for_room_and_gives_up_at_its_deadline(self) -> None:
        budget = restricted_process.MemoryBudget(300 * self.MIB)
        self.assertEqual(budget.reserve(200 * self.MIB, 1), 200 * self.MIB)
        started = time.monotonic()
        self.assertIsNone(budget.reserve(200 * self.MIB, 0.3))
        self.assertGreaterEqual(time.monotonic() - started, 0.3)
        threading.Timer(0.2, budget.release, (200 * self.MIB,)).start()
        self.assertEqual(budget.reserve(200 * self.MIB, 5), 200 * self.MIB)

    def test_a_limit_above_the_whole_budget_is_lowered_to_it(self) -> None:
        budget = restricted_process.MemoryBudget(300 * self.MIB)
        self.assertEqual(budget.reserve(2048 * self.MIB, 1), 300 * self.MIB)
        self.assertIsNone(budget.reserve(1, 0))

    def test_children_share_the_budget_and_one_without_room_never_starts(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        source = os.path.join(tmp.name, "input.pdf")
        with open(source, "wb") as handle:
            handle.write(b"%PDF-1.4")
        budget = restricted_process.MemoryBudget(512 * self.MIB)
        outcomes: list[restricted_process.Outcome] = []
        with mock.patch.object(restricted_process, "_budget", budget):
            first = threading.Thread(target=lambda: outcomes.append(restricted_process.run(
                PROBE, ["hang"], reads=[source], limits=Limits(seconds=3, memory_bytes=400 * self.MIB))))
            first.start()
            deadline = time.monotonic() + 10
            while budget.reserve(400 * self.MIB, 0) is not None:
                budget.release(400 * self.MIB)
                self.assertLess(time.monotonic(), deadline, "the first child never reserved its memory")
                time.sleep(0.05)
            with self.assertRaises(ChildBusy):
                restricted_process.run(PROBE, ["probe"], reads=[source],
                                       limits=Limits(seconds=0.5, memory_bytes=400 * self.MIB))
            first.join(10)
        self.assertEqual([outcome.status for outcome in outcomes], ["timeout"])
        self.assertIsNotNone(budget.reserve(512 * self.MIB, 0))

    def test_a_child_waits_for_a_slot_at_most_its_time_limit(self) -> None:
        budget = restricted_process.MemoryBudget(512 * self.MIB)
        slots = threading.BoundedSemaphore(1)
        slots.acquire()
        with mock.patch.object(restricted_process, "_budget", budget), \
                mock.patch.object(restricted_process, "_SLOTS", slots):
            started = time.monotonic()
            with self.assertRaises(ChildBusy):
                restricted_process.run(PROBE, ["probe"], reads=[__file__],
                                       limits=Limits(seconds=0.3, memory_bytes=100 * self.MIB))
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(budget.reserve(512 * self.MIB, 0), 512 * self.MIB)

    def test_the_host_limit_is_the_lowest_on_this_process_cgroup_path(self) -> None:
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        limits = {"": "max", "system.slice": str(4096 * self.MIB), "system.slice/prks.service": str(1024 * self.MIB)}
        for relative, value in limits.items():
            os.makedirs(os.path.join(root.name, relative), exist_ok=True)
            with open(os.path.join(root.name, relative, "memory.max"), "w", encoding="ascii") as handle:
                handle.write(value + "\n")
        own = os.path.join(root.name, "self-cgroup")
        with open(own, "w", encoding="ascii") as handle:
            handle.write("0::/system.slice/prks.service\n")
        self.assertEqual(restricted_process.memory_limit_of_this_host(root.name, own), 1024 * self.MIB)
        with open(os.path.join(root.name, "system.slice", "prks.service", "memory.max"), "w", encoding="ascii") as handle:
            handle.write("max\n")
        self.assertEqual(restricted_process.memory_limit_of_this_host(root.name, own), 4096 * self.MIB)

    def test_the_budget_is_the_setting_or_a_quarter_of_the_memory_limit(self) -> None:
        self.assertEqual(restricted_process.budget_from_env({"PRKS_DOCUMENT_MEMORY_BYTES": "1073741824"}),
                         1024 * self.MIB)
        with mock.patch.object(restricted_process, "memory_limit_of_this_host", return_value=8192 * self.MIB):
            self.assertEqual(restricted_process.budget_from_env({}), 2048 * self.MIB)
        with mock.patch.object(restricted_process, "memory_limit_of_this_host", return_value=100 * self.MIB):
            self.assertEqual(restricted_process.budget_from_env({}), restricted_process.MIN_MEMORY_BUDGET)


    def test_compose_defaults_leave_half_of_an_unlimited_host_to_everything_else(self) -> None:
        with open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "docker-compose.yml"),
                  encoding="utf-8") as handle:
            compose = yaml.safe_load(handle)
        roles = [name for name, service in compose["services"].items()
                 if restricted_process.MEMORY_BUDGET_SETTING in (service.get("environment") or {})]
        self.assertEqual(sorted(roles), ["web", "worker"])
        for name in roles:
            self.assertNotIn("mem_limit", compose["services"][name])
        host = 8192 * self.MIB
        environ = {restricted_process.MEMORY_BUDGET_SETTING: ""}
        with mock.patch.object(restricted_process, "memory_limit_of_this_host", return_value=host):
            together = sum(restricted_process.budget_from_env(environ) for _ in roles)
        self.assertLessEqual(together, host // 2)


class FailClosedTests(unittest.TestCase):
    def test_a_host_other_than_linux_cannot_confine(self) -> None:
        with mock.patch.object(restricted_process.platform, "system", return_value="Darwin"), \
                self.assertRaises(ConfinementUnavailable):
            restricted_process.confine([], Limits(seconds=1))

    def test_off_linux_a_run_ends_unconfined_before_it_reads_host_memory(self) -> None:
        with mock.patch.object(restricted_process.platform, "system", return_value="Windows"), \
                mock.patch.object(restricted_process, "_budget", None), \
                mock.patch.object(restricted_process, "memory_limit_of_this_host", side_effect=AttributeError):
            outcome = restricted_process.run(PROBE, ["probe"], reads=[], limits=Limits(seconds=1))
        self.assertEqual(outcome.status, "unconfined")

    def test_a_kernel_without_landlock_truncation_rights_cannot_confine(self) -> None:
        for abi in (-1, 0, 1, 2):
            with self.subTest(abi=abi), mock.patch.object(restricted_process.ctypes, "CDLL") as cdll:
                cdll.return_value.syscall.return_value = abi
                with self.assertRaises(ConfinementUnavailable):
                    restricted_process._landlock([], "/nonexistent", None)
                self.assertEqual(cdll.return_value.syscall.call_count, 1)




class BoundaryGuardTests(unittest.TestCase):
    """Untrusted documents are parsed only in the restricted children."""

    ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    PARSER_MODULES = {
        "backend/pdf/pdf_text.py",
        "backend/pdf/pdf_marked_text.py",
        "backend/pdf/pdf_facts.py",
        "backend/pdf/pdf_page_labels.py",
        "backend/pdf/pdf_details.py",
        "backend/pdf/pdf_repair.py",
        "backend/media/pdf_thumbnail.py",
        "backend/media/person_image.py",
        "backend/media/picture_tiles.py",
        "backend/media/epub.py",
    }
    # In-process parsers: each runs only in its own module's child entry point.
    IN_PROCESS = {
        "backend.pdf.pdf_text": {"extract_pdf", "_pdf_fingerprint", "_annotation_names"},
        "backend.pdf.pdf_marked_text": {"_marked_texts"},
        "backend.pdf.pdf_facts": {"_read"},
        "backend.pdf.pdf_page_labels": {"_open", "_read", "_write"},
        "backend.pdf.pdf_details": {"_write", "merged_packet"},
        "backend.pdf.pdf_repair": {"_repair"},
        "backend.media.pdf_thumbnail": {"render"},
        "backend.media.person_image": {"decode_and_transcode"},
        "backend.media.picture_tiles": {"write_tiles"},
        "backend.media.epub": {"read_package", "_answer", "_write_cover"},
    }
    # Runs mount and filesystem tools on the operator's own paths, never on a document.
    SUBPROCESS_MODULES = {"backend/runtime/restricted_process.py", "backend/storage/root_binding.py"}

    def sources(self):
        import ast

        for folder, _, names in os.walk(os.path.join(self.ROOT, "backend")):
            for name in names:
                if name.endswith(".py"):
                    path = os.path.join(folder, name)
                    rel = os.path.relpath(path, self.ROOT).replace(os.sep, "/")
                    with open(path, encoding="utf-8") as handle:
                        source = handle.read()
                    yield rel, source, ast.parse(source)

    def test_only_the_restricted_children_import_a_document_parser(self) -> None:
        import ast

        for rel, _, tree in self.sources():
            for node in ast.walk(tree):
                names = ([a.name for a in node.names] if isinstance(node, ast.Import)
                         else [node.module or ""] if isinstance(node, ast.ImportFrom) else [])
                for name in names:
                    if name.split(".")[0] in ("pymupdf", "fitz", "PIL", "pi_heif"):
                        with self.subTest(module=rel):
                            self.assertIn(rel, self.PARSER_MODULES)

    def test_an_in_process_parser_is_called_only_inside_its_module(self) -> None:
        import ast

        for rel, _, tree in self.sources():
            module = rel[:-3].replace("/", ".")
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.module in self.IN_PROCESS and node.module != module:
                    for alias in node.names:
                        with self.subTest(module=rel, name=alias.name):
                            self.assertNotIn(alias.name, self.IN_PROCESS[node.module])
                if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                    for owner, private in self.IN_PROCESS.items():
                        if owner != module and node.value.id == owner.rsplit(".", 1)[1] and node.attr in private:
                            with self.subTest(module=rel, name=node.attr):
                                self.fail(f"{rel} calls {owner}.{node.attr} outside its restricted child")

    def test_no_child_process_inherits_the_parent_environment(self) -> None:
        import ast

        for rel, source, tree in self.sources():
            with self.subTest(module=rel):
                self.assertNotIn("dict(os.environ)", source)
            imports = {a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names}
            if "subprocess" in imports:
                with self.subTest(module=rel):
                    self.assertIn(rel, self.SUBPROCESS_MODULES)


class CallerTests(unittest.TestCase):
    """Each document parser goes through the restricted runner with its own bounds."""

    def outcome(self, status: str, result=None, output=None):
        return mock.patch.object(restricted_process, "run", return_value=restricted_process.Outcome(
            status, result or {}, output))

    def test_a_thumbnail_reads_only_its_pdf_within_its_bounds(self) -> None:
        from backend.media import pdf_thumbnail

        with self.outcome("timeout") as run:
            found = pdf_thumbnail.render_bounded("/data/a.pdf", 3)
        self.assertEqual(found.status, "failed")
        self.assertEqual(run.call_args.args, ("backend.media.pdf_thumbnail", ["/data/a.pdf", "3", "0"]))
        self.assertEqual(run.call_args.kwargs["reads"], ["/data/a.pdf"])
        limits = run.call_args.kwargs["limits"]
        self.assertEqual((limits.seconds, limits.output_bytes), (pdf_thumbnail.TIMEOUT_SECONDS, 16 * 1024 * 1024))
        with self.outcome("unconfined"):
            self.assertEqual(pdf_thumbnail.render_bounded("/data/a.pdf", 1).status, "unconfined")

    def test_a_thumbnail_with_an_unknown_image_type_is_refused(self) -> None:
        from backend.media import pdf_thumbnail

        def run(module, args, **kwargs):
            with open(kwargs["output_to"], "wb") as handle:
                handle.write(b"<svg/>")
            return restricted_process.Outcome("ok", {"subtype": "svg+xml"}, kwargs["output_to"])

        with mock.patch.object(restricted_process, "run", side_effect=run):
            self.assertEqual(pdf_thumbnail.render_bounded("/data/a.pdf", 1).status, "failed")

    def test_a_malformed_result_is_a_failure_of_that_document(self) -> None:
        from backend.media import pdf_thumbnail
        from backend.pdf import pdf_page_labels

        def run(result):
            def child(module, args, **kwargs):
                with open(kwargs["output_to"], "wb") as handle:
                    handle.write(b"image")
                return restricted_process.Outcome("ok", result, kwargs["output_to"])
            return child

        image = {"subtype": "webp", "render_ns": 1, "encode_ns": 1, "page_count": 2}
        with mock.patch.object(restricted_process, "run", side_effect=run(image)):
            self.assertEqual(pdf_thumbnail.render_bounded("/data/a.pdf", 1),
                             pdf_thumbnail.Thumbnail("ok", b"image", "webp", 1, 1, 2))
        for changed in ({"subtype": ["webp"]}, {"render_ns": "soon"}, {"encode_ns": None}, {"page_count": -1},
                        {"page_count": True}):
            with self.subTest(thumbnail=changed), \
                    mock.patch.object(restricted_process, "run", side_effect=run(image | changed)):
                self.assertEqual(pdf_thumbnail.render_bounded("/data/a.pdf", 1).status, "failed")
        with mock.patch.object(restricted_process, "run", side_effect=run({})):
            self.assertEqual(pdf_thumbnail.render_bounded("/data/a.pdf", 1).status, "failed")

        rule = [0, "D", "", 1]
        with self.outcome("ok", {"page_count": 3, "rules": [rule]}):
            self.assertEqual(pdf_page_labels.read("/data/a.pdf"), (3, [(0, "D", "", 1)]))
        for result in ({"other": 1}, {"page_count": "3", "rules": [rule]}, {"page_count": 0, "rules": [rule]},
                       {"page_count": 3, "rules": None}, {"page_count": 3, "rules": [rule[:3]]},
                       {"page_count": 3, "rules": [[-1, "D", "", 1]]}, {"page_count": 3, "rules": [[0, 1, "", 1]]}):
            with self.subTest(labels=result), self.outcome("ok", result), \
                    self.assertRaises(pdf_page_labels.PageLabelsTimeout):
                pdf_page_labels.read("/data/a.pdf")

    def test_an_image_is_decoded_only_in_a_child_that_reads_nothing_else(self) -> None:
        from backend.media import person_image

        with self.outcome("unconfined") as run:
            self.assertIsNone(person_image.transcode_bounded(b"\x89PNG"))
        self.assertEqual(run.call_args.kwargs["reads"], [])
        self.assertEqual(run.call_args.kwargs["files"], {"source": b"\x89PNG"})
        with self.outcome("ok", {"subtype": "webp"}) as run:
            self.assertIsNone(person_image.transcode_bounded(b"x", "text/html"))
        run.assert_not_called()

    def test_page_labels_cannot_be_read_on_a_host_that_cannot_confine(self) -> None:
        from backend.pdf import pdf_page_labels

        with self.outcome("unconfined"), self.assertRaises(pdf_page_labels.PageLabelsUnavailable):
            pdf_page_labels.read("/data/a.pdf")
        with self.outcome("timeout"), self.assertRaises(pdf_page_labels.PageLabelsTimeout):
            pdf_page_labels.read("/data/a.pdf")

    def test_a_pdf_rewrite_may_write_and_hold_more_than_its_source(self) -> None:
        from backend.pdf import pdf_linearize, pdf_page_labels

        with tempfile.TemporaryDirectory() as folder:
            source = os.path.join(folder, "big.pdf")
            with open(source, "wb") as handle:
                handle.truncate(300 * 1024 * 1024)  # sparse: past the 256 MiB default output bound
            with self.outcome("crashed") as run, self.assertRaises(pdf_page_labels.PageLabelsTimeout):
                pdf_page_labels.write(source, os.path.join(folder, "out.pdf"), [])
            labels = run.call_args.kwargs["limits"]
            with mock.patch.object(restricted_process, "run_program",
                                   return_value=restricted_process.Outcome("timeout")) as program:
                pdf_linearize._run_qpdf("/usr/bin/qpdf", source, os.path.join(folder, "lin.pdf"), "test")
            qpdf = program.call_args.kwargs["limits"]
        for limits in (labels, qpdf):
            self.assertGreaterEqual(limits.output_bytes, 2 * 300 * 1024 * 1024)
            self.assertGreaterEqual(limits.memory_bytes, 2 * 1024 * 1024 * 1024 + 2 * 300 * 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
