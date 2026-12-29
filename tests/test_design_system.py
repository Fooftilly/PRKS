"""Bans and computed contrast for the design system: rules that hold for every stylesheet or template."""
from __future__ import annotations

import glob
import os
import re
import unittest
from pathlib import Path

_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_CSS = os.path.join(_PROJECT_DIR, "frontend", "css", "style.css")
_INDEX = os.path.join(_PROJECT_DIR, "frontend", "index.html")
_MANIFEST = os.path.join(_PROJECT_DIR, "frontend", "manifest.webmanifest")
_GALLERY = os.path.join(_PROJECT_DIR, "tests", "browser", "design_system.html")
_FRONTEND_JS = os.path.join(_PROJECT_DIR, "frontend", "js")
_FRONTEND_APP_SRC = os.path.join(_PROJECT_DIR, "frontend-app", "src")
_PDF_VIEWER_SRC = os.path.join(_PROJECT_DIR, "tools", "pdf-viewer", "src")

_SELECTED = re.compile(
    r'aria-pressed="true"|aria-current|aria-selected="true"|aria-expanded="true"|body--rename|:checked|is-active|is-selected|is-focused|\.active\b|-hit\b|\.matched\b'
)
_LOUD = re.compile(r"var\(--accent(?:-soft|-text)?\)|inset 3px")
_STATUS_FILL_AS_TEXT = re.compile(r"(?:^|[;\s])color:\s*var\(--(?:danger|success|warning|info)\)")
_SCRIPT_FILL_AS_TEXT = re.compile(r"\.style\.color\s*=\s*['\"`](?:var\(--(?:accent|danger|success|warning|info)\)|#)")
# A component reads these with a default; a parent may set them (DESIGN.md, layout primitives).
# Reka UI sets its own on the element that it places.
_OPTIONAL_TOKENS = {"--stack-gap", "--cluster-gap", "--row-gap", "--reka-popover-content-available-height"}


def _group(pattern: str, text: str, what: str) -> str:
    """First group of `pattern` in `text`; a missing match fails with `what`."""
    match = re.search(pattern, text)
    assert match is not None, what + " not found"
    return match.group(1)


def _contrast(foreground: str, background: str) -> float:
    """WCAG 2.1 contrast ratio of two #rrggbb colors."""

    def luminance(hex_color):
        channels = [int(hex_color[i : i + 2], 16) / 255 for i in (1, 3, 5)]
        linear = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]

    high, low = sorted((luminance(foreground), luminance(background)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _source_files(base: str, *extensions: str) -> list[str]:
    return [
        os.path.join(root, name)
        for root, _dirs, files in os.walk(base)
        for name in files
        if name.endswith(extensions) and ".test." not in name
    ]


def _stylesheets() -> dict[str, str]:
    """Every PRKS stylesheet and component style, without comments."""
    sheets = {path: _read(path) for path in (_CSS, os.path.join(_PDF_VIEWER_SRC, "styles.css"))}
    for path in _source_files(_FRONTEND_APP_SRC, ".vue"):
        sheets[path] = "\n".join(re.findall(r"<style[^>]*>(.*?)</style>", _read(path), re.S))
    return {
        os.path.relpath(path, _PROJECT_DIR): re.sub(r"/\*.*?\*/", "", css, flags=re.S)
        for path, css in sheets.items()
    }


def _rules():
    """Each innermost rule of every stylesheet: file, selector, body."""
    for path, css in _stylesheets().items():
        for selector, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css):
            yield path, " ".join(selector.split()), body


def _undefined_tokens(css: str, defined: set[str]) -> set[str]:
    return set(re.findall(r"var\(\s*(--[\w-]+)", css)) - defined


def _script_tokens(source: str) -> set[str]:
    """The tokens a script or template sets. One that it only reads is not defined by it."""
    called = re.findall(r"(?:setProperty|prksCssVarClass)\(\s*['\"`](--[\w-]+)", source)
    return {*called, *re.findall(r"(?<![\w-])(--[\w-]+)['\"]?:", source)}


def _scripts() -> list[str]:
    return [*_source_files(_FRONTEND_JS, ".js"), *_source_files(_FRONTEND_APP_SRC, ".ts", ".vue"),
            *_source_files(_PDF_VIEWER_SRC, ".ts", ".tsx")]


def _iter_first_party_templates():
    yield _INDEX
    for root, _dirs, files in os.walk(_FRONTEND_JS):
        for name in files:
            if name.endswith(".js"):
                yield os.path.join(root, name)


class DesignSystemContractTests(unittest.TestCase):
    def test_theme_chrome_matches_accent(self):
        accent = _group(r"--accent:\s*(#[0-9a-f]{6});", _read(_CSS), "--accent token")
        self.assertIn('name="theme-color" content="%s"' % accent, _read(_INDEX))
        self.assertIn('"theme_color": "%s"' % accent, _read(_MANIFEST))

    def test_every_token_in_use_is_defined(self):
        """An undefined token drops its declaration, or hides behind its fallback in every theme."""
        sheets = _stylesheets()
        defined = set(_OPTIONAL_TOKENS)
        for css in sheets.values():
            defined |= set(re.findall(r"(--[\w-]+)\s*:", css))
        for path in [_INDEX, *_scripts()]:
            defined |= _script_tokens(_read(path))
        undefined = {path: sorted(names) for path, css in sheets.items() if (names := _undefined_tokens(css, defined))}
        self.assertEqual(undefined, {})
        self.assertEqual(_undefined_tokens("a { color: var(--x); top: var(--y, 2px) }", {"--y"}), {"--x"})
        source = """token('--read', 'red'); style.getPropertyValue("--got"); style.setProperty('--set', width);
            prksCssVarClass('--class', color); <i :style="{ '--bound': size }">; <i style="--inline: 1px">"""
        self.assertEqual(_script_tokens(source), {"--set", "--class", "--bound", "--inline"})

    def test_corners_are_square(self):
        """`--radius-round` is the one exception, for a shape that is a circle (DESIGN.md)."""
        radii = {(name, value.strip()) for css in _stylesheets().values()
                 for name, value in re.findall(r"(--radius-(?!round\b)[\w-]+)\s*:([^;}]*)", css)}
        self.assertEqual(radii, {("--radius-sm", "0"), ("--radius-md", "0"), ("--radius-lg", "0")})

    def test_touch_sizes_apply_whenever_a_touch_pointer_is_available(self):
        primary_only = [
            path for path, css in _stylesheets().items() if re.search(r"@media[^{]*(?<!any-)\(pointer: coarse\)", css)
        ]
        self.assertEqual(primary_only, [], "a mouse-first touchscreen needs (any-pointer: coarse)")

    def test_shortcut_letters_come_from_the_shared_function(self):
        direct = re.compile(
            r"""\.key(?:\.to(?:Lower|Upper)Case\(\))?\s*[!=]==?\s*['"][a-z]['"]|@key(?:down|up)[a-z.]*\.[a-z]="""
            r"""|\bcode\s*[!=]==?\s*['"]Key[A-Z]""", re.IGNORECASE)
        found = [
            str(path.relative_to(_PROJECT_DIR))
            for folder in (_FRONTEND_JS, _FRONTEND_APP_SRC, _PDF_VIEWER_SRC)
            for path in Path(folder).rglob("*")
            if path.suffix in {".js", ".ts", ".tsx", ".vue"} and not path.name.endswith(".test.ts")
            and direct.search(path.read_text(encoding="utf-8"))
        ]
        self.assertEqual(found, [], "use prksShortcutLetter(event)")

    def test_inline_style_policy(self):
        violations = []
        for path in _iter_first_party_templates():
            src = _read(path)
            rel = os.path.relpath(path, _PROJECT_DIR)
            for match in re.finditer(r"""style=["']([^"']*)["']""", src):
                raw = match.group(0)
                value = match.group(1).strip()
                if not value:
                    violations.append("%s: empty style" % rel)
                    continue
                decls = [part.strip() for part in value.split(";") if part.strip()]
                if decls and all(part.startswith("--") for part in decls):
                    continue
                violations.append("%s: %s" % (rel, raw[:160]))
        self.assertEqual(violations, [], "\n".join(violations[:40]))

    def test_selected_and_current_rules_never_use_accent(self):
        """A pressed, checked, current or matched item uses the shared quiet look (DESIGN.md, Selected / current state)."""
        allowed = {
            ".prks-role-credit-picker__check:has(.prks-role-credit-picker__enable-input:checked)::before",
            # Feedback while a file is dragged over it, not a selection.
            ".drop-zone.active",
        }
        loud = {selector for _path, selector, body in _rules() if _SELECTED.search(selector) and _LOUD.search(body)}
        self.assertEqual(loud, allowed)

    def test_status_text_uses_the_text_tokens(self):
        """`--danger` and its siblings are fills: as light theme text most miss AA contrast. Text uses `--text-danger`."""
        fills = ["%s: %s" % (path, selector) for path, selector, body in _rules() if _STATUS_FILL_AS_TEXT.search(body)]
        self.assertEqual(fills, [])
        self.assertEqual([path for path in _scripts() if _SCRIPT_FILL_AS_TEXT.search(_read(path))], [])
        self.assertTrue(_SCRIPT_FILL_AS_TEXT.search("btn.style.color = '#ef4444'"))
        self.assertIsNone(_SCRIPT_FILL_AS_TEXT.search("btn.style.color = 'var(--text-success)'"))
        self.assertTrue(_STATUS_FILL_AS_TEXT.search("margin: 0; color: var(--danger);"))
        self.assertIsNone(_STATUS_FILL_AS_TEXT.search("border-color: var(--danger); background-color: var(--info)"))

    def test_accent_colors_only_icons_and_never_text(self):
        icon_rules = {
            ".group-detail__children .prks-icon",
            ".person-edit-groups .combobox-results .result-item:not(.no-results)::after",
            ".tag-add-shell__icon",
            ".research-graph__legend-icon",
            ".work-upload-meta__summary-chevron",
        }
        for path, selector, body in _rules():
            if re.search(r"(?:^|;)\s*color:\s*var\(--accent\)\s*(?:;|$)", body):
                with self.subTest(path=path, selector=selector):
                    self.assertIn(selector, icon_rules, "accent text must use --accent-text")

    def test_links_and_muted_text_meet_aa_on_reading_surfaces(self):
        css = _read(_CSS)
        blocks = re.findall(r"(?:^|\n)\s*:root[^{]*\{([^}]*)\}", css)
        themes = [body for body in blocks if "--text-inverse:" in body]
        self.assertGreaterEqual(len(themes), 3)
        for body in themes:
            tokens = dict(re.findall(r"(--[a-z-]+):\s*(#[0-9a-f]{6});", body))
            for ink in ("--accent-text", "--text-primary", "--text-secondary", "--text-tertiary", "--text-danger", "--text-success"):
                for surface in ("--surface", "--surface-muted", "--surface-inset", "--panel-bg"):
                    with self.subTest(ink=ink, surface=surface, background=tokens[surface]):
                        self.assertGreaterEqual(_contrast(tokens[ink], tokens[surface]), 4.5)

    def test_light_theme_navigation_meets_contrast(self):
        css = _read(_CSS)
        light = dict(re.findall(r"(--[a-z-]+):\s*(#[0-9a-f]{6});", _group(r":root[^{]*\{([^}]*)\}", css, "light tokens")))
        statuses = _group(r"#sidebar \{\s*(--status[^}]*)\}", css, "sidebar status colours")
        for state in ("--nav-bg", "--nav-hover", "--nav-selected"):
            for ink, least in (("--nav-text", 4.5), ("--nav-text-secondary", 4.5), ("--nav-focus-ring", 3)):
                with self.subTest(ink=ink, on=state):
                    self.assertGreaterEqual(_contrast(light[ink], light[state]), least)
            for name, colour in re.findall(r"(--status-[a-z-]+):\s*(#[0-9a-f]{6});", statuses):
                with self.subTest(icon=name, on=state):
                    self.assertGreaterEqual(_contrast(colour, light[state]), 3)
        self.assertGreaterEqual(_contrast(light["--nav-text-tertiary"], light["--nav-bg"]), 4.5)

    def test_primary_button_text_meets_aa_contrast_in_both_themes(self):
        css = _read(_CSS)
        primary = _group(r"\n\.prks-btn--primary \{([^}]*)\}", css, ".prks-btn--primary rule")
        hover = _group(r"\n\.prks-btn--primary:hover \{([^}]*)\}", css, ".prks-btn--primary:hover rule")
        self.assertIn("background: var(--accent-strong);", primary)
        self.assertIn("color: var(--text-inverse);", primary)
        self.assertIn("background: var(--accent-strong-hover);", hover)
        self.assertIn("color: var(--text-inverse);", hover)
        blocks = re.findall(r"(?:^|\n)\s*(:root[^{]*)\{([^}]*)\}", css)
        theme_blocks = [body for selector, body in blocks if "--text-inverse" in body or "--accent-strong" in body]
        self.assertGreaterEqual(len(theme_blocks), 3, "light, system dark and explicit dark token blocks")
        light = dict(re.findall(r"(--[a-z-]+):\s*(#[0-9a-f]{6});", theme_blocks[0]))
        for body in theme_blocks:
            tokens = dict(light, **dict(re.findall(r"(--[a-z-]+):\s*(#[0-9a-f]{6});", body)))
            for fill in ("--accent-strong", "--accent-strong-hover"):
                self.assertGreaterEqual(
                    _contrast(tokens["--text-inverse"], tokens[fill]), 4.5, fill
                )

    def test_easymde_link_url_and_quote_text_meets_aa_contrast(self):
        css = _read(_CSS)
        rule = _group(
            r"\.document-view--work \.work-notes-editor-wrap \.cm-s-easymde \.cm-link,\s*"
            r"\.document-view--work \.work-notes-editor-wrap \.cm-s-easymde \.cm-url,\s*"
            r"\.document-view--work \.work-notes-editor-wrap \.cm-s-easymde \.cm-quote\s*\{([^}]*)\}",
            css,
            "Light theme EasyMDE link/URL/quote color rule",
        )
        self.assertIn("color: var(--text-secondary);", rule)
        light_secondary = _group(r"--text-secondary:\s*(#[0-9a-f]{6})", css, "Light --text-secondary token")
        vendor = _read(os.path.join(_PROJECT_DIR, "frontend", "vendor", "easymde", "easymde.min.css"))
        editor_bg = _group(
            r"\.CodeMirror\{position:relative;overflow:hidden;background:(#[0-9a-f]{3,6})\}",
            vendor,
            "EasyMDE editor background",
        )
        if len(editor_bg) == 4:
            editor_bg = "#" + "".join(c * 2 for c in editor_bg[1:])
        self.assertGreaterEqual(_contrast(light_secondary, editor_bg), 4.5)
        for token in ("cm-link", "cm-url", "cm-quote"):
            vendor_color = _group(
                r"\.cm-s-easymde \." + token + r"\{color:(#[0-9a-f]{6})", vendor, "EasyMDE " + token + " color"
            )
            self.assertLess(_contrast(vendor_color, editor_bg), 4.5, token + " no longer needs the override")

    def test_border_longhand_is_never_written_before_a_border_shorthand(self):
        """A PRKS stylesheet convention, not a law of CSS.

        `border: …` always resets `border-color`/`border-width`/`border-style`,
        so writing a longhand first and the shorthand after makes the longhand
        dead code. `.doc-type-badge` set `border-color: var(--doc-type-border)`
        and then `border: 2px solid transparent`, and the per-type colour
        silently stopped reaching the badge.

        A deliberate reset — `border-color: red; border: 0` — has the same shape
        and is not a bug, which is why this is a house rule rather than a
        universal invariant: in one stylesheet there is no reason to set a
        longhand you intend to discard three lines later, so write the shorthand
        first (`border: 0`) and any longhand after it. Relax this rule here if
        that ever stops being true.

        Restricted to the border family on purpose. `background-color` before
        `background` looks like the same mistake but is a real idiom: a browser
        that cannot parse the shorthand's value drops that declaration under
        normal CSS error handling and the longhand stands. `border` has no such
        fallback — with `var()` an unresolvable value is invalid at
        computed-value time, which unsets the property rather than dropping the
        declaration."""
        self.assertEqual(self._border_ordering_offenders(_read(_CSS)), [])

    def test_border_ordering_check_sees_a_reset_after_an_earlier_shorthand(self):
        """The check compares every declaration, not just the first of each.

        `border: 0; border-color: red; border: 2px solid transparent` resets the
        longhand exactly like the badge did, but a first-match-only comparison
        sees `border:` before `border-color:` and reports nothing."""
        offenders = self._border_ordering_offenders(
            ".x {\n  border: 0;\n  border-color: red;\n  border: 2px solid transparent;\n}"
        )
        self.assertEqual(len(offenders), 1, offenders)
        self.assertIn("border-color", offenders[0])
        # And the genuinely correct order stays accepted.
        self.assertEqual(
            self._border_ordering_offenders(".y {\n  border: 0;\n  border-color: red;\n}"),
            [],
        )

    @staticmethod
    def _border_ordering_offenders(css: str) -> list[str]:
        offenders = []
        for match in re.finditer(r"\{([^{}]*)\}", css):
            block = match.group(1)
            shorthand_at = [
                m.start() for m in re.finditer(r"(?<![-\w])border\s*:", block)
            ]
            if not shorthand_at:
                continue
            last_shorthand = shorthand_at[-1]
            for longhand in ("border-color", "border-width", "border-style"):
                # Any longhand before the LAST shorthand is reset by it; taking
                # the first occurrence of each would miss a later reset.
                first_longhand = next(
                    (m.start() for m in re.finditer(r"(?<![-\w])%s\s*:" % longhand, block)),
                    None,
                )
                if first_longhand is not None and last_shorthand > first_longhand:
                    line = css[: match.start()].count("\n") + 1
                    offenders.append(
                        "line %d: %s written before %s, which resets it"
                        % (line, longhand, "border")
                    )
        return offenders

    def test_every_visible_input_has_an_accessible_name(self):
        """Accessibility is part of the design system, and the gallery is the
        production-class reference: an unlabelled text field is a defect in
        both. `type=hidden` carries no accessible name by definition."""
        for path in (_INDEX, _GALLERY):
            html = _read(path)
            # A wrapping <label> names its control on its own; what is left has
            # to say so itself.
            unwrapped = re.sub(r"<label\b.*?</label>", "", html, flags=re.S)
            for tag in re.findall(r"<input\b[^>]*>", unwrapped):
                if re.search(r'type\s*=\s*"hidden"', tag):
                    continue
                if "aria-label=" in tag or "aria-labelledby=" in tag:
                    continue
                identifier = re.search(r'id\s*=\s*"([^"]+)"', tag)
                self.assertTrue(
                    identifier and ('for="%s"' % identifier.group(1)) in html,
                    "%s has no accessible name: %s" % (os.path.basename(path), tag),
                )


if __name__ == "__main__":
    unittest.main()
