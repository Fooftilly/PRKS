"""The combined-field rule index names code and tests that exist and agree (ASVS 2.1.2)."""

import ast
import re
import unittest
from pathlib import Path

from backend.sync import protocol

ROOT = Path(__file__).resolve().parents[1]
DOC = ROOT / "docs" / "api-contract-boundary.md"
CODE = re.compile(r"`([^`]+)`")
REFUSAL_CODE = re.compile(r"^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$")
REFUSAL_ROOTS = ("backend/domain", "backend/sync")
ENVIRONMENT_NAME = "PRKS_"

# Each code that relates no two values, with the kind in the document that excludes it.
EXCLUDED = {
    **dict.fromkeys((
        "ANNOTATION_SET_STALE", "FUTURE_REVISION", "LIBRARY_EPOCH_CHANGED",
        "LIBRARY_EPOCH_REQUIRED", "MERGE_PLAN_CHANGED", "ORDER_CHANGED", "PAGE_LABELS_STALE",
        "PORTRAIT_SOURCE_CHANGED", "REMOTE_IMAGE_NOT_NAMED", "REQUEST_CLOSED", "REVISION_CONFLICT",
        "SOURCE_CHANGED", "SOURCE_REVISION_CONFLICT", "TAG_HAS_LINKS", "WORK_IN_PLAYLIST"), "concurrent change"),
    **dict.fromkeys((
        "ARGUMENT_SOURCE_VERSION_NOT_FOUND", "ENTITY_NOT_FOUND", "FOLDER_NOT_FOUND", "LOOKUP_NOT_FOUND",
        "PERSON_NOT_FOUND", "PLAYLIST_NOT_FOUND", "POSITION_NOT_FOUND", "PROCESSING_OBJECT_MISSING",
        "PROJECT_NOT_FOUND", "ROLE_NOT_PRESENT", "SOURCE_NOT_FOUND", "TAG_NOT_FOUND", "TARGET_NOT_FOUND",
        "VIDEO_URL_INVALID", "WORK_NOT_FOUND"), "lookup"),
    **dict.fromkeys((
        "IIIF_COLLECTION", "IIIF_NOT_AN_ADDRESS", "IIIF_NOT_A_MANIFEST", "IIIF_NO_PAGES", "IIIF_TOO_MANY_PAGES",
        "IMPORT_FORMAT", "IMPORT_NOTHING_CHOSEN", "IMPORT_TOO_LARGE", "IMPORT_TOO_MANY", "INVALID_VERDICT",
        "LOOKUP_INVALID", "MALWARE_DETECTED", "PROCESSING_NOT_A_PDF", "PROCESSING_NOT_THE_PICTURE", "PROCESSING_NOT_THE_SOUND", "PROCESSING_NOT_THE_VIDEO", "PROCESSING_NOT_THE_EBOOK", "PROCESSING_NOT_THE_TEXT",
        "PROCESSING_OBJECT_UNREADABLE",
        "PROCESSING_PICTURE_NO_MEMORY", "PROCESSING_PICTURE_TOO_LARGE", "PROCESSING_PICTURE_UNREADABLE",
        "PLAYER_SITE_ADDRESS", "PLAYER_SITE_KNOWN", "PROCESSING_UPLOAD_TOO_LARGE", "QUERY_TOO_COMPLEX", "QUERY_TOO_LONG", "SOURCE_UNREADABLE"), "one field"),
    **dict.fromkeys((
        "IMPORTED_WORK_DELETED", "PERSON_MERGED", "PROCESSING_ITEM_DELETED", "PROCESSING_ITEM_IMPORTED", "PROCESSING_PAGE_CHANGED",
        "SOURCE_UNAVAILABLE", "TAG_DELETED", "TAG_MERGED", "WORK_MERGED"), "lifecycle state"),
    "PROCESSING_UPLOAD_INCOMPLETE": "framing",
    **dict.fromkeys(("AMBIGUOUS_CONCEPT", "INVALID_SOURCE_STATE"), "server makes"),
    **dict.fromkeys(("LOOKUP_UNAVAILABLE", "MALWARE_SCAN_INCOMPLETE", "PROCESSING_PICTURE_NOT_CHECKED", "PLAYER_SITE_FORBIDS",
                     "PLAYER_SITE_NO_PLAYER", "PLAYER_SITE_SHORT_LINK", "PLAYER_SITE_UNREACHABLE", "STORAGE_FULL"), "not available"),
    **dict.fromkeys(("INVALID_REQUEST", "VALIDATION_ERROR"), "carries another refusal"),
    **dict.fromkeys(("DEFAULT_DRAIN_TIMEOUT_SECONDS", "DEFAULT_LEASE_SECONDS", "FILE_ATTRIBUTE_REPARSE_POINT",
                     "O_CLOEXEC", "O_DIRECTORY", "O_NOFOLLOW"), "not a refusal"),
}


def _rows() -> list[list[str]]:
    text = DOC.read_text(encoding="utf-8")
    section = text[text.index("## Combined-field rules"):]
    section = section[:section.index("\n## ", 1)]
    rows = [[cell.strip() for cell in line.strip().strip("|").split(" | ")]
            for line in section.splitlines() if line.startswith("| ")]
    return [row for row in rows[1:] if not row[0].startswith("---")]


def _refusal_codes() -> dict[str, Path]:
    """Every quoted capital-letter code, wherever the code is written: raised, returned or kept in a constant."""
    found: dict[str, Path] = {}
    for root in REFUSAL_ROOTS:
        for path in sorted((ROOT / root).rglob("*.py")):
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                if isinstance(node, ast.Constant) and isinstance(node.value, str) and REFUSAL_CODE.match(node.value):
                    found.setdefault(node.value, path.relative_to(ROOT))
    names = protocol.supported_operations()
    return {code: path for code, path in found.items()
            if code not in names and not code.startswith(ENVIRONMENT_NAME)}


def _functions(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return {node.name for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}


def _test_source(reference: str) -> str:
    path, class_name, test_name = reference.split("::")
    source = (ROOT / path).read_text(encoding="utf-8")
    for node in ast.parse(source).body:
        if isinstance(node, ast.ClassDef) and node.name == class_name:
            for item in node.body:
                if isinstance(item, ast.FunctionDef) and item.name == test_name:
                    return ast.get_source_segment(source, item) or ""
    raise AssertionError(f"{reference} does not exist")


class CombinedFieldRuleIndexTests(unittest.TestCase):
    def test_every_row_names_functions_refusals_and_tests_that_agree(self) -> None:
        rows = _rows()
        self.assertTrue(rows)
        for data, _rule, refusal, enforced, tests in rows:
            with self.subTest(data=data):
                refusals = [text.lower() for text in CODE.findall(refusal)]
                self.assertTrue(refusals, "name the refusal code or message")
                modules: list[Path] = []
                named = 0
                for item in CODE.findall(enforced):
                    if item.endswith(".py"):
                        modules.append(ROOT / item)
                    else:
                        self.assertIn(item, _functions(modules[-1]), modules[-1])
                        named += 1
                self.assertTrue(named, "name the function that enforces the rule")
                code = "\n".join(path.read_text(encoding="utf-8") for path in modules).lower()
                for text in refusals:
                    self.assertIn(text, code, "the refusal is not in a named module")
                references = CODE.findall(tests)
                self.assertTrue(references, "name a test")
                for reference in references:
                    source = _test_source(reference).lower()
                    self.assertTrue(any(text in source for text in refusals),
                                    f"{reference} names none of the refusals")

    def test_every_refusal_code_has_a_row_or_an_exclusion(self) -> None:
        listed = {text.upper() for row in _rows() for text in CODE.findall(row[2])}
        codes = _refusal_codes()
        missing = [f"{code} ({path})" for code, path in sorted(codes.items())
                   if code not in listed and code not in EXCLUDED]
        self.assertFalse(missing, "give each code a row, or an exclusion that the document names:\n"
                         + "\n".join(missing))
        self.assertEqual(sorted(set(EXCLUDED) - set(codes)), [], "remove the exclusions of codes that are gone")
        self.assertEqual(sorted(set(EXCLUDED) & listed), [], "a code with a row is not excluded")

    def test_each_exclusion_kind_is_named_in_the_document(self) -> None:
        text = DOC.read_text(encoding="utf-8")
        section = " ".join(text[text.index("## Combined-field rules"):text.index("| Data | Rule |")].split())
        for kind in sorted(set(EXCLUDED.values())):
            with self.subTest(kind=kind):
                self.assertIn(kind, section)

    def test_the_code_scan_finds_a_code_in_each_form(self) -> None:
        codes = _refusal_codes()
        for code in ("MERGE_BLOCKED", "OP_ID_REUSE", "PAGE_LABELS_UNREADABLE", "CONCEPT_EXISTS",
                     "UNSUPPORTED_SOURCE_TRANSITION", "PERSON_HAS_LINKS"):
            with self.subTest(code=code):
                self.assertIn(code, codes)
        self.assertNotIn("MERGE_TAG", codes)
        self.assertNotIn("PRKS_TRUSTED_PROXIES", codes)


if __name__ == "__main__":
    unittest.main()
