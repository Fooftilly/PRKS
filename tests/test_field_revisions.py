"""The field revision decision and its callers (``backend.domain.field_revisions``)."""

import ast
import unittest
from pathlib import Path
from typing import Any

from backend.domain.field_revisions import refusal
from backend.domain.works.metadata_rules import MAX_DURABLE_RESULT_BYTES, serialized_result_bytes

_DOMAIN = Path(__file__).resolve().parents[1] / "backend" / "domain"
_CALLERS = ("research/arguments.py", "research/concepts.py", "research/positions.py",
            "organization/folders.py", "organization/playlists.py", "people/groups.py")
_SUBJECT = {"folder_id": "F-1", "field": "description"}


def decide(base: int, revision: int, current: str = "stored", desired: str = "asked") -> Any:
    return refusal(_SUBJECT, base_revision=base, revision=revision, current=current, desired=desired)


class DecisionTests(unittest.TestCase):
    def test_the_decision_table(self) -> None:
        for base, revision, differs, expected in (
            (0, 0, True, None), (0, 0, False, None),
            (3, 3, True, None), (3, 3, False, None),
            (2, 3, True, (409, "REVISION_CONFLICT")), (2, 3, False, None),
            (0, 3, True, (409, "REVISION_CONFLICT")), (0, 3, False, None),
            (4, 3, True, (400, "FUTURE_REVISION")), (4, 3, False, (400, "FUTURE_REVISION")),
            (1, 0, True, (400, "FUTURE_REVISION")), (1, 0, False, (400, "FUTURE_REVISION")),
        ):
            with self.subTest(base=base, revision=revision, differs=differs):
                desired = "asked" if differs else "stored"
                answer = decide(base, revision, desired=desired)
                if expected is None:
                    self.assertIsNone(answer)
                    continue
                status, code = expected
                self.assertEqual(answer, (status, {**_SUBJECT, "code": code, "current_revision": revision,
                                                   "current_value": "stored", "requested_value": desired}))

    def test_the_subject_is_not_changed(self) -> None:
        subject = dict(_SUBJECT)
        refusal(subject, base_revision=0, revision=1, current="a" * 3000, desired="b")
        self.assertEqual(subject, _SUBJECT)

    def test_values_are_kept_up_to_the_exact_size_a_client_can_store(self) -> None:
        for base in (0, 2):
            with self.subTest(base=base):
                room = MAX_DURABLE_RESULT_BYTES - serialized_result_bytes(decide(base, 1, "", "b")[1])
                largest = decide(base, 1, "a" * room, "b")[1]
                self.assertEqual(serialized_result_bytes(largest), MAX_DURABLE_RESULT_BYTES)
                self.assertEqual((largest["current_value"], largest["requested_value"]), ("a" * room, "b"))
                over = decide(base, 1, "a" * (room + 1), "b")[1]
                self.assertEqual({key: over[key] for key in set(over) - set(largest)},
                                 {"current_preview": "a" * 400, "current_bytes": room + 1, "requested_bytes": 1})
                self.assertFalse({"current_value", "requested_value"} & set(over))


def local_decisions(source: str) -> list[str]:
    """What an ``apply_field_operation`` decides itself instead of asking ``refusal``."""
    (function,) = (node for node in ast.parse(source).body
                   if isinstance(node, ast.FunctionDef) and node.name == "apply_field_operation")
    nodes = list(ast.walk(function))
    found = [node.value for node in nodes
             if isinstance(node, ast.Constant) and node.value in ("FUTURE_REVISION", "REVISION_CONFLICT")]
    found += ["compares base_revision" for node in nodes if isinstance(node, ast.Compare)
              and any(isinstance(side, ast.Name) and side.id == "base_revision"
                      for side in (node.left, *node.comparators))]
    if not any(isinstance(node, ast.Call) and ast.unparse(node.func) == "field_revisions.refusal" for node in nodes):
        found.append("never calls field_revisions.refusal")
    return found


class CallerTests(unittest.TestCase):
    def test_no_caller_decides_a_revision_itself(self) -> None:
        for name in _CALLERS:
            with self.subTest(name):
                self.assertEqual(local_decisions((_DOMAIN / name).read_text(encoding="utf-8")), [])

    def test_the_guard_reports_a_local_decision(self) -> None:
        self.assertEqual(local_decisions(
            "def apply_field_operation(base_revision, revision, result):\n"
            "    if base_revision > revision:\n"
            "        result['code'] = 'FUTURE_REVISION'\n"),
            ["FUTURE_REVISION", "compares base_revision", "never calls field_revisions.refusal"])


if __name__ == "__main__":
    unittest.main()
