"""Every HTML sink in the shipped frontend is reviewed and listed (ASVS 1.1.2, 1.2.1, 3.2.2).

A sink parses a string as HTML: ``innerHTML``, ``outerHTML``,
``insertAdjacentHTML``, ``document.write``, ``createContextualFragment``,
``DOMParser.parseFromString``, ``srcdoc``, an ``innerHTML`` property in a
render function or a Vue binding, Vue ``v-html``, and an EasyMDE editor,
whose preview is written as HTML. Clearing an element
(``innerHTML = ''``) parses nothing and is not listed.

A sink that is not listed fails, and so does a listed sink that is gone, so
the list is the inventory. ``docs/secure-coding.md`` §4.3: a new sink MUST
take icon markup from code (ICON) or sanitizer output (SANITIZED). ESCAPED
sinks are legacy string builders that escape every value they interpolate;
that set MUST NOT grow.
"""

from __future__ import annotations

import re
import unittest
from collections import Counter
from pathlib import Path

from scripts.build_frontend import FRONTEND_APP_JS

ROOT = Path(__file__).resolve().parents[1]

# Icon, badge or control markup that a shared helper builds. Its arguments are code values; text in it is escaped.
ICON = "icon"
# Output of the canonical Markdown sanitizer (DOMPurify, `markdown-sanitize.js`).
SANITIZED = "sanitized"
# A legacy builder in which every interpolated value goes through an escape helper, or is an option pinned in HTML_OPTION_USES.
ESCAPED = "escaped"
# Puts back markup that the same element held before.
RESTORE = "restore"
# Markup written in code, with no value in it. An option that carries markup is pinned in HTML_OPTION_USES.
CONSTANT = "constant"
# Parsed into an inert document and read as text.
INERT = "inert"

ESCAPED_COUNT = 60

# Options rendered as HTML: `messageHtml` of the confirm and alert dialogs,
# `extraHtml` of the research picker. Each line that names one is listed, in
# any form (key, shorthand, assignment, read): the bridge that forwards it,
# the renderer, and each caller, which MUST pass markup from code.
HTML_OPTION = re.compile(r"\b(?:messageHtml|extraHtml)\b")
HTML_OPTION_USES: dict[str, tuple[str, ...]] = {
    "frontend/js/ui.js": ("messageHtml: options.messageHtml != null ? String(options.messageHtml) : '',",),
    "frontend/js/components/works.js": (
        "const extra = opts.extraHtml",
        "? '<div class=\"prks-research-picker__actions-start\">' + opts.extraHtml + '</div>'",
        "messageHtml: prksNotesHelpHtml(),",
    ),
    "frontend-app/src/modal/ModalHost.vue": (
        "messageHtml: string",
        "const messageHtml = computed(() => {",
        "return session.value?.messageHtml ?? ''",
        "'prks-modal-confirm__desc--rich': messageHtml.value !== '',",
        "messageHtml: text(options.messageHtml, ''),",
        "messageHtml: '',",
        '<span v-else-if="messageHtml" v-html="messageHtml"></span>',
    ),
    "frontend-app/src/modal/types.ts": ("messageHtml?: string",),
}

JS_SINK = re.compile(
    r"\.(?:inner|outer)HTML\s*\+?=(?!=)|insertAdjacentHTML\s*\(|\bdocument\.write(?:ln)?\s*\("
    r"|createContextualFragment\s*\(|parseFromString\s*\(|\.srcdoc\s*=(?!=)|\b(?:inner|outer)HTML\s*:"
    r"|\b(?:setHTMLUnsafe|parseHTMLUnsafe)\s*\(|setAttribute\(\s*['\"]srcdoc['\"]"
    # A render-function or `Object.assign` property: keyed, quoted, or shorthand.
    r"|\bsrcdoc\s*:|['\"](?:inner|outer)HTML|srcdoc['\"]\s*(?::|\]\s*\+?=(?!=))"
    r"|(?:^|[{,])\s*(?:(?:inner|outer)HTML|srcdoc)\s*(?=[,}]|$)"
    # EasyMDE writes its preview to `innerHTML`, unsanitized without `previewRender`.
    r"|\bnew\s+(?:[\w$]+\s*\.\s*)*EasyMDE\s*\(|\bpreviewRender\b"
)
JS_CLEAR = re.compile(r"\b(?:inner|outer)HTML\s*[=:]\s*(?:''|\"\")(?=\s*(?:[;,})]|$))")
_VUE_VALUE = r"""\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)"""
_SCRIPT = re.compile(r"(<script\b[^>]*>)(.*?)(?=</script>)", re.S)
CONTINUATION = ("+", "?", ":", "||", "&&", "??", ".")
VUE_SINK = re.compile(
    r"\bv-html" + _VUE_VALUE
    + r"|(?:\bv-bind:|:|\.)(?:srcdoc|innerHTML|inner-html|outerHTML|outer-html)(?:\.\w+)*" + _VUE_VALUE
    + r"|\bsrcdoc" + _VUE_VALUE
    # Same-name shorthand: `:srcdoc` binds `srcdoc` from the component.
    + r"|(?<![\w:.-])(?:v-bind)?:(?:srcdoc|innerHTML|inner-html|outerHTML|outer-html)(?![\w.-])(?!\s*=)"
)

ALLOWED: dict[str, tuple[tuple[str, str], ...]] = {
    "frontend/js/app.js": (
        ("container.insertAdjacentHTML('afterbegin', html);", ESCAPED),
        ('container.innerHTML =', ESCAPED),
        ('contentDiv.innerHTML = `', ESCAPED),
        ('contentDiv.innerHTML =', ESCAPED),
        ('contentDiv.innerHTML =', ESCAPED),
        ('contentDiv.innerHTML =', ESCAPED),
        ('else contentDiv.innerHTML = \'<p class="prks-inline-message">\' + prksEscapeHtmlLite(prksI18n.t(\'routes.unknown.loadFailed\')) + \'</p>\';', ESCAPED),
    ),
    "frontend/js/components/folders.js": (
        ("row.innerHTML = prksIcon(item.id === hidden.value ? 'check' : 'folder');", ICON),
        ('card.outerHTML = renderFolderAttachControlsHtml(work, ctx);', ESCAPED),
        ("row.innerHTML = prksIcon('plus');", ICON),
    ),
    "frontend/js/components/people-groups.js": (
        ('results.innerHTML = \'<div class="result-item no-results">\' + escapeHtmlGroup(message) + \'</div>\';', ESCAPED),
        ('container.innerHTML = \'<span class="meta-row meta-row--compact-empty">\' + escapeHtmlGroup(prksI18n.t(\'personGroups.chips.empty\')) + \'</span>\';', ESCAPED),
        ('container.innerHTML = list', ESCAPED),
    ),
    "frontend/js/components/playlists.js": (
        ('navHost.innerHTML = `', ESCAPED),
        ('results.innerHTML = `<div class="result-item no-results">${prksPlEsc(prksI18n.t(\'playlists.attach.noResults\'))}</div>`;', ESCAPED),
    ),
    "frontend/js/components/research-graph.js": (
        ('el.innerHTML = html;', ESCAPED),
        ('box.innerHTML = findQuery ? \'<p class="meta-row">\' + esc(T(\'graph.noMatches\')) + \'</p>\' : \'\';', ESCAPED),
        ('box.innerHTML = findHits', ESCAPED),
        ('body.innerHTML = graphFailureMarkup(htmlOpts);', ESCAPED),
        ("body.innerHTML = graphStageMarkup() + (htmlOpts && htmlOpts.derivedOff ? graphDerivedMarkup() : '');", ESCAPED),
    ),
    "frontend/js/components/works.js": (
        ('overlay.innerHTML =', ESCAPED),
        ('list.innerHTML = html;', ESCAPED),
        ("first.insertAdjacentHTML('beforeend', prksIcon('corner-down-left', { size: 'sm' }));", ICON),
        ('btn.innerHTML = btn.dataset.copyBibtexOriginal;', RESTORE),
        ('if (preview) preview.innerHTML = notes.editor.options.previewRender(notes.editor.value());', SANITIZED),
        ('const easyMDE = new EasyMDE({', SANITIZED),
        ('previewRender: (plainText) => {', SANITIZED),
        ('btn.innerHTML =', ESCAPED),
        ('btn.innerHTML =', ESCAPED),
    ),
    "frontend/js/doc-types.js": (
        ('b.innerHTML =', ESCAPED),
    ),
    "frontend/js/folder-hierarchy-nav.js": (
        ('crumbsHost.innerHTML = parts.join(crumbSep());', ESCAPED),
        ("nearbyHost.innerHTML = chips.join('');", ESCAPED),
    ),
    "frontend/js/folder-tag-editor.js": (
        ('if (list.innerHTML !== chips) list.innerHTML = chips;', ESCAPED),
    ),
    "frontend/js/navigation.js": (
        ('detail.insertAdjacentHTML(\'afterbegin\', \'<div class="prks-nav-back-row prks-nav-back-row--work">\' + html + \'</div>\');', ESCAPED),
        ("header.insertAdjacentHTML('afterbegin', html);", ESCAPED),
        ('el.insertAdjacentHTML(\'afterbegin\', \'<div class="prks-nav-back-row">\' + html + \'</div>\');', ESCAPED),
        ('contentDiv.innerHTML =', ESCAPED),
    ),
    "frontend/js/sync-diagnostics.js": (
        ("el.insertAdjacentHTML('afterbegin', root.prksIcon(icon, { size: 'sm' }));", ICON),
    ),
    "frontend/js/ui.js": (
        ('btn.innerHTML =', ICON),
        ("btn.innerHTML = btn.dataset.prksFlashRestore || '';", RESTORE),
        ('button.innerHTML = snap.html;', RESTORE),
        ('el.innerHTML = \'<div class="prks-hint-popover__inner"></div>\';', CONSTANT),
        ('if (inner) inner.innerHTML = html;', CONSTANT),
        ('aliasesWrap.innerHTML = `<span class="prks-role-credit-picker__aliases-label">${escapeHtml(prksI18n.t(\'createForms.roleLink.aliasesLabel\'))}</span><div class="prks-role-credit-picker__alias-chips">${aliases', ESCAPED),
        ('panel.innerHTML = prksWorkRightPanelStackHtml(work, mode, ctx);', ESCAPED),
        ('panel.innerHTML = prksWorkRightPanelStackHtml(_cw, mode, focusedCtx);', ESCAPED),
        ('panel.innerHTML = renderPlaylistSummarySidebarHtml(_cpl, editing);', ESCAPED),
        ('panel.innerHTML = prksFolderRightPanelStackHtml(_cf);', ESCAPED),
        ('panel.innerHTML = `<p class="panel-empty-message">${escapeHtml(prksI18n.t(\'panel.folderAbove\'))}</p>`;', ESCAPED),
        ('panel.innerHTML = \'<div class="right-panel-stack">\' + topHtml + \'</div>\';', ESCAPED),
        ('panel.innerHTML = `<p class="panel-empty-message">${escapeHtml(prksI18n.t(\'panel.useDetails\'))}</p>`;', ESCAPED),
        ('panel.innerHTML = \'<div class="right-panel-stack">\' + topHtml + \'</div>\';', ESCAPED),
        ('panel.innerHTML = `<p class="panel-empty-message">${escapeHtml(prksI18n.t(\'panel.useDetails\'))}</p>`;', ESCAPED),
        ('panel.innerHTML = renderPlaylistSummarySidebarHtml(pl, editing);', ESCAPED),
        ('panel.innerHTML = renderRouteContextSidebar(mode);', ESCAPED),
        ('panel.innerHTML = prksWorkRightPanelStackHtml(_cw, ownerCtx.ui.workDetailsMode, ownerCtx);', ESCAPED),
        ('panel.innerHTML = prksFolderRightPanelStackHtml(folder);', ESCAPED),
        ("div.insertAdjacentHTML('afterbegin', prksIcon(icon));", ICON),
        ("if (enter) div.insertAdjacentHTML('beforeend', prksIcon('corner-down-left', { size: 'sm', className: 'prks-tag-enter' }));", ICON),
        ("row.insertAdjacentHTML('beforeend', prksIcon('check'));", ICON),
        ('button.innerHTML = `${prksIcon(\'plus\')}<span class="prks-btn__label">${escapeHtml(action)}</span>`;', ESCAPED),
    ),
    "frontend/js/work-metadata-editor.js": (
        ('if (host.innerHTML !== rows) host.innerHTML = rows;', ESCAPED),
    ),
    "frontend/js/work-role-editor.js": (
        ('if (host.innerHTML !== html) host.innerHTML = html;', ESCAPED),
    ),
    "frontend/js/work-selection.js": (
        ('bar.innerHTML =', ESCAPED),
        ('sheet.innerHTML =', ESCAPED),
        ("btn.innerHTML = (root.prksIcon?.('square-check', { size: 'nav' }) || '') +", ESCAPED),
        ("parts.body.innerHTML = (rows.length > 5 ? choiceSearchField(T('bulk.findFiles')) : '') +", ESCAPED),
        ('parts.body.innerHTML = renderCiteBody();', ESCAPED),
        ('parts.body.innerHTML = renderStatusBody();', ESCAPED),
        ('parts.body.innerHTML = \'<p class="meta-row">\' + esc(T(folders ? \'bulk.load.folders\' : \'bulk.load.tags\')) + \'</p>\';', ESCAPED),
        ('parts.body.innerHTML =', ESCAPED),
        ('parts.body.innerHTML = note +', ESCAPED),
    ),
    "frontend/js/work-tag-editor.js": (
        ('if (list.innerHTML !== chips) list.innerHTML = chips;', ESCAPED),
    ),
    "frontend/js/workspace-overview.js": (
        ('el.innerHTML =', ESCAPED),
        ('body.innerHTML = buildBodyHtml(snap);', ESCAPED),
    ),
    "frontend/js/workspace-tab-menu.js": (
        ('ic.innerHTML = iconHtml(spec.icon);', ICON),
        ("ic.innerHTML = iconHtml(row.tab.icon || 'file-text');", ICON),
        ("split.innerHTML = iconHtml('columns-2');", ICON),
        ("close.innerHTML = iconHtml('x');", ICON),
    ),
    "frontend-app/src/app-shell/SidebarNav.vue": (
        ('v-html="processingBadge"', ICON),
    ),
    "frontend-app/src/app-shell/TopRibbon.vue": (
        ('v-html="syncBadge"', ICON),
    ),
    "frontend-app/src/components/PrksResearchRow.vue": (
        ('v-html="iconHtml"', ICON),
    ),
    "frontend-app/src/components/PrksWorkCard.vue": (
        ('v-html="statusIconHtml"', ICON),
        ('v-html="typeBadgeHtml"', ICON),
    ),
    "frontend-app/src/features/arguments/ArgumentDetailRoute.vue": (
        ('v-html="mainTextHtml"', SANITIZED),
    ),
    "frontend-app/src/features/citations/engine.ts": (
        ("const doc = new DOMParser().parseFromString(html, 'text/html')", INERT),
    ),
    "frontend-app/src/features/concepts/ConceptDetailRoute.vue": (
        ('v-html="definitionHtml"', SANITIZED),
    ),
    "frontend-app/src/features/create-forms/RoleLinkForm.vue": (
        ('v-html="roleIcon(label)"', ICON),
    ),
    "frontend-app/src/features/create-forms/new-file/NewFilePeople.vue": (
        ('v-html="userIcon()"', ICON),
    ),
    "frontend-app/src/features/folder-detail/FolderDetailRoute.vue": (
        ("host.innerHTML = window.prksWorkBrowseModeToggleHtml?.('prks-work-browse-mode-folder-files') ?? ''", ICON),
        ('v-html="headerIcon"', ICON),
        ('v-html="searchIcon"', ICON),
        ('v-html="trashIcon"', ICON),
    ),
    "frontend-app/src/features/person-groups/PersonGroupDetailRoute.vue": (
        ('v-html="parentHint"', ICON),
    ),
    "frontend-app/src/features/positions/PositionDetailRoute.vue": (
        ('v-html="descriptionHtml"', SANITIZED),
    ),
    "frontend-app/src/features/print/page-print.ts": (
        ('options: { previewRender(markdown: string): string }', SANITIZED),
        ("return notes?.editor && markdown ? notes.editor.options.previewRender(markdown) : ''", SANITIZED),
        ('if (html) notes.innerHTML = html', SANITIZED),
    ),
    "frontend-app/src/features/projects/ProjectDetailRoute.vue": (
        ('v-html="headerIcon"', ICON),
    ),
    "frontend-app/src/features/research-graph/ResearchGraphRoute.vue": (
        ('v-html="headerIcon"', ICON),
        ('v-html="legendIcon(\'network\')"', ICON),
        ('v-html="legendIcon(\'flag\')"', ICON),
        ('v-html="legendIcon(\'messages-square\')"', ICON),
        ('v-html="legendIcon(\'messages-square\')"', ICON),
        ('v-html="legendIcon(\'file-text\')"', ICON),
        ('v-html="legendIcon(\'user\')"', ICON),
        ('v-html="legendIcon(\'telescope\')"', ICON),
    ),
    "frontend-app/src/features/saved-views/SavedViewsIndexRoute.vue": (
        ('v-html="headerIcon"', ICON),
        ('v-html="openIcon"', ICON),
    ),
    "frontend-app/src/features/types/TypeDetailRoute.vue": (
        ('v-html="badgeHtml"', ICON),
    ),
    "frontend-app/src/features/types/TypesIndexRoute.vue": (
        ("el.innerHTML = row ? badgeMarkup(row) : ''", ICON),
        ('v-html="chevron"', ICON),
    ),
    "frontend-app/src/features/work/WorkMainSurface.vue": (
        ('v-html="docTypeHtml"', ICON),
    ),
    "frontend-app/src/features/work/WorkMetadataEditor.vue": (
        ('v-html="statusIcon(label)"', ICON),
    ),
    "frontend-app/src/modal/ModalHost.vue": (
        ('v-html="messageHtml"', CONSTANT),
    ),
    "frontend-app/src/palette/CommandPalette.vue": (
        ('v-html="iconHtml(\'search\')"', ICON),
        ('v-html="iconHtml(row.icon)"', ICON),
    ),
    "frontend-app/src/research-index/useResearchIndexList.ts": (
        ('host.innerHTML =', ICON),
    ),
    "frontend-app/src/workspace-dnd/adapter.ts": (
        ("icon.innerHTML = win.prksIcon(iconFor(snap, tabId), { size: 'sm' })", ICON),
    ),
    "frontend-app/src/workspace-shell/WorkspacePaneFrame.vue": (
        ('v-html="HOST_MARKER"', CONSTANT),
    ),
    "frontend-app/src/components/PrksIcon.vue": (
        ('node.innerHTML = html', ICON),
    ),
    "frontend-app/src/components/PrksWorkBrowseHeader.vue": (
        ("host.innerHTML = window.prksWorkBrowseModeToggleHtml?.(props.modeId) ?? ''", ICON),
    ),
    "frontend-app/src/features/folder-detail/FolderDetailNav.vue": (
        ('node.innerHTML = html', ESCAPED),
    ),
    "frontend-app/src/features/folder-library/FolderLibraryRoute.vue": (
        ('host.innerHTML =', ICON),
        ('if (filesSearchIcon.value) filesSearchIcon.value.innerHTML = html', ICON),
        ('if (folderSearchIcon.value) folderSearchIcon.value.innerHTML = html', ICON),
    ),
    "frontend-app/src/features/people/PersonDetailRoute.vue": (
        ("host.innerHTML = window.prksWorkBrowseModeToggleHtml?.('prks-person-mode-' + modeId) ?? ''", ICON),
    ),
    "frontend-app/src/features/saved-views/SavedViewDetailRoute.vue": (
        ("host.innerHTML = window.prksWorkBrowseModeToggleHtml?.('prks-work-browse-mode-saved-view') ?? ''", ICON),
    ),
    "frontend-app/src/features/search/SearchRoute.vue": (
        ("host.innerHTML = window.prksWorkBrowseModeToggleHtml?.('prks-work-browse-mode-search') ?? ''", ICON),
    ),
    "frontend-app/src/workspace-shell/WorkspaceIcon.vue": (
        ('node.innerHTML =', ICON),
    ),
}


def _blank(text: str) -> str:
    """``text`` as spaces of the same length, line breaks kept, so positions and line numbers stay."""
    return re.sub(r"[^\n]", " ", text)


def sinks_in(path: str, text: str) -> list[str]:
    """The listed form of each sink in one source file: the stripped line, or the Vue attribute on one line."""
    found: list[str] = []
    lines = text.splitlines()
    scan = lines
    if path.endswith(".vue"):
        # A template attribute can span lines; a script block is code, not attributes.
        template = _SCRIPT.sub(lambda m: m.group(1) + _blank(m.group(2)), text)
        rest = text
        for match in VUE_SINK.finditer(template):
            found.append(" ".join(match.group(0).split()))
            rest = rest[: match.start()] + _blank(match.group(0)) + rest[match.end() :]
        scan = rest.splitlines()
    for index, line in enumerate(scan):
        following = next((after.strip() for after in lines[index + 1 :] if after.strip()), "")
        # `el.innerHTML = ''` with the value going on below is no clear.
        scanned = line if following.startswith(CONTINUATION) else JS_CLEAR.sub("", line)
        if JS_SINK.search(scanned):
            found.append(lines[index].strip())
    return found


def shipped_sources() -> list[Path]:
    """Source files only: a built `frontend/js` module is scanned as its TypeScript source."""
    built = set(FRONTEND_APP_JS)
    paths = [
        p for p in (ROOT / "frontend" / "js").rglob("*.js")
        if "vendor" not in p.relative_to(ROOT).parts
        and not p.name.endswith(".min.js")
        and p.relative_to(ROOT).as_posix() not in built
    ]
    for p in (ROOT / "frontend-app" / "src").rglob("*"):
        rel = p.relative_to(ROOT).as_posix()
        if p.suffix in {".ts", ".vue"} and not rel.endswith((".test.ts", ".d.ts")) and "/test-support/" not in rel:
            paths.append(p)
    return sorted(paths)


def unlisted(found: Counter[tuple[str, str]], allowed: dict[str, tuple[tuple[str, str], ...]]) -> tuple[list[str], list[str]]:
    listed = Counter((path, key) for path, entries in allowed.items() for key, _ in entries)
    new = [f"{path}: {key}" for (path, key), n in (found - listed).items() for _ in range(n)]
    gone = [f"{path}: {key}" for (path, key), n in (listed - found).items() for _ in range(n)]
    return sorted(new), sorted(gone)


class HtmlSinkInventoryTests(unittest.TestCase):
    def test_every_sink_is_listed_and_every_listed_sink_exists(self) -> None:
        found: Counter[tuple[str, str]] = Counter()
        for path in shipped_sources():
            rel = path.relative_to(ROOT).as_posix()
            for key in sinks_in(rel, path.read_text(encoding="utf-8")):
                found[(rel, key)] += 1
        new, gone = unlisted(found, ALLOWED)
        self.assertEqual(new, [], "an HTML sink that is not reviewed: use text, or list it (docs/secure-coding.md §4.3)")
        self.assertEqual(gone, [], "a listed HTML sink is gone: remove it from ALLOWED")

    def test_the_legacy_escaped_builders_do_not_grow(self) -> None:
        kinds = Counter(kind for entries in ALLOWED.values() for _, kind in entries)
        self.assertEqual(kinds[ESCAPED], ESCAPED_COUNT, "lower ESCAPED_COUNT when a legacy builder goes; never raise it")
        self.assertLessEqual(set(kinds), {ICON, SANITIZED, ESCAPED, RESTORE, CONSTANT, INERT})

    def test_every_line_that_sets_an_html_option_is_listed(self) -> None:
        found: Counter[tuple[str, str]] = Counter()
        for path in shipped_sources():
            rel = path.relative_to(ROOT).as_posix()
            for line in path.read_text(encoding="utf-8").splitlines():
                if HTML_OPTION.search(line):
                    found[(rel, line.strip())] += 1
        listed = Counter((path, line) for path, lines in HTML_OPTION_USES.items() for line in lines)
        self.assertEqual(found, listed, "a caller of an HTML option MUST pass markup from code; list it after review")

    def test_the_scan_finds_each_kind_of_sink(self) -> None:
        js = "\n".join([
            "el.innerHTML = name;",
            "el.outerHTML += html;",
            "el.insertAdjacentHTML('beforeend', html);",
            "document.write(html);",
            "range.createContextualFragment(html);",
            "new DOMParser().parseFromString(html, 'text/html');",
            "frame.srcdoc = html;",
            "h('div', { innerHTML: html })",
            "el.innerHTML = ''",
            "    + html;",
        ])
        self.assertEqual(len(sinks_in("frontend/js/x.js", js)), 9)
        script = "<script setup lang=\"ts\">\nnode.innerHTML = html\n</script>"
        self.assertEqual(sinks_in("frontend-app/src/X.vue", script), ["node.innerHTML = html"])
        vue = (
            '<span v-html="label"></span><iframe :srcdoc="page"></iframe><b :innerHTML="x"></b>'
            "<i v-bind:inner-html=\"y\"></i><u v-html='z'></u><s .innerHTML=\"w\"></s>"
        )
        self.assertEqual(
            sinks_in("frontend-app/src/X.vue", vue),
            ['v-html="label"', ':srcdoc="page"', ':innerHTML="x"', 'v-bind:inner-html="y"', "v-html='z'", '.innerHTML="w"'],
        )

    def test_the_scan_skips_what_parses_no_html(self) -> None:
        js = "\n".join([
            "el.innerHTML = '';",
            'el.innerHTML = "";',
            "if (el.innerHTML !== html) return;",
            "const stub = { innerHTML: '', id: 1 };",
            "    innerHTML: '',",
            "el.innerHTML = ''",
            "el.hidden = true",
            "el.textContent = name;",
        ])
        self.assertEqual(sinks_in("frontend/js/x.js", js), [])
        self.assertEqual(sinks_in("frontend-app/src/X.vue", "<span>{{ label }}</span>"), [])
        reads = "\n".join([
            "btn.dataset.restore = btn.innerHTML;",
            "html: button.innerHTML,",
            "FORBID_ATTR: ['style', 'srcdoc'],",
            "// Rewriting innerHTML needlessly drops the caret.",
        ])
        self.assertEqual(sinks_in("frontend/js/x.js", reads), [])

    def test_the_scan_finds_shorthand_quoted_and_render_properties(self) -> None:
        js = [
            "h('div', { innerHTML })",
            "h('iframe', { srcdoc: page })",
            "h('iframe', { srcdoc })",
            "Object.assign(el, { outerHTML, id })",
            "el['innerHTML'] = html;",
            "const props = { 'innerHTML': html };",
            "  innerHTML,",
        ]
        for line in js:
            with self.subTest(line=line):
                self.assertEqual(sinks_in("frontend/js/x.js", line), [line.strip()])

    def test_the_scan_finds_editor_previews_and_vue_same_name_bindings(self) -> None:
        for line in (
            "const editor = new EasyMDE({ element });",
            "const editor = new window.EasyMDE({ element });",
            "const editor = new root . EasyMDE({ element });",
            "previewRender: (text) => text,",
        ):
            with self.subTest(line=line):
                self.assertEqual(sinks_in("frontend/js/x.js", line), [line])
        vue = '<iframe :srcdoc></iframe><b :innerHTML></b><i v-bind:outerHTML /><p :title="srcdoc"></p>'
        self.assertEqual(sinks_in("frontend-app/src/X.vue", vue), [":srcdoc", ":innerHTML", "v-bind:outerHTML"])

    def test_the_scan_finds_a_vue_binding_that_spans_lines(self) -> None:
        vue = '<template>\n  <span\n    v-html="\n      description\n    "\n  ></span>\n  <iframe :srcdoc\n    ="page"></iframe>\n  <b v-html=raw></b>\n</template>'
        self.assertEqual(sinks_in("frontend-app/src/X.vue", vue), ['v-html=" description "', ':srcdoc ="page"', "v-html=raw"])
        script = '<script setup lang="ts">\nconst a = 1\n</script>\n<template><span v-html="x"></span></template>'
        self.assertEqual(sinks_in("frontend-app/src/X.vue", script), ['v-html="x"'])

    def test_an_html_option_in_any_form_is_seen(self) -> None:
        for line in ("prksConfirmDialog({ messageHtml })", "options.messageHtml = html;", "opts['extraHtml'] = html",
                     "messageHtml: html,"):
            with self.subTest(line=line):
                self.assertIsNotNone(HTML_OPTION.search(line))

    def test_a_new_sink_and_a_stale_entry_are_reported(self) -> None:
        allowed = {"a.js": (("el.innerHTML = icon;", ICON),)}
        found = Counter({("a.js", "el.innerHTML = name;"): 1})
        new, gone = unlisted(found, allowed)
        self.assertEqual(new, ["a.js: el.innerHTML = name;"])
        self.assertEqual(gone, ["a.js: el.innerHTML = icon;"])
        self.assertEqual(unlisted(Counter({("a.js", "el.innerHTML = icon;"): 1}), allowed), ([], []))


if __name__ == "__main__":
    unittest.main()
