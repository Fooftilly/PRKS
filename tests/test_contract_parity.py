"""Cross-runtime semantic contract parity tests.

These tests protect deliberate Python/JavaScript mirrors that cannot share a
runtime constant. They are intentionally about application contracts, not
generic textual duplication.
"""
from __future__ import annotations

import inspect
import math
import re
import subprocess
import unittest
from pathlib import Path

from backend.api_contract import processing_items as processing_contract
from backend.api_contract import works as works_contract
from backend.domain.activity import pins
from backend.domain.identity import password_policy
from backend.domain.page_labels import rules as page_label_rules
from backend.domain.passages import rules as passage_rules
from backend.domain.people.role_rules import PEOPLE_ROLE_TYPES, PEOPLE_ROLE_TYPE_SET, ROLE_TYPES
from backend.domain.research import argument_rules, concept_rules
from backend.domain.settings import highlight_meanings
from backend.domain.settings.rules import PRKS_BIBTEX_EXPORT_FIELD_IDS
from backend.domain.sources import interface as source_interface
from backend.domain.works import custom_citation_styles, work_commands
from backend.domain.works.metadata_rules import WORK_STATUSES
from backend.media import person_image

ROOT = Path(__file__).resolve().parents[1]
_WORK_STATUS = "frontend-app/src/domain/work-status.ts"
_PEOPLE_ROLES = "frontend-app/src/domain/people-roles.ts"
_FEATURES = "frontend-app/src/features/"

# (browser file, constant, server module, constant): limits the browser copies
# to refuse a value before it is sent. tests/test_field_limits.py compares the
# text fields of the durable store.
_COPIED_LIMITS = (
    (_FEATURES + "account/password-policy.ts", "MIN_PASSWORD_CHARS", password_policy, "MIN_PASSWORD_CHARS"),
    ("frontend/js/sign-in.js", "MIN_PASSWORD_CHARS", password_policy, "MIN_PASSWORD_CHARS"),
    (_FEATURES + "page-labels/model.ts", "MAX_RANGES", page_label_rules, "MAX_RANGES"),
    (_FEATURES + "page-labels/model.ts", "MAX_PREFIX_CHARS", page_label_rules, "MAX_PREFIX_CHARS"),
    (_FEATURES + "page-labels/model.ts", "MAX_FIRST_NUMBER", page_label_rules, "MAX_FIRST_NUMBER"),
    (_FEATURES + "people/portrait/picture.ts", "MAX_BYTES", person_image, "PRKS_PORTRAIT_MAX_DOWNLOAD_BYTES"),
    (_FEATURES + "work/pasted-picture.ts", "MAX_BYTES", person_image, "PRKS_PORTRAIT_MAX_DOWNLOAD_BYTES"),
    (_FEATURES + "work/pasted-picture.ts", "MAX_SIDE", person_image, "PRKS_PORTRAIT_MAX_DIMENSION"),
    (_FEATURES + "work/highlight-meanings.ts", "MAX_MEANINGS", highlight_meanings, "MAX_MEANINGS"),
    (_FEATURES + "work/highlight-meanings.ts", "MEANING_NAME_MAX", highlight_meanings, "NAME_MAX_CHARS"),
    ("frontend/js/local-store.js", "ARGUMENT_MAX_SOURCES", argument_rules, "MAX_SOURCES"),
    ("frontend/js/local-store.js", "ARGUMENT_MAX_TARGETS", argument_rules, "MAX_TARGETS"),
    ("frontend/js/local-store.js", "CONCEPT_MAX_ALIASES", concept_rules, "MAX_ALIASES"),
    ("frontend/js/local-store.js", "CONCEPT_MAX_PARENTS", concept_rules, "MAX_PARENTS"),
    (_FEATURES + "passages/model.ts", "TITLE_MAX", passage_rules, "TITLE_MAX"),
    (_FEATURES + "pins/pins.ts", "PINS_MAX", pins, "PINS_MAX"),
    (_FEATURES + "processing-queue/queue.ts", "PROCESSING_IMPORT_BATCH_LIMIT", processing_contract,
     "IMPORT_BATCH_MAX"),
    ("frontend-app/src/domain/sources.ts", "MAX_SOURCE_ID_CHARS", source_interface, "MAX_ID_CHARS"),
    ("frontend-app/src/api/work-merge.ts", "WORK_FACTS_MAX", works_contract, "WORK_FACTS_MAX"),
    ("frontend-app/src/api/citation-styles.ts", "MAX_CSL_BYTES", custom_citation_styles, "MAX_CSL_BYTES"),
)


def read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


# Slash after these tokens introduces a RegExp literal, not division.
_JS_REGEX_PREV = frozenset("=(,[{;:!&|?~+-*%^}<>")
_JS_REGEX_PREV_KEYWORDS = frozenset({
    "return", "typeof", "case", "do", "else", "in", "instanceof",
    "new", "delete", "void", "throw", "yield", "await",
})


def _js_line_comment_start(source: str, line_start: int, end: int) -> int:
    """Index of a real `//` comment start in [line_start, end), or -1.

    Skips string/template literals, block comments, and RegExp literals
    (including `//` inside character classes) so those are not treated as
    line comments.
    """
    i = line_start
    while i < end:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < end else ""
        if ch in ("'", '"', "`"):
            i = min(_scan_js_quoted_end(source, i), end)
            continue
        if ch == "/":
            if nxt == "/":
                return i
            if nxt == "*":
                i = min(_scan_js_block_comment_end(source, i), end)
                continue
            if _js_regex_allowed(source, i):
                i = min(_scan_js_regex_literal(source, i), end)
                continue
        i += 1
    return -1


def _js_prev_non_comment(source: str, index: int) -> int:
    """Index of the nearest non-trivia char before index, or -1.

    Skips whitespace and block/line comments so RegExp context is taken from
    the preceding code token (e.g. `return /* note */ /"/g`).
    """
    j = index - 1
    while j >= 0:
        while j >= 0 and source[j] in " \t\r\n":
            j -= 1
        if j < 0:
            return -1
        if j >= 1 and source[j - 1] == "*" and source[j] == "/":
            # Walk back to the matching `/*`.
            k = j - 2
            while k >= 1:
                if source[k - 1] == "/" and source[k] == "*":
                    j = k - 2
                    break
                k -= 1
            else:
                return j
            continue
        # If this line has a real `//` comment before j, skip it.
        line_start = source.rfind("\n", 0, j + 1) + 1
        comment = _js_line_comment_start(source, line_start, j + 1)
        if comment != -1:
            j = comment - 1
            continue
        return j
    return -1


def _js_regex_allowed(source: str, index: int) -> bool:
    """True when `/` at index starts a RegExp literal rather than division."""
    j = _js_prev_non_comment(source, index)
    if j < 0:
        return True
    if source[j] in _JS_REGEX_PREV:
        return True
    k = j
    while k >= 0 and (source[k].isalnum() or source[k] in "_$"):
        k -= 1
    word = source[k + 1 : j + 1]
    # Property access like `obj.of / x` is division; bare keyword is RegExp.
    return word in _JS_REGEX_PREV_KEYWORDS and (k < 0 or source[k] != ".")


def _blank_keep_newlines(text: str) -> str:
    return "".join("\n" if c == "\n" else " " for c in text)


def _scan_js_quoted_end(source: str, start: int) -> int:
    """Return index just past a quote/template that begins at start."""
    quote = source[start]
    i = start + 1
    n = len(source)
    while i < n:
        c = source[i]
        if c == "\\" and i + 1 < n:
            i += 2
            continue
        if c == quote:
            return i + 1
        i += 1
    return n


def _scan_js_line_comment_end(source: str, start: int) -> int:
    i = start + 2
    n = len(source)
    while i < n and source[i] != "\n":
        i += 1
    return i


def _scan_js_block_comment_end(source: str, start: int) -> int:
    i = start + 2
    n = len(source)
    while i < n:
        if source[i] == "*" and i + 1 < n and source[i + 1] == "/":
            return i + 2
        i += 1
    return n


def _scan_js_regex_literal(source: str, start: int) -> int:
    """Return index just past a RegExp literal that begins at start (`/`)."""
    i = start + 1
    n = len(source)
    in_class = False
    while i < n:
        c = source[i]
        if c == "\n":
            return start + 1
        if c == "\\" and i + 1 < n:
            i += 2
            continue
        if in_class:
            in_class = c != "]"
            i += 1
            continue
        if c == "[":
            in_class = True
            i += 1
            continue
        if c == "/":
            i += 1
            while i < n and source[i].isalpha():
                i += 1
            return i
        i += 1
    return start + 1


def _emit_optional_blank(out: list[str], chunk: str, blank: bool) -> None:
    out.append(_blank_keep_newlines(chunk) if blank else chunk)


def _emit_string_region(out: list[str], chunk: str, blank_strings: bool) -> None:
    if not blank_strings:
        out.append(chunk)
        return
    if len(chunk) < 2:
        out.append(_blank_keep_newlines(chunk))
        return
    out.append(chunk[0])
    out.append(_blank_keep_newlines(chunk[1:-1]))
    out.append(chunk[-1])


def _scan_js_regions(source: str, *, blank_comments: bool, blank_strings: bool) -> str:
    """Rewrite JS source with optional comment/string blanking.

    Comments are blanked (newlines kept). String/template interiors can be
    blanked so declaration searches never match prose inside quotes. RegExp
    literals are recognized so `/\"/g` does not open a string. Offsets are
    preserved so spans remain usable on a sibling rewrite that keeps strings.
    """
    out: list[str] = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if ch in ("'", '"', "`"):
            end = _scan_js_quoted_end(source, i)
            _emit_string_region(out, source[i:end], blank_strings)
            i = end
            continue
        if ch == "/" and nxt == "/":
            end = _scan_js_line_comment_end(source, i)
            _emit_optional_blank(out, source[i:end], blank_comments)
            i = end
            continue
        if ch == "/" and nxt == "*":
            end = _scan_js_block_comment_end(source, i)
            _emit_optional_blank(out, source[i:end], blank_comments)
            i = end
            continue
        if ch == "/" and _js_regex_allowed(source, i):
            end = _scan_js_regex_literal(source, i)
            out.append(source[i:end])
            i = end
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def active_js_source(source: str) -> str:
    """Comment-free JavaScript with string contents preserved."""
    return _scan_js_regions(source, blank_comments=True, blank_strings=False)


def declaration_search_surface(source: str) -> str:
    """Comment-free JavaScript with string interiors blanked for matching."""
    return _scan_js_regions(source, blank_comments=True, blank_strings=True)


def _require_exactly_one_span(
    source: str,
    pattern: str,
    label: str,
    *,
    flags: int = 0,
) -> re.Match[str]:
    """Find exactly one active declaration; return a match into comment-free source."""
    active = active_js_source(source)
    surface = declaration_search_surface(source)
    spans = [m.span() for m in re.finditer(pattern, surface, flags)]
    if not spans:
        raise AssertionError(f"could not find active JavaScript {label}")
    if len(spans) != 1:
        raise AssertionError(
            f"expected exactly one active JavaScript {label}, found {len(spans)}"
        )
    start, end = spans[0]
    match = re.match(pattern, active[start:end], flags)
    if match is None:
        raise AssertionError(f"active JavaScript {label} failed to reparse")
    return match


def _skip_js_ws(body: str, index: int) -> int:
    n = len(body)
    while index < n and body[index] in " \t\r\n":
        index += 1
    return index


def _read_js_string_literal(body: str, index: int, label: str) -> tuple[str, int]:
    """Return (unescaped contents, index past closing quote)."""
    if index >= len(body) or body[index] not in "'\"":
        raise AssertionError(
            f"unsupported syntax in JavaScript {label}: expected string literal"
        )
    quote = body[index]
    i = index + 1
    out: list[str] = []
    n = len(body)
    while i < n:
        c = body[i]
        if c == "\\" and i + 1 < n:
            out.append(body[i + 1])
            i += 2
            continue
        if c == quote:
            return "".join(out), i + 1
        if c == "\n":
            break
        out.append(c)
        i += 1
    raise AssertionError(
        f"unsupported syntax in JavaScript {label}: unclosed string literal"
    )


def _parse_js_string_array_body(body: str, label: str) -> tuple[str, ...]:
    """Fail-closed: only string literals, commas, and whitespace."""
    i = _skip_js_ws(body, 0)
    n = len(body)
    if i >= n:
        return ()
    items: list[str] = []
    while True:
        value, i = _read_js_string_literal(body, i, label)
        items.append(value)
        i = _skip_js_ws(body, i)
        if i >= n:
            break
        if body[i] != ",":
            raise AssertionError(
                f"unsupported syntax in JavaScript {label}: "
                "expected ',' or end of array"
            )
        i = _skip_js_ws(body, i + 1)
        if i >= n:
            break
    return tuple(items)


def _parse_js_true_object_body(body: str, label: str) -> tuple[str, ...]:
    """Fail-closed: only `key: true` / `'key': true` entries."""
    i = _skip_js_ws(body, 0)
    n = len(body)
    if i >= n:
        raise AssertionError(f"could not parse JavaScript object {label}")
    keys: list[str] = []
    bare_key = re.compile(r"[A-Za-z_$][\w$-]*")
    while True:
        if body[i] in "'\"":
            key, i = _read_js_string_literal(body, i, label)
        else:
            m = bare_key.match(body, i)
            if m is None:
                raise AssertionError(
                    f"unsupported syntax in JavaScript object {label}: "
                    "expected identifier or string key (no spreads/computed keys)"
                )
            key = m.group(0)
            i = m.end()
        i = _skip_js_ws(body, i)
        if i >= n or body[i] != ":":
            raise AssertionError(
                f"unsupported syntax in JavaScript object {label}: expected ':'"
            )
        i = _skip_js_ws(body, i + 1)
        if body[i : i + 4] != "true":
            raise AssertionError(
                f"unsupported syntax in JavaScript object {label}: "
                "expected literal true"
            )
        after = i + 4
        if after < n and (body[after].isalnum() or body[after] in "_$"):
            raise AssertionError(
                f"unsupported syntax in JavaScript object {label}: "
                "expected literal true"
            )
        i = _skip_js_ws(body, after)
        keys.append(key)
        if i >= n:
            break
        if body[i] != ",":
            raise AssertionError(
                f"unsupported syntax in JavaScript object {label}: "
                "expected ',' or end of object"
            )
        i = _skip_js_ws(body, i + 1)
        if i >= n:
            break
    return tuple(keys)


def _parse_js_bibtex_defs_body(body: str, label: str) -> tuple[str, ...]:
    """Fail-closed: only `['id', 'Label']` pairs."""
    i = _skip_js_ws(body, 0)
    n = len(body)
    if i >= n:
        return ()
    ids: list[str] = []
    while True:
        if body[i] != "[":
            raise AssertionError(
                f"unsupported syntax in JavaScript {label}: "
                "expected [id, label] tuple (no spreads)"
            )
        i = _skip_js_ws(body, i + 1)
        field_id, i = _read_js_string_literal(body, i, label)
        i = _skip_js_ws(body, i)
        if i >= n or body[i] != ",":
            raise AssertionError(
                f"unsupported syntax in JavaScript {label}: expected ',' in tuple"
            )
        i = _skip_js_ws(body, i + 1)
        _label, i = _read_js_string_literal(body, i, label)
        i = _skip_js_ws(body, i)
        if i >= n or body[i] != "]":
            raise AssertionError(
                f"unsupported syntax in JavaScript {label}: expected ']' after tuple"
            )
        i = _skip_js_ws(body, i + 1)
        ids.append(field_id)
        if i >= n:
            break
        if body[i] != ",":
            raise AssertionError(
                f"unsupported syntax in JavaScript {label}: "
                "expected ',' or end of array"
            )
        i = _skip_js_ws(body, i + 1)
        if i >= n:
            break
    return tuple(ids)


def js_string_array(source: str, name: str) -> tuple[str, ...]:
    pattern = (
        r"const\s+" + re.escape(name) +
        r"\s*=\s*(?:Object\.freeze\(\s*)?\[(.*?)\]\s*\)?\s*;"
    )
    match = _require_exactly_one_span(
        source, pattern, f"array {name}", flags=re.S,
    )
    return _parse_js_string_array_body(match.group(1), f"array {name}")


def ts_const_string_array(source: str, name: str) -> tuple[str, ...]:
    """`export const NAME = [...] as const` in a TypeScript module."""
    match = _require_exactly_one_span(
        source,
        r"export\s+const\s+" + re.escape(name) + r"\s*=\s*\[(.*?)\]\s*as\s+const\b",
        f"array {name}",
        flags=re.S,
    )
    return _parse_js_string_array_body(match.group(1), f"array {name}")


def js_true_object_keys(source: str, name: str) -> tuple[str, ...]:
    match = _require_exactly_one_span(
        source,
        r"const\s+" + re.escape(name) + r"\s*=\s*\{(.*?)\}\s*;",
        f"object {name}",
        flags=re.S,
    )
    return _parse_js_true_object_body(match.group(1), name)


def js_bibtex_field_ids(source: str) -> tuple[str, ...]:
    match = _require_exactly_one_span(
        source,
        r"const\s+PRKS_BIBTEX_EXPORT_FIELD_DEFS\s*=\s*\[(.*?)\]\s*;",
        "BibTeX Settings field definitions",
        flags=re.S,
    )
    return _parse_js_bibtex_defs_body(
        match.group(1), "BibTeX Settings field definitions"
    )

def js_number(source: str, name: str) -> int:
    """``const NAME = N`` or a product of whole numbers such as ``8 * 1024 * 1024``."""
    # A second binding in another scope counts too: with a type, after a comma, or as a default.
    word = re.escape(name)
    _require_exactly_one_span(
        source,
        r"\b(?:const|let|var)\s+" + word + r"\b|(?<![.\w$])" + word + r"\s*(?::[^=;,\n]*)?=(?![=>])",
        f"declaration of {name}",
    )
    match = _require_exactly_one_span(
        source, r"\bconst\s+" + re.escape(name) + r"\s*=([^;\n]*)(;|\s*\S?)", f"number {name}",
    )
    factors = [factor.strip() for factor in match.group(1).split("*")]
    # Without a semicolon, an operator on the next line continues the expression.
    ended = re.fullmatch(r";|\s*[\w@}]?", match.group(2))
    if not ended or not all(re.fullmatch(r"\d+(?:_\d+)*", factor) for factor in factors):
        raise AssertionError(f"unsupported syntax in JavaScript number {name}: expected a product of whole numbers")
    return math.prod(int(factor) for factor in factors)


class ContractParityTests(unittest.TestCase):
    def test_commented_out_declarations_are_ignored(self):
        """Stale commented copies must not satisfy a protected contract."""
        poisoned = (
            "// const RECENT_LIMIT = 30;\n"
            "/* const RECENT_LIMIT = 30; */\n"
            "const esc = s.replace(/\"/g, '&quot;').replace(/'/g, '&#39;');\n"
            "const arrow = s => /\"/.test(s);\n"
            "function check(s) { return /'/g; }\n"
            "function noted(s) { return /* note */ /\"/g; }\n"
            "function pathy(s) { const path = 'root//child'; return /\"/g; }\n"
            "function classy(s) { if (/[a//b]/.test(s)) return /\"/g; }\n"
            "const RECENT_LIMIT = 25;\n"
            "const msg = 'const RECENT_LIMIT = 30;';\n"
        )
        self.assertEqual(js_number(poisoned, "RECENT_LIMIT"), 25)

        with self.assertRaises(AssertionError) as cm:
            js_number(
                "// const RECENT_LIMIT = 30;\n"
                "const RECENT_LIMIT = 25;\n"
                "const RECENT_LIMIT = 40;\n",
                "RECENT_LIMIT",
            )
        self.assertIn("exactly one", str(cm.exception))

        with self.assertRaises(AssertionError) as cm:
            js_number("// const RECENT_LIMIT = 30;\n", "RECENT_LIMIT")
        self.assertIn("could not find", str(cm.exception))

    def test_a_number_is_read_with_products_and_separators(self):
        for text, expected in (
            ("const MAX = 15;", 15),
            ("    const MAX = 200;\n", 200),
            ("export const MAX = 12_000\nexport const OTHER = 1\n", 12_000),
            ("const MAX = 8 * 1024 * 1024 // 8 MiB\n", 8 << 20),
            ("const MAX_BYTES = 1\nconst MAX = 2\n", 2),
        ):
            with self.subTest(text=text):
                self.assertEqual(js_number(text, "MAX"), expected)
        for text in ("const MAX = 8 * KIB;", "const MAX = 8 + 1;", "const MAX = 1.5;", "const MAX = 8 *\n 1024;",
                     "const MAX = 25\n + 15;", "const MAX = 8\n\n  // KiB\n  * 1024;",
                     "const MAX = 1, B = 2;", "const MAX = '15';", "const MAX = ;"):
            with self.subTest(text=text), self.assertRaisesRegex(AssertionError, "unsupported syntax"):
                js_number(text, "MAX")
        for shadow in ("const MAX: number = 8", "let MAX = 8", "const MAX = 8", "const min = 1, MAX = 8",
                       "let min, MAX: number = 8", "const { MAX = 8 } = options", "const used = MAX === 8, MAX = 8"):
            with self.subTest(shadow=shadow), self.assertRaisesRegex(AssertionError, "exactly one"):
                js_number(f"export const MAX = 15\nfunction check() {{\n  {shadow}\n}}\n", "MAX")
        for text in ("let MAX = 15;", "const MAX_BYTES = 15;", "const text = 'const MAX = 15';"):
            with self.subTest(text=text), self.assertRaisesRegex(AssertionError, "could not find"):
                js_number(text, "MAX")

    def test_limits_the_browser_copies_match_the_server(self):
        for path, name, module, server_name in _COPIED_LIMITS:
            with self.subTest(path=path, name=name):
                server_path = module.__name__.replace(".", "/") + ".py"
                self.assertEqual(js_number(read(path), name), getattr(module, server_name),
                                 f"{name} in {path} and {server_name} in {server_path} differ")

    def test_extractors_fail_closed_on_unsupported_initializer_syntax(self):
        """Partial literal extraction must not silently drop spreads/etc."""
        with self.assertRaises(AssertionError) as cm:
            js_true_object_keys(
                "const TILE = {\n  ...EXTRA,\n  work: true,\n};\n",
                "TILE",
            )
        self.assertIn("unsupported syntax", str(cm.exception))

        with self.assertRaises(AssertionError) as cm:
            js_true_object_keys(
                "const TILE = {\n  [computed]: true,\n  work: true,\n};\n",
                "TILE",
            )
        self.assertIn("unsupported syntax", str(cm.exception))

        with self.assertRaises(AssertionError) as cm:
            js_true_object_keys(
                "const TILE = {\n  work: false,\n  person: true,\n};\n",
                "TILE",
            )
        self.assertIn("unsupported syntax", str(cm.exception))

        with self.assertRaises(AssertionError) as cm:
            js_string_array(
                "const ARR = [\n  'a',\n  ...MORE,\n  'b',\n];\n",
                "ARR",
            )
        self.assertIn("unsupported syntax", str(cm.exception))

        with self.assertRaises(AssertionError) as cm:
            js_string_array(
                "const ARR = [\n  'a',\n  OTHER,\n];\n",
                "ARR",
            )
        self.assertIn("unsupported syntax", str(cm.exception))

        with self.assertRaises(AssertionError) as cm:
            js_bibtex_field_ids(
                "const PRKS_BIBTEX_EXPORT_FIELD_DEFS = [\n"
                "  ['a', 'A'],\n"
                "  ...EXTRA,\n"
                "  ['b', 'B'],\n"
                "];\n"
            )
        self.assertIn("unsupported syntax", str(cm.exception))

    def test_work_status_registries_match_backend_contract(self):
        canonical = tuple(WORK_STATUSES)
        mirrors = {
            "work metadata sync": js_string_array(
                read("frontend/js/work-metadata-state.js"), "WORK_STATUSES"
            ),
            "Work status owner (navigation, progress links, Progress, Processing)": ts_const_string_array(
                read(_WORK_STATUS), "WORK_STATUSES"
            ),
        }
        for label, actual in mirrors.items():
            with self.subTest(label=label):
                self.assertEqual(actual, canonical)

    def test_bibtex_settings_fields_match_backend_accepted_fields(self):
        frontend_ids = js_bibtex_field_ids(read("frontend/js/app.js"))
        self.assertEqual(frontend_ids, tuple(PRKS_BIBTEX_EXPORT_FIELD_IDS))

    def test_tile_route_policy_has_no_workspace_fallback_allowlist(self):
        """prksRouteSupportsTile is the sole production tile-eligibility policy."""
        navigation = js_true_object_keys(
            read("frontend/js/navigation.js"), "PRKS_TILE_ROUTE_NAMES"
        )
        self.assertTrue(navigation)
        workspace = read("frontend/js/workspace-tabs.js")
        self.assertNotIn("TILE_ROUTE_NAMES", workspace)
        self.assertIn("prksRouteSupportsTile", workspace)
        # Fail closed when the policy helper is absent.
        self.assertIn("return false;", workspace)

    def test_recent_projection_limit_matches_server_default(self):
        frontend_limit = js_number(read("frontend/js/work-open-state.js"), "RECENT_LIMIT")

        param = inspect.signature(work_commands.recent_browse).parameters["limit"]
        self.assertIsInstance(param.default, int)
        self.assertEqual(frontend_limit, param.default)

    def test_people_role_subset_excludes_mentioned_intentionally(self):
        """People nav / Processing share one subset; Mentioned stays Work-role-only."""
        self.assertEqual(
            PEOPLE_ROLE_TYPES,
            tuple(role for role in ROLE_TYPES if role != "Mentioned"),
        )
        self.assertNotIn("Mentioned", PEOPLE_ROLE_TYPES)
        self.assertIn("Mentioned", ROLE_TYPES)
        # Processing's staging validates against the named registry itself, not
        # a hard-coded set equal in content (backend/domain/processing/items.py).
        items = read("backend/domain/processing/items.py")
        self.assertIn("from backend.domain.people.role_rules import PEOPLE_ROLE_TYPE_SET", items)
        self.assertIn("if role_type not in PEOPLE_ROLE_TYPE_SET:", items)
        self.assertTrue(PEOPLE_ROLE_TYPE_SET >= set(PEOPLE_ROLE_TYPES))

        people = ts_const_string_array(read(_PEOPLE_ROLES), "PEOPLE_ROLES")
        self.assertEqual(people, PEOPLE_ROLE_TYPES)

        # The path-based inbox page that kept a copy of this subset is gone
        # (PG-C2 #641); no frontend module may bring a second array back.
        for path in ("frontend/js/app.js", "frontend/js/ui.js"):
            self.assertNotRegex(
                read(path),
                r"const\s+PRKS_PROCESSING_ROLE_TYPES\s*=\s*\[",
                "Processing must not keep a second hard-coded role array",
            )

        # The New File role picker (Vue) imports the domain registry; no
        # second bibliographic list may come back in it, or in ui.js.
        upload_ui = read("frontend/js/ui.js")
        self.assertNotIn("PRKS_UPLOAD_ROLE_LABELS", upload_ui)
        self.assertNotIn("PRKS_LINK_ROLE_LABELS", upload_ui)
        # Link Person to Work (Vue, #1036) offers the full Work-role
        # vocabulary, Mentioned included, in the server's order.
        link_roles = ts_const_string_array(
            read("frontend-app/src/features/create-forms/role-link/save.ts"), "LINK_ROLES"
        )
        self.assertEqual(link_roles, tuple(ROLE_TYPES))
        new_file_people = read(
            "frontend-app/src/features/create-forms/new-file/NewFilePeople.vue"
        )
        self.assertIn(
            "import { PEOPLE_ROLES } from '../../../domain/people-roles'",
            new_file_people,
        )
        self.assertRegex(
            new_file_people,
            r"(?s)function\s+roleLabels\(\)[^{]*\{\s*(?://[^\n]*\n\s*)*return\s+PEOPLE_ROLES\s*\n",
            "The New File role picker must return the domain registry itself",
        )
        self.assertNotRegex(
            new_file_people,
            r"(?:const|let)\s+\w*ROLE\w*\s*=\s*\[\s*['\"]Author",
            "Upload picker must not declare another bibliographic role list",
        )

    def test_people_role_sidebar_and_palette_match_navigation_registry(self):
        people = ts_const_string_array(read(_PEOPLE_ROLES), "PEOPLE_ROLES")
        expected_hrefs = tuple(
            f"#/people/role/{role}" for role in people
        )

        # Sidebar role shortcuts are generated from PEOPLE_ROLES. A second
        # literal href list would be able to drift from the registry.
        catalog = read("frontend-app/src/app-shell/catalog.ts")
        self.assertIn("from '../domain/people-roles'", catalog)
        self.assertIn("return PEOPLE_ROLES.map((role)", catalog)
        self.assertIn("href: '#/people/role/' + role", catalog)
        self.assertNotRegex(
            catalog,
            r"href:\s*'#/people/role/[A-Za-z]+'",
            "sidebar catalog must not hard-code people-role hrefs",
        )

        palette_active = active_js_source(read("frontend/js/command-palette.js"))
        palette_hrefs = re.findall(
            r"hash:\s*'(#/people/role/[A-Za-z]+)'",
            palette_active,
        )
        self.assertEqual(tuple(palette_hrefs), expected_hrefs)

    def test_workspace_narrow_px_matches_css_container_queries(self):
        tiling = read("frontend/js/workspace-tiling.js")
        match = _require_exactly_one_span(
            tiling,
            r"const\s+NARROW_PX\s*=\s*(\d+)\s*;",
            "NARROW_PX",
        )
        narrow_px = int(match.group(1))
        self.assertEqual(narrow_px, 720)
        self.assertIn("PRKS_WORKSPACE_NARROW_PX", tiling)
        self.assertIn("prksWorkspaceWidthIsNarrow", tiling)
        self.assertIn("PRKS_WORKSPACE_NARROW_PX", read("frontend/js/components/works.js"))
        self.assertIn("prksWorkspaceWidthIsNarrow", read("frontend/js/components/works.js"))

        css = read("frontend/css/style.css")
        for container in ("prks-main", "prks-work-main"):
            pattern = (
                r"@container\s+" + re.escape(container) +
                r"\s*\(\s*max-width:\s*" + str(narrow_px) + r"px\s*\)"
            )
            self.assertRegex(
                css,
                pattern,
                f"CSS @container {container} must use the same {narrow_px}px boundary",
            )

    def test_workspace_narrow_threshold_is_inclusive_like_css_max_width(self):
        """CSS max-width:N includes N; JS must treat N as narrow and N+1 as wide.

        Literal parity alone is not enough — see PR #184 review on the 720px
        boundary drift between `@container (max-width: 720px)` and `width < 720`.
        """
        tiling = active_js_source(read("frontend/js/workspace-tiling.js"))
        self.assertRegex(
            tiling,
            r"width\s*>\s*0\s*&&\s*width\s*<=\s*NARROW_PX",
            "prksWorkspaceWidthIsNarrow must use inclusive <= to match CSS max-width",
        )
        # No remaining strict `< NARROW_PX` / `>= NARROW_PX` width predicates in
        # the shared workspace narrow path (emergency fallbacks included).
        for rel in (
            "frontend/js/workspace-tiling.js",
            "frontend/js/workspace-tabs.js",
            "frontend/js/components/works.js",
        ):
            active = active_js_source(read(rel))
            with self.subTest(file=rel):
                self.assertNotRegex(
                    active,
                    r"(?:clientWidth|innerWidth|width)\s*<\s*(?:NARROW_PX|narrowPx)\b",
                    f"{rel} still uses exclusive < for the workspace narrow boundary",
                )
                self.assertNotRegex(
                    active,
                    r"(?:clientWidth|innerWidth|width)\s*>=\s*(?:NARROW_PX|narrowPx)\b",
                    f"{rel} still treats the threshold as wide (>=) instead of narrow",
                )

        script = (
            "const api = require('./frontend/js/workspace-tiling.js');\n"
            "const n = api.PRKS_WORKSPACE_NARROW_PX;\n"
            "const isN = api.prksWorkspaceWidthIsNarrow;\n"
            "const rows = [\n"
            "  ['zero', isN(0), false],\n"
            "  ['neg', isN(-1), false],\n"
            "  ['below', isN(n - 1), true],\n"
            "  ['exact', isN(n), true],\n"
            "  ['above', isN(n + 1), false],\n"
            "];\n"
            "for (const [label, got, want] of rows) {\n"
            "  if (got !== want) {\n"
            "    console.error(label + ': got ' + got + ' want ' + want + ' at N=' + n);\n"
            "    process.exit(1);\n"
            "  }\n"
            "}\n"
            "console.log('threshold-ok N=' + n);\n"
        )
        proc = subprocess.run(
            ["node", "-e", script],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(
            proc.returncode,
            0,
            proc.stdout + proc.stderr,
        )
        self.assertIn("threshold-ok", proc.stdout)

    def test_small_screen_mq_matches_css_media_query(self):
        ui = read("frontend/js/ui.js")
        match = _require_exactly_one_span(
            ui,
            r"const\s+PRKS_SMALL_SCREEN_MQ\s*=\s*'([^']*)'\s*;",
            "PRKS_SMALL_SCREEN_MQ",
        )
        mq = match.group(1)
        px_match = re.fullmatch(r"\(max-width:\s*(\d+)px\)", mq)
        assert px_match is not None, f"unexpected small-screen MQ: {mq!r}"
        px = int(px_match.group(1))
        self.assertEqual(px, 900)
        self.assertIn("prksMatchesSmallScreenViewport", ui)
        self.assertIn("prksMatchesSmallScreenViewport", read("frontend/js/app.js"))
        self.assertNotIn("max-width: 900px", read("frontend/js/app.js"))

        css = read("frontend/css/style.css")
        media = re.findall(
            r"@media\s*\(\s*max-width:\s*" + str(px) + r"px\s*\)",
            css,
        )
        self.assertGreaterEqual(
            len(media),
            1,
            f"CSS must declare @media (max-width: {px}px) for the small-screen shell",
        )


if __name__ == "__main__":
    unittest.main()
