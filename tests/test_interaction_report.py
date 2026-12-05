"""The CI interaction report (#651): a status MUST follow from evidence."""

from __future__ import annotations

import ast
import contextlib
import io
import json
import tempfile
import unittest
import unittest.mock
from collections.abc import Mapping
from pathlib import Path

from scripts.ci import interaction_report as report
from scripts.ci.planted_defects import DEFECTS, Defect
from tests import interaction_evidence

MODULE = "tests.pg.test_work_interactions"
OWNED = "backend/domain/works/notes.py"
PLANTED = (Defect("note-effect", OWNED, "a", "b", MODULE),)


Case = Mapping[str, object]
NOTE: Case = {"array": "pairs", "operation": "note"}
TITLE: Case = {"array": "pairs", "operation": "title"}


def line(outcome: str = "passed", case: Case = NOTE, module: str = MODULE) -> dict[str, object]:
    return {"module": module, "case": case, "outcome": outcome}


def expected(*cases: Case, module: str = MODULE) -> list[dict[str, object]]:
    return [{"module": module, "case": case, "outcome": "expected"} for case in cases or (NOTE,)]


def capability(result: dict, path: str = OWNED) -> dict:
    return next(entry for entry in result["capabilities"] if entry["path"] == path)


class StatusTests(unittest.TestCase):
    def test_an_owned_path_is_verified_when_every_expected_case_of_its_module_passed(self) -> None:
        result = report.build([OWNED], [*expected(NOTE, TITLE), line(case=NOTE), line(case=TITLE)], PLANTED)
        self.assertEqual(capability(result)["status"], "verified")
        self.assertEqual(capability(result)["modules"], [MODULE])
        self.assertEqual(result["executed"][MODULE], {"passed": 2, "failed": 0, "missing": 0})

    def test_an_owned_path_without_evidence_is_never_verified(self) -> None:
        result = report.build([OWNED], [], PLANTED)
        self.assertEqual(capability(result)["status"], "unverified")

    def test_a_shard_that_stopped_before_an_expected_case_verifies_nothing(self) -> None:
        result = report.build([OWNED], [*expected(NOTE, TITLE), line(case=TITLE)], PLANTED)
        self.assertEqual(capability(result)["status"], "unverified")
        self.assertEqual(result["executed"][MODULE], {"passed": 1, "failed": 0, "missing": 1})
        self.assertEqual(result["missing"], [{"module": MODULE, "case": NOTE}])

    def test_passed_cases_without_the_expected_list_verify_nothing(self) -> None:
        result = report.build([OWNED], [line(case=NOTE)], PLANTED)
        self.assertEqual(capability(result)["status"], "unverified")

    def test_a_case_that_passed_in_another_shard_file_counts_once(self) -> None:
        result = report.build([OWNED], [*expected(), *expected(), line(), line()], PLANTED)
        self.assertEqual(result["executed"][MODULE], {"passed": 1, "failed": 0, "missing": 0})
        self.assertEqual(capability(result)["status"], "verified")

    def test_evidence_of_another_module_does_not_verify_the_path(self) -> None:
        other = "tests.pg.test_other"
        result = report.build([OWNED], [*expected(module=other), line(module=other)], PLANTED)
        self.assertEqual(capability(result)["status"], "unverified")

    def test_one_failed_case_fails_the_path_and_names_the_case(self) -> None:
        seed: Case = {"array": "sequences", "seed": 391_002}
        result = report.build([OWNED], [*expected(NOTE, seed), line(), line("failed", seed)], PLANTED)
        self.assertEqual(capability(result)["status"], "failed")
        self.assertEqual(result["failures"], [{"module": MODULE, "case": seed}])

    def test_a_backend_path_no_interaction_test_owns_is_reported_as_not_covered(self) -> None:
        result = report.build(["backend/domain/people/merge.py"], [*expected(), line()], PLANTED)
        self.assertEqual(capability(result, "backend/domain/people/merge.py")["status"], "not covered")

    def test_a_path_loses_its_owner_when_its_planted_defect_is_removed(self) -> None:
        result = report.build([OWNED], [*expected(), line()], ())
        self.assertEqual(capability(result)["status"], "not covered")

    def test_a_change_to_the_test_module_selects_that_module(self) -> None:
        path = "tests/pg/test_work_interactions.py"
        self.assertEqual(capability(report.build([path], [], PLANTED), path)["status"], "unverified")
        self.assertEqual(capability(report.build([path], [*expected(), line()], PLANTED), path)["status"], "verified")

    def test_a_docs_only_change_has_no_capability(self) -> None:
        result = report.build(["docs/wiki/Example.md", "CHANGELOG.md"], [], PLANTED)
        self.assertEqual(result["capabilities"], [])

    def test_an_unsupported_combination_is_listed_and_counts_as_neither_pass_nor_failure(self) -> None:
        unsupported: Case = {"operation": "merge", "target": "deleted"}
        result = report.build([OWNED], [*expected(), line(), line("unsupported", unsupported)], PLANTED)
        self.assertEqual(result["unsupported"], [{"module": MODULE, "case": unsupported}])
        self.assertEqual(result["executed"][MODULE], {"passed": 1, "failed": 0, "missing": 0})
        self.assertEqual(capability(result)["status"], "verified")

    def test_a_failed_prerequisite_check_of_the_module_fails_the_path(self) -> None:
        check: Case = {"check": "a_read_that_names_a_work_of_another_library_fails"}
        result = report.build([OWNED], [*expected(NOTE, check), line(), line("failed", check)], PLANTED)
        self.assertEqual(capability(result)["status"], "failed")
        self.assertEqual(result["failures"], [{"module": MODULE, "case": check}])

    def test_a_failed_case_the_module_did_not_name_fails_the_path(self) -> None:
        result = report.build([OWNED], [*expected(), line(), line("failed", TITLE)], PLANTED)
        self.assertEqual(capability(result)["status"], "failed")

    def test_an_unknown_outcome_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            report.build([OWNED], [line("skipped")], PLANTED)

    def test_the_features_of_a_path_come_from_the_e2e_policy(self) -> None:
        result = report.build(["backend/domain/research/work_commands.py"], [], PLANTED)
        self.assertIn("notes", capability(result, "backend/domain/research/work_commands.py")["features"])


class PlantedOwnerTests(unittest.TestCase):
    def test_each_interaction_module_owns_a_planted_path(self) -> None:
        owners = report.owners(DEFECTS)
        self.assertEqual({module for modules in owners.values() for module in modules}, set(report.MODULES))
        self.assertIn(MODULE, owners[OWNED])


class ModuleTests(unittest.TestCase):
    def test_every_test_of_an_interaction_module_records_its_outcome(self) -> None:
        for module in report.MODULES:
            source = Path(report.REPO, module.replace(".", "/") + ".py").read_text(encoding="utf-8")
            tests = [node for node in ast.walk(ast.parse(source))
                     if isinstance(node, ast.FunctionDef) and node.name.startswith("test_")]
            self.assertTrue(tests)
            for test in tests:
                with self.subTest(module=module, test=test.name):
                    self.assertIn("interaction_evidence.case(", ast.unparse(test))


class EvidenceFileTests(unittest.TestCase):
    def test_the_lines_the_tests_write_are_the_lines_the_report_reads(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = Path(root, "shard-1", "interaction-evidence.jsonl")
            path.parent.mkdir()
            with unittest.mock.patch.dict("os.environ", {interaction_evidence.ENV: str(path)}):
                interaction_evidence.expect(MODULE, [NOTE, {"array": "sequences", "seed": 7}])
                with interaction_evidence.case(MODULE, **NOTE):
                    pass
                with self.assertRaises(AssertionError), interaction_evidence.case(MODULE, array="sequences", seed=7):
                    raise AssertionError
            result = report.build([OWNED], report.read_evidence(Path(root)), PLANTED)
        self.assertEqual(result["executed"][MODULE], {"passed": 1, "failed": 1, "missing": 0})
        self.assertEqual(result["failures"][0]["case"], {"array": "sequences", "seed": 7})

    def test_a_destination_that_cannot_be_written_changes_no_test_outcome(self) -> None:
        with (
            tempfile.TemporaryDirectory() as root,
            unittest.mock.patch.dict("os.environ", {interaction_evidence.ENV: root}),
            unittest.mock.patch.object(interaction_evidence, "_lost", False),
            contextlib.redirect_stderr(io.StringIO()) as said,
        ):
            interaction_evidence.expect(MODULE, [NOTE])
            with interaction_evidence.case(MODULE, **NOTE):
                pass
            with self.assertRaisesRegex(AssertionError, "the assertion"), interaction_evidence.case(MODULE, **TITLE):
                raise AssertionError("the assertion")
            self.assertEqual(said.getvalue().count("\n"), 1)
            self.assertEqual(list(Path(root).iterdir()), [])

    def test_a_lost_line_marks_the_evidence_and_the_report_verifies_nothing(self) -> None:
        with (
            tempfile.TemporaryDirectory() as root,
            unittest.mock.patch.object(interaction_evidence, "_lost", False),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            with unittest.mock.patch.dict("os.environ", {interaction_evidence.ENV: root}):
                interaction_evidence.expect(MODULE, [TITLE])
            with unittest.mock.patch.dict("os.environ", {interaction_evidence.ENV: str(Path(root, "e.jsonl"))}):
                interaction_evidence.expect(MODULE, [NOTE])
                with interaction_evidence.case(MODULE, **NOTE):
                    pass
            result = report.build([OWNED], report.read_evidence(Path(root)), PLANTED)
        self.assertTrue(result["incomplete"])
        self.assertEqual(result["executed"][MODULE], {"passed": 1, "failed": 0, "missing": 0})
        self.assertEqual(capability(result)["status"], "unverified")
        self.assertIn("A test run lost an evidence line", report.render(result))

    def test_expected_cases_cut_short_are_refused(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            path = Path(root, "e.jsonl")
            with unittest.mock.patch.dict("os.environ", {interaction_evidence.ENV: str(path)}):
                interaction_evidence.expect(MODULE, [NOTE, TITLE])
            whole = path.read_text(encoding="utf-8")
            self.assertEqual(whole.count("\n"), 1)
            path.write_text(whole[:-20], encoding="utf-8")
            with self.assertRaises(ValueError):
                report.read_evidence(Path(root))

    def test_a_damaged_line_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            Path(root, "e.jsonl").write_text('{"module": "m"}\n', encoding="utf-8")
            with self.assertRaises(ValueError):
                report.read_evidence(Path(root))

    def test_nothing_is_written_without_the_variable(self) -> None:
        with unittest.mock.patch.dict("os.environ", clear=False) as environ:
            environ.pop(interaction_evidence.ENV, None)
            interaction_evidence.record(MODULE, {"seed": 1}, "passed")


class RenderTests(unittest.TestCase):
    def test_the_text_states_each_status_and_how_to_repeat_a_failure(self) -> None:
        seed: Case = {"array": "sequences", "seed": 391_002}
        lines = [*expected(NOTE, TITLE, seed), line(), line("failed", seed)]
        text = report.render(report.build([OWNED, "backend/domain/people/merge.py"], lines, PLANTED))
        self.assertIn("| `tests.pg.test_work_interactions` | 1 | 1 | 1 |", text)
        self.assertIn("| `backend/domain/works/notes.py` | failed |", text)
        self.assertIn("| `backend/domain/people/merge.py` | not covered |", text)
        self.assertIn("python -m unittest tests.pg.test_work_interactions", text)
        self.assertIn('"seed": 391002', text)

    def test_a_docs_only_change_says_not_applicable(self) -> None:
        text = report.render(report.build(["docs/wiki/Example.md"], [], PLANTED))
        self.assertIn("No backend path changed", text)
        self.assertNotIn("verified", text)

    def test_the_json_form_round_trips(self) -> None:
        result = report.build([OWNED], [*expected(NOTE, TITLE), line()], PLANTED)
        self.assertEqual(json.loads(json.dumps(result)), result)


class CommandTests(unittest.TestCase):
    def run_main(self, changed: object) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as root:
            summary = Path(root, "summary.md")
            evidence = Path(root, "evidence")
            evidence.mkdir()
            Path(evidence, "e.jsonl").write_text(
                "".join(json.dumps(entry) + "\n" for entry in (*expected(), line())), encoding="utf-8")
            with (
                unittest.mock.patch.dict("os.environ", {"GITHUB_STEP_SUMMARY": str(summary)}),
                unittest.mock.patch.object(report.policy, "list_changed_paths", side_effect=changed),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                code = report.main(["--base", "HEAD", "--evidence", str(evidence)])
            return code, summary.read_text(encoding="utf-8")

    def test_the_report_is_added_to_the_job_summary(self) -> None:
        code, text = self.run_main(lambda *_args, **_kwargs: ["tests/pg/test_work_interactions.py"])
        self.assertEqual(code, 0)
        self.assertIn("| `tests/pg/test_work_interactions.py` | verified |", text)

    def test_a_change_list_that_cannot_be_read_reports_not_run_and_verifies_nothing(self) -> None:
        code, text = self.run_main(report.policy.ChangeDiscoveryError("no base"))
        self.assertEqual(code, 0)
        self.assertIn("Not run: no base", text)
        self.assertNotIn("verified", text)


if __name__ == "__main__":
    unittest.main()
