"""Declarative E2E selection: tiers, feature groups, affected-file mapping.

Pure selection logic — no Playwright, no browser; the only subprocesses are
read-only Git queries for ``--affected`` discovery. Covered by
`tests/test_e2e_policy.py`. The runner (`tests/e2e/run.py`) is the only
entry point that applies these selections to a real Chromium run.
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

LAST_FAILED_PATH = Path(".tests") / "e2e-last-failed.json"
# Machine-readable hang/failure snapshot for CI artifact upload (no traces).
FAILURE_DIAGNOSTICS_PATH = Path(".tests") / "e2e-failure-diagnostics.json"

# ---------------------------------------------------------------------------
# Effective runtime configuration (CLI flags and the equivalent environment)
# ---------------------------------------------------------------------------

# Runner/harness env switches. The harness reads them to configure a run; the
# runner reads the same names to decide whether a run may train history.
PROFILE_ENV = "PRKS_E2E_PROFILE"
# Manual soft module-affinity sharding pilot; never train normal history.
MODULE_AFFINITY_ENV = "PRKS_E2E_MODULE_AFFINITY_PILOT"
# Coverage-map recording (tests/e2e/coverage_map.py): instrumented, never trains history.
COVERAGE_MAP_ENV = "PRKS_E2E_COVERAGE_MAP_DIR"

FALSE_ENV_VALUES = frozenset({"0", "false", "no", "off"})


def env_flag_enabled(name: str, default: bool = False, environ=None) -> bool:
    """Canonical truthiness for PRKS E2E env switches (unset → default)."""
    env = os.environ if environ is None else environ
    raw = env.get(name)
    if raw is None:
        return default
    return raw.strip().lower() not in FALSE_ENV_VALUES


def benchmark_modes(environ=None) -> tuple:
    """Active non-representative modes for the *effective* configuration.

    ``--profile`` adds instrumentation overhead; it is also reachable through
    ``PRKS_E2E_PROFILE`` without the flag.
    The runner exports its flags into the environment before asking, so this is
    the single decision covering CLI- and environment-driven benchmark runs.
    """
    modes = []
    if env_flag_enabled(PROFILE_ENV, environ=environ):
        modes.append("profile")
    if env_flag_enabled(MODULE_AFFINITY_ENV, environ=environ):
        modes.append("module-affinity")
    if (os.environ if environ is None else environ).get(COVERAGE_MAP_ENV):
        modes.append("coverage-map")
    return tuple(modes)


class ChangeDiscoveryError(RuntimeError):
    """Git could not report the working-tree changes ``--affected`` needs.

    Distinct from "Git reported no changes": the first must fail closed, the
    second is an ordinary successful no-op.
    """


# ---------------------------------------------------------------------------
# Tiers
# ---------------------------------------------------------------------------

TIERS = ("targeted", "feature", "smoke", "full", "dev", "agent", "last-failed", "affected")

# Full regression gate hard limit (seconds). Enforced inside tests/e2e/run.py so
# advertised entry points cannot hang unboundedly even without a shell `timeout`.
# Override with PRKS_E2E_FULL_TIMEOUT; set 0 to disable.
FULL_GATE_TIMEOUT_S = 1200
FULL_GATE_DEFAULT_JOBS = 4
# Authoritative GitHub Actions full E2E matrix width.
FULL_GATE_EXTERNAL_SHARDS = 8
# Local --jobs inside each CI shard (source and packaged). A 4-vCPU hosted
# runner is CPU-saturated from 3 workers; 4 failed timing-sensitive tests.
FULL_GATE_SHARD_JOBS = 3

# CI gate modes for ``--ci-plan`` / ``.github/workflows/e2e-gate.yml``.
# ``run`` alone is not enough — consumers must branch on ``mode``.
CI_MODES = ("skip", "affected", "full")

# Affected CI execution shape by selected test count (not blind full width).
# Prefer one runner + local workers when the selection is small.
CI_AFFECTED_SINGLE_RUNNER_MAX = 30
CI_AFFECTED_TWO_SHARD_MAX = 200

# Pointer capture on affected CI only when the selection justifies the PDF/
# workspace pointer fixture (full mode always runs it).
CI_POINTER_FEATURES = frozenset(
    {
        "tiling",
        "workspace-drag",
        "pdf-annotations",
    }
)

# Per-test hang watchdog (seconds). Separate from Playwright assertion timeouts
# and from the full-suite PRKS_E2E_FULL_TIMEOUT. Override with
# PRKS_E2E_TEST_WATCHDOG; set 0 to disable. Does not retry.
TEST_WATCHDOG_TIMEOUT_S = 120
TEST_WATCHDOG_ENV = "PRKS_E2E_TEST_WATCHDOG"

TIER_LABELS = {
    "targeted": "targeted E2E (explicit test/module selection)",
    "feature": "feature/domain E2E",
    "smoke": "smoke E2E (small essential shell + critical workflows)",
    "full": "full E2E regression gate",
    "dev": "developer E2E (fail-fast, no pointer-capture)",
    "agent": "cloud-agent E2E (resource-aware, fail-fast, no pointer-capture)",
    "last-failed": "last-failed E2E rerun",
    "affected": "affected E2E (git-diff → feature groups)",
}

# ---------------------------------------------------------------------------
# Smoke — explicit existing tests; never duplicate copies
# ---------------------------------------------------------------------------

SMOKE_TEST_IDS = (
    # App shell: Home → Work → Concepts → Graph
    "tests.e2e.test_app.AppShellAndNavigationTests.test_app_loads_and_real_navigation",
    # Command palette navigation
    "tests.e2e.test_app.AppShellAndNavigationTests.test_command_palette_opens_seeded_work",
    # Workspace tabs close/focus
    "tests.e2e.test_app.WorkspaceTabsTests.test_close_selects_right_neighbor_then_home",
    # New File / create control surface
    "tests.e2e.test_app.WorkCreateWorkflowTests.test_unified_create_control_and_menu",
    # Settings keyboard/focus behavior is genuinely browser-specific.
    "tests.e2e.test_app.SettingsCategoryWorkflowTests.test_keyboard_category_navigation",
    # Offline read cache: Work detail
    "tests.e2e.test_offline.OfflineFoundationTests.test_cached_work_renders_offline_after_reload",
    # Offline folders / default route
    "tests.e2e.test_folders_offline.FoldersOfflineTests.test_default_offline_launch_lands_on_the_cached_hierarchy",
    # Research Graph offline snapshot
    "tests.e2e.test_research_graph_offline.ResearchGraphOfflineTests.test_core_cache_and_local_interactions",
    # Durable local-store survives reload
    "tests.e2e.test_local_store_durability.LocalStoreDurabilityTests.test_a_pending_operation_survives_a_page_reload",
)

# Optional stress/stability scripts — never part of normal iteration or full gate.
STRESS_SCRIPTS = (
    "tests/e2e/stress_cache_offline.py",
)

# ---------------------------------------------------------------------------
# Feature groups — selectors match unittest IDs by prefix
# ---------------------------------------------------------------------------
# A selector is a dotted prefix of a test id (module, class, or full method).
# Prefer module-level groups; split test_app.py by class because it mixes domains.

FEATURES = {
    "shell": {
        "description": "App shell, navigation, command palette, request coordinator, design gallery",
        "selectors": (
            "tests.e2e.test_app.AppShellAndNavigationTests",
            "tests.e2e.test_app.RequestCoordinatorTests",
            "tests.e2e.test_app.MarkdownFixtureTests",
            "tests.e2e.test_app.DesignSystemGalleryTests",
        ),
    },
    "tabs": {
        "description": "Workspace tabs, warm parking, TabContext host roots",
        "selectors": (
            "tests.e2e.test_app.WorkspaceTabsTests",
            "tests.e2e.test_app.TabContextHostRootTests",
        ),
    },
    "tiling": {
        "description": "Split view / tiling, Main–Secondary divider",
        "selectors": (
            "tests.e2e.test_app.WorkspaceTilingTests",
            "tests.e2e.test_app.MainSecondaryDividerTests",
            "tests.e2e.test_app.DirtyNavigationGuardTests.test_two_dirty_people_focus_without_prompt_and_hide_rejects_atomically",
            "tests.e2e.test_browse_offline.BrowseOfflineTests.test_progress_shortcuts_follow_main_pane_width",
        ),
    },
    "workspace-drag": {
        "description": "Workspace pane/tab drag and drop",
        "selectors": ("tests.e2e.test_app.WorkspaceDragDropTests",),
    },
    "workspace-persistence": {
        "description": "Workspace localStorage persistence and named workspaces",
        "selectors": (
            "tests.e2e.test_app.WorkspacePersistenceTests",
            "tests.e2e.test_named_workspaces",
        ),
    },
    "graph": {
        "description": "Research Graph UI + offline projection cache",
        "selectors": (
            "tests.e2e.test_app.ResearchNoteConceptGraphTests",
            "tests.e2e.test_app.PersonGraphFocusTests",
            "tests.e2e.test_app.ResearchGraphContextTests",
            "tests.e2e.test_app.ResearchGraphChromeTests",
            "tests.e2e.test_app.ResearchGraphSplitWorkspaceTests",
            "tests.e2e.test_research_graph_offline",
            "tests.e2e.test_offline.OfflineArgumentTests.test_argument_graph_action_navigates_to_uncached_graph_offline",
            "tests.e2e.test_offline.OfflinePositionTests.test_position_graph_action_navigates_to_uncached_graph_offline",
            "tests.e2e.test_offline.OfflinePeopleMutationTests.test_person_graph_action_navigates_to_uncached_graph_offline",
        ),
    },
    "concepts": {
        "description": "Concepts index/detail polish + durable Concept ops + offline Concepts",
        "selectors": (
            "tests.e2e.test_app.ResearchIndexAndDetailPolishTests",
            "tests.e2e.test_app.ResearchPickerTests",
            "tests.e2e.test_concepts_durable",
            "tests.e2e.test_concepts_route_surface",
            "tests.e2e.test_offline.OfflineConceptTests",
            "tests.e2e.test_offline.OfflineFoundationTests.test_offline_research_notes_toolbar_and_pickers_stay_live",
            "tests.e2e.test_app.WorkspaceTabsTests.test_delayed_secondary_concept_mutation_refreshes_owner_not_main",
        ),
    },
    "positions": {
        "description": "Positions index/detail Vue surface + durable ops + offline Positions",
        "selectors": (
            "tests.e2e.test_positions_durable",
            "tests.e2e.test_positions_route_surface",
            "tests.e2e.test_offline.OfflinePositionTests",
            "tests.e2e.test_app.ResearchIndexAndDetailPolishTests",
            "tests.e2e.test_offline.OfflineFoundationTests.test_offline_research_notes_toolbar_and_pickers_stay_live",
        ),
    },
    "arguments": {
        "description": "Arguments/Stances index/detail Vue surface + durable ops + offline Arguments",
        "selectors": (
            "tests.e2e.test_arguments_durable",
            "tests.e2e.test_arguments_route_surface",
            "tests.e2e.test_offline.OfflineArgumentTests",
            "tests.e2e.test_offline.OfflineArgumentCoherenceTests",
            "tests.e2e.test_app.ResearchIndexAndDetailPolishTests",
            "tests.e2e.test_offline.OfflineFoundationTests.test_offline_research_notes_toolbar_and_pickers_stay_live",
        ),
    },
    "people": {
        "description": "People UI, drafts, offline People, create/edit, Work↔Person roles",
        "selectors": (
            "tests.e2e.test_app.PersonProfileDraftOwnershipTests",
            "tests.e2e.test_app.DirtyNavigationGuardTests",
            "tests.e2e.test_app.PeopleSearchEmptyRoleTests",
            "tests.e2e.test_app.PersonGroupPolishTests",
            "tests.e2e.test_offline.OfflinePeopleTests",
            "tests.e2e.test_offline.OfflinePeopleMutationTests",
            "tests.e2e.test_offline.OfflinePeopleCoherenceTests",
            "tests.e2e.test_person_create_offline",
            "tests.e2e.test_person_edit_offline",
            "tests.e2e.test_work_people_offline",
        ),
    },
    "person-groups": {
        "description": "Person Groups hierarchy offline + durable",
        "selectors": (
            "tests.e2e.test_person_groups_offline",
            "tests.e2e.test_person_groups_durable",
        ),
    },
    "notes": {
        "description": "Research Notes / Reminders offline (Work note aggregates) and the notes panel layout",
        "selectors": (
            "tests.e2e.test_work_notes_offline",
            "tests.e2e.test_folder_reminders",
            "tests.e2e.test_app.ResearchNotesLayoutTests",
        ),
    },
    "pdf-annotations": {
        "description": (
            "PDF annotation local-first: durable ops, materialization, "
            "offline capability, persistence handshake"
        ),
        "selectors": (
            "tests.e2e.test_app.PdfPersistenceTests",
            "tests.e2e.test_app.PdfAnnotationStaleSnapshotTests",
            "tests.e2e.test_app.PdfAnnotationCommentEditTests",
            "tests.e2e.test_app.PdfAnnotationAckDuringLocalWriteTests",
            "tests.e2e.test_app.PdfAnnotationBodylessConflictTests",
            "tests.e2e.test_app.PdfAnnotationSaveKeepsViewerTests",
            "tests.e2e.test_app.PdfAnnotationUnreadableTests",
            "tests.e2e.test_app.PdfManagedExportOwnerTests",
            "tests.e2e.test_app.PdfAnnotationUndoTests",
            "tests.e2e.test_pdf_viewer_handle",
            "tests.e2e.test_app.PdfAnnotationLoadFidelityTests",
            "tests.e2e.test_app.PdfUnshowableAnnotationTests",
            "tests.e2e.test_app.PdfViewerReplacementTests",
            "tests.e2e.test_app.PdfExternalMarkupTests",
            "tests.e2e.test_offline.OfflineFoundationTests",
        ),
    },
    "pdf-viewer": {
        "description": "PDF viewer navigation: outline panel, find in document and page labels",
        "selectors": (
            "tests.e2e.test_pdf_viewer_navigation",
            "tests.e2e.test_pdf_page_labels",
            "tests.e2e.test_app.PdfTouchSelectionTests",
            "tests.e2e.test_app.PdfAnnotationUndoTests",
            "tests.e2e.test_pdf_viewer_handle",
            "tests.e2e.test_app.PdfAnnotationLoadFidelityTests",
            "tests.e2e.test_app.PdfUnshowableAnnotationTests",
            "tests.e2e.test_app.PdfViewerReplacementTests",
            "tests.e2e.test_app.PdfExternalMarkupTests",
        ),
    },
    "passages": {
        "description": "Passages: capture from a PDF text selection, the Work panel list, offline and reload",
        "selectors": ("tests.e2e.test_passages_viewer",),
    },
    "work-detail": {
        "description": (
            "Work detail UI: metadata, PDF/video viewer, people panel, notes chrome"
        ),
        "selectors": (
            "tests.e2e.test_app.WorkDetailsPolishTests",
            "tests.e2e.test_app.RightPanelNavigationOwnershipTests",
            "tests.e2e.test_app.PdfPersistenceTests",
            "tests.e2e.test_work_metadata_offline",
            "tests.e2e.test_work_people_offline",
            "tests.e2e.test_work_notes_offline",
            "tests.e2e.test_work_tags_offline",
            "tests.e2e.test_work_source_offline",
        ),
    },
    "work-create": {
        "description": "New File / Work creation workflows",
        "selectors": ("tests.e2e.test_app.WorkCreateWorkflowTests",),
    },
    "settings": {
        "description": "Settings category navigation and persistence",
        "selectors": (
            "tests.e2e.test_app.SettingsCategoryWorkflowTests",
            "tests.e2e.test_i18n",
        ),
    },
    "modals": {
        "description": "Shared modal lifecycle: Escape, unsaved confirm, focus restore",
        "selectors": ("tests.e2e.test_modal_lifecycle",),
    },
    "wait-async": {
        "description": "Harness wait_for_async resolved-value / timeout parity (blank page)",
        "selectors": ("tests.e2e.test_wait_for_async",),
    },
    "folders": {
        "description": "Folders/Home offline + durable Folder ops + Folder Library Vue route-surface",
        "selectors": (
            "tests.e2e.test_app.FolderPanelFilingTests",
            "tests.e2e.test_folders_offline",
            "tests.e2e.test_folders_durable",
            "tests.e2e.test_folder_reminders",
            "tests.e2e.test_library_nav_folders",
            "tests.e2e.test_folder_library_route_surface",
        ),
    },
    "playlists": {
        "description": "Playlists index/detail Vue surface + offline + durable",
        "selectors": (
            "tests.e2e.test_playlists_offline",
            "tests.e2e.test_playlists_durable",
            "tests.e2e.test_playlists_route_surface",
        ),
    },
    "browse": {
        "description": "Progress/Types/Recent browse + Work Browsing V1 density/preview",
        "selectors": (
            "tests.e2e.test_browse_offline",
            "tests.e2e.test_work_browsing",
            "tests.e2e.test_progress_route_surface",
            "tests.e2e.test_search_saved_views_route_surface",
        ),
    },
    "projects": {
        "description": "Research Projects index/detail Vue surface + durable offline queue",
        "selectors": ("tests.e2e.test_projects_route_surface", "tests.e2e.test_projects_offline"),
    },
    "publishers": {
        "description": "Publishers vocabulary Vue route surface",
        "selectors": ("tests.e2e.test_publishers_route_surface",),
    },
    "processing": {
        "description": "Processing queue route, mounted in its tab root",
        "selectors": ("tests.e2e.test_app.TabContextHostRootTests",),
    },
    "journey": {
        "description": (
            "Research journey end to end: Processing import, Folder, Tag, highlight, "
            "linked Research Note, search, citation, .bib export, and its failure paths"
        ),
        "selectors": ("tests.e2e.test_research_journey",),
    },
    "first-run": {
        "description": "First-run setup in the browser, restart, and a new browser's sign-in (#612)",
        "selectors": ("tests.e2e.test_first_run",),
    },
    "postgres-library": {
        "description": "PG-C1 flows on the PostgreSQL Library: restore recovery, Processing queue, Research-ACK fence (PostgreSQL leg only)",
        "selectors": ("tests.e2e.test_postgres_library_flows",),
    },
    "offline": {
        "description": "Offline foundation + broad offline coherence (Work cache)",
        "selectors": (
            "tests.e2e.test_offline.OfflineFoundationTests",
            "tests.e2e.test_local_store_durability",
            "tests.e2e.test_browser_scope",
            "tests.e2e.test_editor_recovery_store",
            "tests.e2e.test_library_epoch",
        ),
    },
    "coherence": {
        "description": "A change in one domain refreshes or keeps the cached pages of the others",
        "selectors": (
            "tests.e2e.test_offline.OfflineConceptTests",
            "tests.e2e.test_offline.OfflineArgumentCoherenceTests",
            "tests.e2e.test_offline.OfflinePeopleCoherenceTests",
            "tests.e2e.test_playlists_offline",
            "tests.e2e.test_research_graph_offline",
        ),
    },
    "sync": {
        "description": "Local-first sync families (tags, opens, metadata, source)",
        "selectors": (
            "tests.e2e.test_work_tags_offline",
            "tests.e2e.test_work_opens_offline",
            "tests.e2e.test_work_metadata_offline",
            "tests.e2e.test_work_source_offline",
        ),
    },
}

# ---------------------------------------------------------------------------
# Affected-file mapping
# ---------------------------------------------------------------------------
# Patterns are matched with Path.match against repo-relative POSIX paths.
# Per path: every matching non-skip rule contributes features (union). Skip
# rules win only when no non-skip rule matches. Features from all changed
# paths are then unioned into the final selection.

# Mirrors ``test.include`` in frontend-app/vite.config.ts (checked by
# tests/test_e2e_policy.py).
FRONTEND_UNIT_TEST_PATHS = (
    "frontend-app/src/**/*.test.ts",
    "frontend-app/css-inject.integration.test.mjs",
    "frontend-app/openapi-types.integration.test.mjs",
)


def is_frontend_unit_test(rel: str) -> bool:
    """A file Vitest runs: never in the Vue bundle, so never a browser change."""
    rel = _posix(rel)
    return any(_path_matches(rel, pattern) for pattern in FRONTEND_UNIT_TEST_PATHS)


AFFECTED_RULES = (
    # E2E framework itself → smoke + runner unit coverage signal locally;
    # CI high-risk → always full (see ci_mode).
    {
        "name": "e2e-framework",
        "paths": (
            "tests/e2e/run.py",
            "tests/e2e/harness.py",
            "tests/e2e/sharding.py",
            "tests/e2e/policy.py",
            "tests/e2e/install_browser.py",
            "scripts/ci/install_pinned_python.py",
            "tests/e2e/fixtures.py",
            # Shared test helpers the E2E seeds and assertions import.
            "tests/acting_context.py",
            "tests/narrowing.py",
            "tests/people_fixtures.py",
            "tests/works_fixtures.py",
            "tests/e2e/timing-baseline.json",
            "tests/e2e/__init__.py",
            "tests/browser/pointer_capture.py",
            "scripts/e2e",
            ".github/workflows/e2e-gate.yml",
            # The database every shard runs against.
            ".github/actions/postgres/**",
            "scripts/ci/pull_postgres.sh",
        ),
        "features": ("smoke", "wait-async"),
        "fallback": "smoke",
        "ci_mode": "full",
        "note": "E2E runner/harness/CI gate change → smoke + wait_for_async parity (CI: full)",
    },
    {
        "name": "frontend-build",
        "paths": (
            "scripts/build_frontend.py",
            "scripts/dependency_gate.py",
            ".github/actions/frontend-build/**",
        ),
        "features": ("smoke",),
        "fallback": "smoke",
        "ci_mode": "full",
        "note": "Frontend build recipe → every shipped asset can change (CI: full)",
    },
    # Central shared infrastructure → broader than one domain locally;
    # CI high-risk → always full (prefer false-positive full over under-test).
    {
        "name": "shared-frontend-core",
        "paths": (
            "frontend/js/app.js",
            "frontend/js/api.js",
            "frontend/js/ui.js",
            "frontend/js/request-coordinator.js",
            "frontend/js/browser-scope.js",
            "frontend/js/tab-context.js",
            "frontend/js/command-palette.js",
            "frontend/index.html",
            "frontend/sw.source.js",
            "backend/server.py",
            "backend/web/**",
            "prks_app.py",
        ),
        "features": ("smoke", "shell", "tabs", "offline", "sync", "modals"),
        "ci_mode": "full",
        "note": "Shared core → smoke + shell/tabs/offline/sync/modals (CI: full)",
    },
    # Shared Vue bootstrap and dependency pins. CI fails closed to full until
    # a deliberate shared-Vue-core mapping exists. New screens under frontend-app/src/ stay unmapped (CI full) until a
    # feature rule names them. Shared primitives in src/components/ stay
    # unmapped too: they are not owned by one feature. Storybook config and
    # *.stories.* are the storybook-catalog skip rule, not production source.
    # index.html/sw.source.js stay on shared-frontend-core.
    {
        "name": "vue-frontend",
        "paths": (
            "frontend-app/package.json",
            "frontend-app/package-lock.json",
            "frontend-app/tsconfig.json",
            "frontend-app/env.d.ts",
            "frontend-app/index.html",
            "frontend-app/vite.config.ts",
            "frontend-app/scripts/build.mjs",
            "frontend-app/src/main.ts",
            "frontend-app/src/mount.ts",
            "frontend-app/src/App.vue",
        ),
        "features": ("smoke",),
        "ci_mode": "full",
        "note": "Shared Vue bootstrap and dependency pins (CI: full). Not a feature owner.",
    },
    {
        # The coverage map does not measure these bundles, so nothing shows which tests run them.
        "name": "vendor-bundles",
        "paths": (
            "tools/*/package.json",
            "tools/*/package-lock.json",
            "tools/*/tsconfig.json",
            "tools/*/build.mjs",
            "tools/*/scripts/**",
            "tools/*/src/**",
        ),
        "features": ("smoke",),
        "ci_mode": "full",
        "note": "Vendor bundles and their build (CI: full)",
    },
    # One feature owns these files, but other features' pages import them.
    {
        "name": "cross-feature-modules",
        "paths": (
            "frontend-app/src/api/projects.ts",
            "frontend-app/src/features/projects/PickerChoices.vue",
            "frontend-app/src/features/projects/ProjectReferencesSection.vue",
            "frontend-app/src/features/projects/connected.ts",
            "frontend-app/src/features/projects/intents.ts",
            "frontend-app/src/features/projects/leave.ts",
            "frontend-app/src/features/projects/picker.ts",
            "frontend-app/src/features/projects/records.ts",
            "frontend-app/src/features/projects/view.ts",
            "frontend-app/src/features/passages/PassageQuote.vue",
            "frontend-app/src/features/passages/WorkPassagesSection.vue",
            "frontend-app/src/features/passages/model.ts",
            "frontend-app/src/features/passages/records.ts",
            "frontend-app/src/features/performance-diagnostics/activation.ts",
            "frontend-app/src/features/search/codec.ts",
            "frontend-app/src/features/saved-views/SavedViewForm.vue",
            "frontend-app/src/features/saved-views/editor.ts",
            "frontend-app/src/features/saved-views/records.ts",
        ),
        "features": ("smoke",),
        "ci_mode": "full",
        "note": "Shown or read by several features' pages (CI: full)",
    },
    {
        "name": "graph",
        "paths": (
            "frontend-app/src/i18n/locales/*/graph.json",
            "frontend/js/components/research-graph.js",
            "frontend-app/src/features/research-graph/**",
            "backend/domain/research/research_graph.py",
            "tools/research-graph/**",
        ),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("graph", "projects", "concepts"),
    },
    # Shared Concepts/Positions/Arguments domain (PostgreSQL since PG-C2 #641;
    # the SQLite research_network.py is deleted) — CI always full so
    # Position/Argument suites cannot be dropped by a concepts-only mapping.
    {
        "name": "research-network-core",
        "paths": (
            "backend/domain/research/**",
            "backend/api/arguments.py",
            "backend/api/concepts.py",
            "backend/api/positions.py",
            "backend/api/research_notes.py",
        ),
        # The read-only graph projection keeps its focused ``graph`` rule. The
        # markup parser stays here (full): Argument target validation uses its
        # id pattern, so a markup edit can break Argument flows too.
        "exclude_paths": ("backend/domain/research/research_graph.py",),
        "features": ("concepts", "positions", "arguments", "graph", "notes"),
        "ci_mode": "full",
        "note": "domain/research owns Concepts/Positions/Arguments (CI: full)",
    },
    {
        "name": "concepts",
        "paths": (
            "frontend/js/components/concepts.js",
            "frontend/js/concept-state.js",
            "backend/domain/research/research_markup.py",
        ),
        "features": ("concepts", "positions", "arguments", "graph", "notes"),
    },
    {
        "name": "positions",
        "paths": (
            "frontend/js/components/positions.js",
            "frontend/js/position-state.js",
        ),
        "features": ("positions", "concepts", "arguments", "graph"),
    },
    {
        "name": "arguments",
        "paths": (
            "frontend/js/components/arguments.js",
            "frontend/js/argument-state.js",
        ),
        "features": ("arguments", "concepts", "positions", "graph", "work-detail"),
    },
    {
        "name": "person-groups",
        "paths": (
            "frontend/js/components/person-groups.js",
            "frontend/js/person-group-state.js",
            "backend/domain/people/group_rules.py",
        ),
        "features": ("person-groups", "people", "tabs", "coherence"),
    },
    {
        "name": "people",
        "paths": (
            "frontend/js/components/people.js",
            "frontend/js/work-role-editor.js",
            "frontend/js/work-role-state.js",
            "frontend/js/person-state.js",
            "frontend/js/person-metadata-state.js",
            "frontend/js/person-*.js",
            "backend/domain/people/person_rules.py",
            "backend/domain/people/person_metadata_rules.py",
            "backend/domain/people/role_rules.py",
        ),
        "features": (
            "people",
            "person-groups",
            "graph",
            "projects",
            "modals",
            "work-create",
            "work-detail",
            "tiling",
            "tabs",
            "coherence",
        ),
    },
    {
        "name": "notes",
        "paths": (
            "frontend/js/work-notes-state.js",
            "frontend/js/work-note-recovery.js",
            "frontend/js/note-save.js",
            "frontend-app/src/lifecycle/note-save*.ts",
            "frontend-app/scripts/build-note-save.mjs",
            "backend/domain/works/note_rules.py",
        ),
        "features": (
            "notes",
            "tabs",
            "journey",
            "postgres-library",
            "work-detail",
            "offline",
            "coherence",
        ),
    },
    {
        "name": "pdf-annotations",
        "paths": (
            "frontend/js/components/works-pdf.js",
            "frontend/js/pdf-annotation-state.js",
            "frontend/js/pdf-annotation-reconcile.js",
            "frontend/js/pdf-managed-write.js",
            "frontend/js/pdf-annotation-edits.js",
            "frontend/js/pdf-annotation-catch-up.js",
            "frontend/js/pdf-viewer-replacement.js",
            "frontend/js/pdf-work-runtime.js",
            "backend/pdf/pdf_annotations.py",
            "backend/domain/annotations/rules.py",
            "backend/pdf/pdf_materialization.py",
            "backend/pdf/pdf_annotation_adopt.py",
            "backend/pdf/work_pdf_replace.py",
            "backend/api/annotations.py",
            "backend/domain/annotations/**",
        ),
        "features": (
            "pdf-annotations",
            "pdf-viewer",
            "passages",
            "projects",
            "notes",
            "journey",
            "postgres-library",
            "processing",
            "work-detail",
            "tiling",
            "tabs",
            "sync",
            "offline",
            "folders",
            "playlists",
            "coherence",
        ),
        "note": "PDF annotation durable family + materialization + viewer bridge",
    },
    {
        "name": "pdf-viewer",
        "paths": (
            "tools/pdf-viewer/**",
            "tests/browser/assets/outline.pdf",
            "frontend-app/src/features/page-labels/**",
            "frontend-app/src/api/page-labels.ts",
            "backend/domain/page_labels/**",
            "backend/pdf/pdf_page_labels.py",
            "backend/api/page_labels.py",
        ),
        "features": (
            "pdf-viewer",
            "pdf-annotations",
            "passages",
            "offline",
            "notes",
            "tiling",
            "journey",
            "postgres-library",
        ),
    },
    {
        "name": "passages",
        "paths": (
            "frontend/js/pdf-managed-write.js",
            "frontend/js/pdf-annotation-edits.js",
            "frontend/js/pdf-annotation-catch-up.js",
            "frontend/js/pdf-viewer-replacement.js",
            "frontend/js/pdf-annotation-reconcile.js",
            "frontend/js/passage-state.js",
            "frontend/js/components/works-pdf.js",
            "frontend-app/src/features/passages/**",
            "tools/pdf-viewer/src/passage-selection.ts",
            "tools/pdf-viewer/src/selection-menu.tsx",
            "tools/pdf-viewer/src/viewer.tsx",
            "tools/pdf-viewer/src/page-view.tsx",
            "backend/domain/passages/**",
            "backend/api/passages.py",
            "backend/sync/handlers/passage.py",
        ),
        "features": (
            "passages",
            "pdf-annotations",
            "pdf-viewer",
            "projects",
            "notes",
            "journey",
            "postgres-library",
            "processing",
            "work-detail",
            "tiling",
            "tabs",
            "sync",
            "offline",
            "folders",
            "playlists",
            "coherence",
        ),
    },
    {
        "name": "work-panel-editors",
        "paths": (
            "frontend/js/work-role-editor.js",
            "frontend/js/work-source-editor.js",
            "frontend/js/work-tag-editor.js",
        ),
        "features": ("work-detail",),
        "ci_mode": "full",
        "note": "Each editor applies the acknowledgements of the others (CI: full)",
    },
    {
        "name": "work-metadata",
        "paths": (
            "frontend/js/work-metadata-*.js",
            "backend/domain/works/metadata_rules.py",
        ),
        "features": ("sync", "work-detail"),
        "ci_mode": "full",
        "note": "Every list and link shows Work metadata (CI: full)",
    },
    {
        "name": "work-detail-host",
        "paths": (
            "frontend/js/components/works.js",
            "frontend-app/src/features/work/WorkMainSurface.vue",
            "frontend-app/src/features/work/WorkDetailRoute.vue",
            "frontend-app/src/features/work/detail-lifecycle.ts",
            "frontend-app/src/features/work/main-surface.ts",
        ),
        "features": ("work-detail",),
        "ci_mode": "full",
        "note": "Hosts the panels of every feature on a Work (CI: full)",
    },
    {
        "name": "work-detail",
        "paths": (
            "frontend-app/src/features/work/video-embed.ts",
            "frontend-app/src/features/work/WorkVideoPane.vue",
        ),
        "features": ("work-detail", "playlists", "work-create"),
        "note": "The video pane → Work detail, and the Playlists that play videos",
    },
    {
        "name": "workspace-tabs",
        "paths": (
            "frontend/js/workspace-tabs.js",
            "frontend/js/workspace-persistence.js",
            "frontend/js/workspace-tab-menu.js",
            "frontend-app/src/features/workspaces/**",
            "frontend/js/tab-leave.js",
            "frontend/js/owner-resource.js",
            "frontend/js/editor-recovery.js",
            "frontend-app/src/lifecycle/**",
        ),
        "features": ("tabs", "workspace-persistence"),
        "ci_mode": "full",
        "note": "Every route and editor opens, leaves and restores through these (CI: full)",
    },
    {
        # Overlaps workspace-tabs: its browser tests live in the offline feature.
        "name": "editor-recovery",
        "paths": (
            "frontend/js/editor-recovery.js",
            "frontend/js/work-note-recovery.js",
            "frontend/js/note-save.js",
            "frontend-app/src/lifecycle/note-save*.ts",
            "frontend-app/scripts/build-note-save.mjs",
            "frontend-app/src/lifecycle/editor-recovery/**",
            "frontend-app/src/lifecycle/editor-recovery-entry.ts",
            "frontend-app/src/features/editor-recovery/**",
            "frontend-app/scripts/build-editor-recovery.mjs",
        ),
        "features": ("offline", "notes"),
        "ci_mode": "full",
        "note": "Every editor's draft recovery (CI: full)",
    },
    {
        "name": "workspace-tiling",
        "paths": (
            "frontend/js/workspace-tiling.js",
            "frontend/js/workspace-tree.js",
            "frontend/js/workspace-split.js",
        ),
        "features": ("tiling", "tabs", "workspace-drag", "workspace-persistence", "work-detail"),
        "ci_mode": "full",
        "note": "Its width rules and separators also lay out the Work page and the PDF drawer (CI: full)",
    },
    {
        "name": "workspace-overview",
        "paths": (
            "frontend/js/workspace-overview.js",
            "frontend/js/overview-primitives.js",
            "frontend/js/work-selection.js",
        ),
        "features": ("tiling", "tabs"),
        "ci_mode": "full",
        "note": "Shared by every file list and the workspace overview (CI: full)",
    },
    {
        "name": "workspace-drag",
        "paths": (
            "frontend/js/workspace-drag.js",
            "frontend-app/src/workspace-dnd/**",
        ),
        "features": ("workspace-drag", "tiling", "tabs", "workspace-persistence"),
        "note": "WorkspaceShell.vue stays unmapped (fail-closed to full); DnD modules map here.",
    },
    {
        "name": "folders",
        "paths": (
            "frontend/js/components/folders.js",
            "frontend/js/folder-hierarchy-nav.js",
            "frontend/js/folder-state.js",
            "frontend/js/folder-tag-state.js",
            "frontend/js/folder-*.js",
            "backend/domain/organization/folder_rules.py",
            "backend/domain/organization/folder_tag_rules.py",
        ),
        "features": (
            "folders",
            "browse",
            "modals",
            "work-create",
            "work-detail",
            "postgres-library",
            "processing",
            "journey",
            "sync",
            "offline",
            "coherence",
        ),
    },
    {
        "name": "playlists",
        "paths": (
            "frontend/js/components/playlists.js",
            "frontend/js/playlist-state.js",
            "backend/domain/organization/playlist_rules.py",
        ),
        "features": ("playlists", "tabs", "tiling", "sync", "browse", "work-create", "coherence"),
    },
    {
        "name": "browse",
        "paths": (
            "frontend/js/components/types.js",
            "frontend/js/components/recent.js",
            "frontend/js/components/work-cards.js",
            "frontend/js/search-query-codec.js",
        ),
        "features": (
            "browse",
            "tiling",
            "tabs",
            "workspace-persistence",
            "projects",
            "playlists",
            "folders",
            "sync",
        ),
    },
    # Progress Vue production files only. Shared Vue bootstrap, query client,
    # transport, and src/components stay unmapped (CI full). Stories under
    # this tree stay on storybook-catalog.
    {
        "name": "progress-vue",
        "paths": ("frontend-app/src/features/progress/**",),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("browse", "work-detail"),
        "note": "Vue Progress route (#248) → browse. Stories stay catalog-only. Shared Vue infrastructure stays unmapped.",
    },
    {
        "name": "search-saved-views-vue",
        "paths": (
            "frontend-app/src/features/search/**",
            "frontend-app/src/features/saved-views/**",
        ),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("browse", "journey"),
        "note": "Vue Search + Saved View detail (#302 R2) → browse. Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "projects",
        "paths": (
            "backend/api/projects.py",
            "backend/api_contract/projects.py",
            "backend/domain/projects/**",
            "frontend-app/src/api/projects.ts",
            "frontend-app/src/features/projects/**",
            "frontend/js/project-state.js",
        ),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("projects", "passages", "offline", "postgres-library"),
        "note": "Research Projects (#315) → projects. Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "types-vue",
        "paths": ("frontend-app/src/features/types/**",),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("browse", "playlists", "folders", "sync"),
        "note": "Vue File types index/detail (#302 R3) → browse. Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "tags-vue",
        "paths": ("frontend-app/src/features/tags/**",),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("folders",),
        "note": "Vue Tags vocabulary page (#302 R3) → folders, because test_folders_offline covers #/tags. Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "publishers-vue",
        "paths": ("frontend-app/src/features/publishers/**", "frontend-app/src/i18n/locales/*/publishers.json"),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("publishers",),
        "note": "Vue Publishers page (#302 R3) → publishers, because test_publishers_route_surface opens #/publishers. Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "processing-queue-vue",
        "paths": ("frontend-app/src/features/processing-queue/**", "frontend-app/src/i18n/locales/*/processing.json"),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("postgres-library", "processing", "journey"),
        "note": "Vue Processing queue (PG-C1 #640; the only Processing page since PG-C2 #641) → postgres-library, because test_postgres_library_flows drives #/processing-files, processing, because TabContextHostRootTests opens #/processing-files in its tab root, and journey, which starts with an upload there.",
    },
    {
        "name": "first-run-setup",
        "paths": (
            "frontend-app/src/i18n/locales/*/setup.json",
            "frontend-app/src/features/setup/**",
            "frontend/setup.html",
            "backend/api/setup.py",
            "backend/domain/identity/web_setup.py",
        ),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("first-run",),
        "note": "Browser first-run setup (#612): the setup page, its API and the setup phase → first-run, which walks setup, a restart and a new browser's sign-in.",
    },
    {
        "name": "concepts-vue",
        "paths": ("frontend-app/src/features/concepts/**",),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("concepts", "graph"),
        "note": "Vue Concepts index/detail (#259) → concepts. Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "folder-library-vue",
        "paths": ("frontend-app/src/features/folder-library/**",),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("folders", "browse", "sync"),
        "note": "Vue Folder Library (#261) → folders + browse (preview/thumbs). Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "positions-vue",
        "paths": ("frontend-app/src/features/positions/**",),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("positions", "concepts", "arguments", "graph"),
        "note": "Vue Positions index/detail (#266) → positions. Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "arguments-vue",
        "paths": ("frontend-app/src/features/arguments/**",),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("arguments", "concepts", "positions", "graph"),
        "note": "Vue Arguments index/detail (#269) → arguments. Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "playlists-vue",
        "paths": ("frontend-app/src/features/playlists/**",),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("playlists", "tabs", "tiling", "sync", "browse", "coherence"),
        "note": "Vue Playlists index/detail (#276) → playlists. Shared route-surface stays unmapped (CI full).",
    },
    {
        "name": "settings",
        "paths": (
            "frontend/js/components/settings.js",
        ),
        "features": ("settings",),
    },
    {
        "name": "i18n-runtime",
        "paths": (
            "frontend/js/i18n.js",
            "frontend-app/src/i18n/*.ts",
            "frontend-app/scripts/build-i18n.mjs",
        ),
        "features": ("settings", "smoke"),
        "ci_mode": "full",
        "note": "The message runtime loads before every script → settings + smoke (CI: full)",
    },
    {
        "name": "i18n-messages",
        "paths": ("frontend-app/src/i18n/locales/**", "frontend-app/src/i18n/untranslated-baseline.json"),
        # Namespaces that only one feature's files use: that feature's rule names them.
        "exclude_paths": (
            "frontend-app/src/i18n/locales/*/graph.json",
            "frontend-app/src/i18n/locales/*/performance.json",
            "frontend-app/src/i18n/locales/*/processing.json",
            "frontend-app/src/i18n/locales/*/publishers.json",
            "frontend-app/src/i18n/locales/*/setup.json",
        ),
        "features": ("settings", "smoke"),
        "ci_mode": "full",
        "note": "Messages that several features show (CI: full)",
    },
    {
        "name": "i18n-message-types",
        "paths": ("frontend-app/src/i18n/generated/messages.ts",),
        "features": (),
        "skip": True,
        "note": "TypeScript types generated from the messages: no JavaScript. The locale file decides",
    },
    {
        "name": "language-picker",
        "paths": ("frontend-app/src/features/settings/LanguagePicker.vue",),
        "features": ("settings", "smoke"),
    },
    # Performance diagnostics feature files only. Shared Vue transport
    # (api/http.ts), query/**, bootstrap, and dependency pins are not owned
    # here. Do not map frontend-app/src/** to smoke or to settings.
    # Stories under this tree are catalog files, not settings source.
    {
        "name": "settings-performance-diagnostics",
        "paths": (
            "frontend-app/src/i18n/locales/*/performance.json",
            "frontend-app/src/features/performance-diagnostics/**",
            "frontend-app/src/api/performance-diagnostics.ts",
            "frontend-app/src/api/performance-diagnostics.test.ts",
        ),
        "exclude_paths": (
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
        ),
        "features": ("settings", "notes", "offline", "postgres-library"),
        "note": "Vue performance diagnostics feature files (#232) → settings. Stories stay on storybook-catalog. Shared Vue transport and query client stay unmapped.",
    },
    {
        "name": "offline-runtime",
        "paths": (
            "frontend/js/offline-runtime.js",
            "frontend/js/offline-store.js",
            "frontend/js/local-store.js",
            "frontend/js/sync-reconcile.js",
            "frontend/js/python-text.js",
            "frontend/js/sync-runtime.js",
            "frontend/js/sync-diagnostics.js",
            "frontend-app/src/sync/**",
            "frontend-app/scripts/build-sync-reconcile.mjs",
            "backend/sync/envelope.py",
        ),
        "features": ("offline", "sync", "settings", "smoke"),
        "ci_mode": "full",
        "note": "Holds the cache, queue and acknowledgement of every domain (CI: full)",
    },
    {
        "name": "work-lifecycle",
        "paths": (
            "frontend/js/work-lifecycle-state.js",
            "frontend/js/work-lifecycle-*.js",
            "backend/domain/works/lifecycle_rules.py",
            "backend/work_deletion.py",
        ),
        "features": (
            "offline",
            "folders",
            "sync",
            "notes",
            "postgres-library",
            "work-create",
            "arguments",
            "coherence",
        ),
        "ci_mode": "full",
        "note": "Creating or deleting a Work changes every feature that shows Works (CI: full)",
    },
    {
        "name": "sync-families",
        "paths": (
            "frontend/js/work-tag-*.js",
            "frontend/js/work-open-*.js",
            "frontend/js/work-source-*.js",
            "frontend/js/tag-vocabulary-state.js",
            "backend/domain/organization/work_tag_rules.py",
            "backend/domain/works/open_rules.py",
            "backend/domain/works/source_rules.py",
            "backend/domain/organization/tag_rules.py",
        ),
        "features": (
            "sync",
            "offline",
            "folders",
            "work-detail",
            "work-create",
            "playlists",
            "browse",
            "notes",
            "arguments",
            "modals",
            "postgres-library",
            "processing",
            "journey",
            "coherence",
        ),
    },
    {
        "name": "work-create",
        "paths": (
            "frontend-app/src/app-shell/**",
            "frontend/js/components/work-cards.js",
        ),
        "features": ("work-create", "shell"),
        "ci_mode": "full",
        "note": "Every page shows the shell, and every file list shows the cards (CI: full)",
    },
    # Other E2E modules import helpers from these.
    {
        "name": "e2e-shared-modules",
        "paths": ("tests/e2e/test_app.py", "tests/e2e/test_offline.py"),
        "features": ("smoke",),
        "ci_mode": "full",
        "note": "Test modules that also hold shared helpers (CI: full)",
    },
    {
        "name": "e2e-wait-parity",
        "paths": ("tests/e2e/test_work_metadata_offline.py",),
        "features": ("wait-async",),
        "note": "test_wait_for_async runs helpers of this module",
    },
    {
        "name": "e2e-module",
        "paths": ("tests/e2e/test_*.py",),
        "features": (),  # resolved specially from the filename
        "resolve_e2e_module": True,
        "note": "Changed E2E module → that module's feature group(s)",
    },
    {
        "name": "frontend-css-html",
        "paths": (
            "frontend/css/**",
            "frontend/*.html",
        ),
        "features": ("smoke", "shell"),
        "ci_mode": "full",
        "note": "One stylesheet for every feature → smoke + shell (CI: full)",
    },
    {
        "name": "docs-agents",
        "paths": (
            "AGENTS.md",
            "**/AGENTS.md",
            "README.md",
            "docs/**",
            "DESIGN.md",
        ),
        "features": (),
        "skip": True,
        "note": "Docs/guidance only → no E2E selection",
    },
    {
        "name": "unit-tests-only",
        "paths": (
            "tests/test_*.py",
            "tests/browser/**",
            "tests/ux_tour/**",
        ),
        "features": (),
        "skip": True,
        "note": "Non-E2E tests → no browser E2E selection",
    },
    # This workflow controls only the independent Unit/API/PostgreSQL gate.
    # It neither builds nor runs the E2E harness and is already validated by
    # its required Unit/API command-allowlist contract and workflow lint.
    # Keep e2e-gate.yml and the shared Python installer on the full-E2E path.
    {
        "name": "test-gate-workflow-only",
        "paths": (".github/workflows/test-gate.yml",),
        "features": (),
        "skip": True,
        "note": "Test Gate orchestration only → PostgreSQL/unit checks, no Chromium E2E",
    },
    # The schema files and the snapshot tooling aren't imported by the served
    # app. The opt-in PRKS_AUTH start loads backend/db/__init__.py and the pool
    # lazily (L-ID-1 PR 5/5), and its embedded job worker runs the schema check
    # of backend/db/migrate.py (L-J-1 PR 3/3), and its backup lane computes
    # the archive fingerprint with backend/db/schema_snapshot.py (L-B-1), so
    # none of those is exempt any more. Do not exempt shared backend/domain/__init__.py
    # either: it can gain runtime imports or side effects unrelated to isolated
    # migration plumbing. These files are tested by the PostgreSQL Test Gate,
    # not by Chromium. Keep this allowlist narrow: unknown backend/db files
    # still require full E2E. tests/test_e2e_policy.py fails when a skipped
    # Python file becomes reachable from the served app, lazily or not.
    {
        "name": "postgres-migration-infrastructure",
        "paths": (
            "backend/db/schema/*.sql",
            "backend/db/schema/snapshot.json",
        ),
        "features": (),
        "skip": True,
        "note": "Isolated PostgreSQL schema/migrations → PostgreSQL tests, no browser E2E",
    },
    # This will eventually become shared login/identity logic; do not blanket
    # skip it. Smoke is the small browser boundary; SQL/Python parity tests
    # remain the authoritative normalization coverage.
    {
        "name": "postgres-text-identity",
        "paths": ("backend/domain/text_identity.py",),
        "features": ("smoke", "offline", "first-run"),
        "note": "Text identity helper → smoke + sign-in flows; PostgreSQL parity checked separately",
    },
    # Storybook is a maintainer catalog. It is not the Vue app and must not
    # select a feature suite.
    {
        "name": "storybook-catalog",
        "paths": (
            "frontend-app/.storybook/**",
            "frontend-app/**/*.stories.ts",
            "frontend-app/**/*.stories.tsx",
            "frontend-app/**/*.stories.vue",
            "frontend-app/**/*.stories.js",
            "frontend-app/storybook-static/**",
        ),
        "features": (),
        "skip": True,
        "note": "Storybook catalog only. Not production application source.",
    },
    # The files Vitest runs (frontend-app/vite.config.ts ``test.include``)
    # never enter the Vue bundle, so no browser test can see them. This skip
    # wins over feature and shared-core rules ("overrides"), which would
    # otherwise claim a test file by its folder. Keep it equal to the Vitest
    # include list: a name Vitest does not run stays on the ordinary rules,
    # and so do test helpers.
    {
        "name": "frontend-unit-tests",
        "paths": FRONTEND_UNIT_TEST_PATHS,
        "features": (),
        "skip": True,
        "overrides": True,
        "note": "Vitest unit/spec files only. Not in the Vue bundle → no browser E2E",
    },
)

# Unknown production paths under these prefixes fall back to smoke (not full).
CONSERVATIVE_SMOKE_PREFIXES = (
    "frontend/",
    # Unmapped Vue screens. Explicit vue-frontend paths above win first.
    "frontend-app/src/",
    "backend/",
    "tools/",
    "prks_app.py",
    "requirements",
)


def feature_names():
    return tuple(FEATURES.keys())


def _id_matches_selector(test_id: str, selector: str) -> bool:
    return test_id == selector or test_id.startswith(selector + ".")


def select_by_selectors(all_ids, selectors):
    """Return test IDs matching any dotted prefix selector, preserving order."""
    selected = []
    seen = set()
    for test_id in all_ids:
        for selector in selectors:
            if _id_matches_selector(test_id, selector):
                if test_id not in seen:
                    selected.append(test_id)
                    seen.add(test_id)
                break
    return selected


def select_smoke(all_ids):
    """Smoke suite: curated IDs must all still exist (never silently shrink)."""
    known = set(all_ids)
    missing = [tid for tid in SMOKE_TEST_IDS if tid not in known]
    if missing:
        raise ValueError(
            "curated smoke suite references missing test id(s): %s"
            % ", ".join(missing)
        )
    return list(SMOKE_TEST_IDS)


def select_features(all_ids, names):
    """Union of feature groups. Raises ValueError on unknown names."""
    unknown = [n for n in names if n != "smoke" and n not in FEATURES]
    if unknown:
        raise ValueError(
            "unknown E2E feature group(s): %s (known: %s)"
            % (", ".join(unknown), ", ".join(feature_names()))
        )
    selectors = []
    for name in names:
        if name == "smoke":
            continue
        selectors.extend(FEATURES[name]["selectors"])
    selected = select_by_selectors(all_ids, selectors)
    if "smoke" in names:
        for tid in select_smoke(all_ids):
            if tid not in selected:
                selected.append(tid)
    return selected


def format_feature_catalog():
    lines = ["E2E feature groups:", ""]
    for name, meta in FEATURES.items():
        lines.append("  %-22s %s" % (name, meta["description"]))
        lines.append("    selectors: %s" % ", ".join(meta["selectors"]))
    lines.append("")
    lines.append("  %-22s %s" % ("smoke", "Curated essential suite (see SMOKE_TEST_IDS)"))
    lines.append("")
    lines.append("Stress/stability (opt-in, not in full gate):")
    for script in STRESS_SCRIPTS:
        lines.append("  %s" % script)
    return "\n".join(lines)


def _posix(path: str) -> str:
    return path.replace("\\", "/")


def _path_matches(rel: str, pattern: str) -> bool:
    rel = _posix(rel)
    pattern = _posix(pattern)
    if "**" in pattern:
        if pattern.endswith("/**"):
            # Path.match reads a trailing ** as one component.
            prefix = pattern[:-3].split("/")
            parts = rel.split("/")
            return len(parts) >= len(prefix) and all(map(fnmatch.fnmatchcase, parts, prefix))
        try:
            if Path(rel).match(pattern):
                return True
        except ValueError:
            pass
        if "/**/" in pattern:
            left, right = pattern.split("/**/", 1)
            return rel.startswith(left + "/") and Path(rel).match("*/" + right)
        return Path(rel).match(pattern)
    if "*" in pattern:
        return Path(rel).match(pattern)
    return rel == pattern


def features_for_e2e_module_path(rel: str):
    """Map tests/e2e/test_foo.py → feature names whose selectors cover that module."""
    rel = _posix(rel)
    if not rel.startswith("tests/e2e/test_") or not rel.endswith(".py"):
        return []
    stem = Path(rel).stem  # test_app
    # test_app.py mixes many domains. A whole-file change must not silently
    # collapse to smoke — union every feature group that owns a test_app class.
    if stem == "test_app":
        hits = []
        for name, meta in FEATURES.items():
            for selector in meta["selectors"]:
                if selector.startswith("tests.e2e.test_app."):
                    hits.append(name)
                    break
        return hits or ["smoke"]
    module = "tests.e2e.%s" % stem
    hits = []
    for name, meta in FEATURES.items():
        for selector in meta["selectors"]:
            if selector == module or selector.startswith(module + "."):
                hits.append(name)
                break
    return hits


def classify_affected_path(rel: str) -> dict:
    """Classify one path: union features from every matching non-skip rule.

    Returns dict with keys:
      rules (list[str]), features (list[str]), skip (bool), note (str),
      ci_full (bool), unmapped (bool)

    Skip rules apply only when no non-skip rule matches, except a skip rule
    marked ``overrides``, which wins outright. A rule with
    ``exclude_paths`` does not match those paths, so a story under a feature
    tree can fall through to ``storybook-catalog``. ``ci_mode: "full"`` on
    any matching take rule sets ``ci_full``.
    A shipped browser file that no rule names is unmapped, never ignored.
    """
    rel = _posix(rel)
    take_rules = []
    skip_rule = None
    for rule in AFFECTED_RULES:
        if rule.get("overrides") and any(_path_matches(rel, pattern) for pattern in rule["paths"]):
            return {
                "rules": [rule["name"]],
                "features": [],
                "skip": True,
                "note": rule.get("note") or "",
                "ci_full": False,
                "unmapped": False,
            }
    for rule in AFFECTED_RULES:
        if any(_path_matches(rel, pattern) for pattern in rule.get("exclude_paths") or ()):
            continue
        if not any(_path_matches(rel, pattern) for pattern in rule["paths"]):
            continue
        if rule.get("skip"):
            if skip_rule is None:
                skip_rule = rule
            continue
        take_rules.append(rule)

    if not take_rules:
        if skip_rule is not None:
            return {
                "rules": [skip_rule["name"]],
                "features": [],
                "skip": True,
                "note": skip_rule.get("note") or "",
                "ci_full": False,
                "unmapped": False,
            }
        for prefix in CONSERVATIVE_SMOKE_PREFIXES:
            if rel == prefix or rel.startswith(prefix) or frontend_browser_change([rel]):
                return {
                    "rules": ["unmapped-production"],
                    "features": ["smoke"],
                    "skip": False,
                    "note": "unmapped production path → smoke (not full suite)",
                    "ci_full": False,
                    "unmapped": True,
                }
        # Unmapped support modules under tests/e2e/ (inventory, doctor, …)
        # must not silently skip the browser gate — CI fails closed to full.
        if rel.startswith("tests/e2e/") and rel.endswith(".py"):
            return {
                "rules": ["unmapped-e2e-support"],
                "features": ["smoke"],
                "skip": False,
                "note": "unmapped E2E support module → smoke locally (CI: full)",
                "ci_full": False,
                "unmapped": True,
            }
        return {
            "rules": ["ignored"],
            "features": [],
            "skip": True,
            "note": "outside production/E2E tree → skip",
            "ci_full": False,
            "unmapped": False,
        }

    features = []
    seen_f = set()
    names = []
    notes = []
    ci_full = False
    unmapped = False
    for rule in take_rules:
        names.append(rule["name"])
        if rule.get("ci_mode") == "full":
            ci_full = True
        if rule.get("resolve_e2e_module"):
            feats = list(features_for_e2e_module_path(rel) or ())
            if not feats:
                # Local --affected keeps smoke; CI fails closed to full so a
                # brand-new test_*.py without FEATURES selectors cannot land
                # under-tested (smoke-only).
                feats = ["smoke"]
                notes.append("unmapped E2E module → smoke")
                unmapped = True
        else:
            feats = list(rule.get("features") or ())
        for feat in feats:
            if feat not in seen_f:
                seen_f.add(feat)
                features.append(feat)
        if rule.get("note"):
            notes.append(rule["note"])
    return {
        "rules": names,
        "features": features,
        "skip": False,
        "note": "; ".join(notes),
        "ci_full": ci_full,
        "unmapped": unmapped,
    }


def match_affected_path(rel: str):
    """Return (rule_name, features, skip, note) for one changed path.

    Multiple non-skip rule hits are joined as ``browse+work-create`` with the
    union of their features (prefer over-test over first-match under-test).
    """
    classified = classify_affected_path(rel)
    if classified["skip"]:
        name = classified["rules"][0] if classified["rules"] else "ignored"
        return name, (), True, classified["note"]
    rules = classified["rules"]
    if classified["unmapped"]:
        name = "unmapped-production"
    elif len(rules) == 1:
        name = rules[0]
    else:
        name = "+".join(rules)
    return name, tuple(classified["features"]), False, classified["note"]


def _affected_rule(name: str):
    """Return the AFFECTED_RULES entry for ``name``, or None.

    Compound names from multi-rule matches (``browse+work-create``) return None;
    callers that need ``ci_mode`` should use ``classify_affected_path``.
    """
    for rule in AFFECTED_RULES:
        if rule["name"] == name:
            return rule
    return None


def ci_reason_path_token(path: str) -> str:
    """Sanitize a path for inclusion in CI plan ``reason`` strings.

    Strips characters that would break shell/YAML interpolation if a consumer
    ever embeds the reason in a double-quoted script (defense in depth; the
    workflow must still pass reason via ``env:``, not ``run:`` interpolation).
    """
    text = _posix(path)
    out = []
    for ch in text:
        o = ord(ch)
        if o < 32 or ch in '"\'`$\\!\n\r':
            out.append("?")
        else:
            out.append(ch)
    token = "".join(out).strip() or "?"
    return token[:200]


def _ensure_smoke(features):
    """Return features with smoke appended once (affected CI always ∪ smoke)."""
    out = list(features)
    if "smoke" not in out:
        out.append("smoke")
    return out


def ci_pointer_capture(mode: str, features=None) -> bool:
    """Whether the CI gate should run pointer_capture after the matrix.

    Full mode always runs it. Affected mode only when selected features
    intersect workspace/pointer/drag/tiling (and PDF annotation) groups.
    """
    if mode == "full":
        return True
    if mode != "affected":
        return False
    selected = set(features or ())
    return bool(selected & CI_POINTER_FEATURES)


def ci_execution_shape(mode: str, test_count: int | None = None, features=None):
    """External shard count + local jobs + pointer flag for a CI mode.

    Affected selections size the matrix from ``test_count`` (fail closed to
    full-width when count is unknown). Full is always ``FULL_GATE_EXTERNAL_SHARDS``.
    """
    pointer = ci_pointer_capture(mode, features)
    if mode == "skip":
        return {
            "external_shards": 0,
            "local_jobs": 0,
            "pointer_capture": False,
        }
    if mode == "full":
        return {
            "external_shards": FULL_GATE_EXTERNAL_SHARDS,
            "local_jobs": FULL_GATE_SHARD_JOBS,
            "pointer_capture": True,
        }
    # affected
    if test_count is None or test_count < 0:
        # Unknown count → prefer false-positive capacity over under-sharding.
        return {
            "external_shards": FULL_GATE_EXTERNAL_SHARDS,
            "local_jobs": FULL_GATE_SHARD_JOBS,
            "pointer_capture": pointer,
        }
    if test_count <= CI_AFFECTED_SINGLE_RUNNER_MAX:
        return {
            "external_shards": 1,
            "local_jobs": FULL_GATE_SHARD_JOBS,
            "pointer_capture": pointer,
        }
    if test_count <= CI_AFFECTED_TWO_SHARD_MAX:
        return {
            "external_shards": 2,
            "local_jobs": FULL_GATE_SHARD_JOBS,
            "pointer_capture": pointer,
        }
    return {
        "external_shards": FULL_GATE_EXTERNAL_SHARDS,
        "local_jobs": FULL_GATE_SHARD_JOBS,
        "pointer_capture": pointer,
    }


def ci_matrix_include(external_shards: int, local_jobs: int, only=None):
    """GitHub Actions ``strategy.matrix.include`` rows for the E2E gate.

    ``only`` keeps the listed 1-based shards of the same partition (manual
    benchmark subsets); ``total`` stays the full width.
    """
    if external_shards < 1:
        return []
    jobs = max(1, int(local_jobs or 1))
    return [
        {"shard": index, "total": external_shards, "jobs": jobs}
        for index in range(1, external_shards + 1)
        if not only or index in only
    ]


MANUAL_CI_SHARD_COUNTS = ("6", "8")
MANUAL_CI_LOCAL_JOBS = ("1", "2", "3", "4")
# Dispatch input value that keeps FULL_GATE_SHARD_JOBS.
MANUAL_CI_POLICY_JOBS = "policy"


def _manual_shard_subset(raw: str, external_shards: int) -> list[int]:
    picked = []
    for part in raw.split(","):
        if not part.isdigit():
            raise ValueError(
                "manual E2E shard subset must be comma-separated shard numbers"
            )
        index = int(part)
        if index < 1 or index > external_shards or index in picked:
            raise ValueError(
                "manual E2E shard subset must name distinct shards in 1..%d"
                % external_shards
            )
        picked.append(index)
    return sorted(picked)


def apply_manual_full_ci_shards(
    plan: dict,
    requested: str | None,
    *,
    force_full: bool,
    local_jobs: str | None = None,
    shard_subset: str | None = None,
) -> dict:
    """Apply manual benchmark inputs to a forced complete CI plan.

    ``requested`` is the external width (6 or 8), ``local_jobs`` the
    ``--jobs`` value inside each shard (1-4), and ``shard_subset`` the shards
    to run. A subset plan carries ``benchmark_shards``, and the aggregate gate
    refuses it, so a partial run can never pass as the gate.

    The workflow passes these inputs *only* on workflow_dispatch. Ordinary
    pull_request/master jobs use the standard planner shape, and a malformed
    or non-full requested plan fails closed rather than losing test coverage.
    No browser is started by this selection helper.
    """
    requested = requested or ""
    local_jobs = "" if local_jobs == MANUAL_CI_POLICY_JOBS else (local_jobs or "")
    shard_subset = shard_subset or ""
    if not (requested or local_jobs or shard_subset):
        return dict(plan)
    if requested and requested not in MANUAL_CI_SHARD_COUNTS:
        raise ValueError("manual E2E shard count must be 6 or 8")
    if local_jobs and local_jobs not in MANUAL_CI_LOCAL_JOBS:
        raise ValueError("manual E2E local jobs must be 1, 2, 3 or 4")
    if not force_full:
        raise ValueError(
            "manual E2E shard count requires an explicitly forced full CI plan"
        )
    if (
        plan.get("run") is not True
        or plan.get("mode") != "full"
        or plan.get("pointer_capture") is not True
        or plan.get("external_shards") != FULL_GATE_EXTERNAL_SHARDS
        or plan.get("local_jobs") != FULL_GATE_SHARD_JOBS
    ):
        raise ValueError(
            "manual E2E shard count requires a valid full plan with pointer capture"
        )
    updated = dict(plan)
    if requested:
        updated["external_shards"] = int(requested)
    if local_jobs:
        updated["local_jobs"] = int(local_jobs)
    if shard_subset:
        updated["benchmark_shards"] = _manual_shard_subset(
            shard_subset, updated["external_shards"]
        )
    return updated


def apply_manual_packaged_jobs(plan: dict, requested: str | None, *, force_full: bool) -> dict:
    """Set a manual ``--jobs`` on every row of a forced full packaged plan."""
    if not requested or requested == MANUAL_CI_POLICY_JOBS:
        return dict(plan)
    if requested not in MANUAL_CI_LOCAL_JOBS:
        raise ValueError("manual E2E local jobs must be 1, 2, 3 or 4")
    if not force_full or plan.get("mode") != "full":
        raise ValueError("manual E2E local jobs requires a forced full packaged plan")
    rows = [dict(row, jobs=int(requested)) for row in plan["matrix"]["include"]]
    return {**plan, "matrix": {"include": rows}}


def aggregate_ci_gate_outcome(
    *,
    plan_run,
    plan_mode,
    plan_pointer,
    plan_result,
    e2e_result,
    pointer_result,
    plan_benchmark_shards: str = "",
):
    """Pure aggregator decision for ``e2e-gate.yml`` ``e2e-result``.

    Invoked by ``python tests/e2e/run.py --ci-aggregate`` (single source of
    truth — do not reimplement in Bash). Pointer runs **in parallel** with the
    matrix (both need only ``e2e-plan``). When pointer is not planned,
    ``skipped`` is success. Cancelled workflow runs are filtered by the job
    ``if:`` before this runs.
    """
    if plan_result != "success":
        return False, "E2E plan job failed"
    if plan_benchmark_shards:
        return False, (
            "Manual benchmark ran shards %s only; a partial run is not a gate result"
            % plan_benchmark_shards
        )
    # Never turn a missing/invalid plan output into an accepted skip. This job
    # is a required check even when the matrix was not scheduled.
    if (
        type(plan_run) is not bool
        or type(plan_pointer) is not bool
        or plan_mode not in ("skip", "affected", "full")
    ):
        return False, "E2E plan has missing or invalid decision fields"
    if plan_mode == "skip":
        if (
            plan_run
            or plan_pointer
            or e2e_result != "skipped"
            or pointer_result != "skipped"
        ):
            return False, "Skipped E2E plan disagrees with scheduled jobs"
        return True, "E2E gate skipped (mode=skip)"
    if not plan_run:
        return False, "Runnable E2E plan unexpectedly disabled the matrix"
    if plan_mode == "full" and not plan_pointer:
        return False, "Full E2E plan unexpectedly disabled pointer capture"
    if e2e_result != "success":
        return False, "One or more E2E shards failed (mode=%s)" % plan_mode
    if plan_pointer:
        if pointer_result != "success":
            return False, "E2E pointer_capture failed (result=%s)" % pointer_result
    elif pointer_result != "skipped":
        return False, "Unexpected pointer job result when not planned: %s" % pointer_result
    return True, "E2E gate passed (mode=%s pointer=%s)" % (
        plan_mode,
        "required" if plan_pointer else "not-required",
    )


def frontend_browser_change(changed_paths) -> bool:
    """True if a PR can change the shipped browser or its frontend build.

    Documentation, Storybook-only, and frontend unit/spec changes do not. The
    npm islands under ``tools/`` build shipped vendor assets.
    """
    for path in changed_paths:
        rel = _posix(path)
        name = rel.rsplit("/", 1)[-1]
        if name.endswith(".md") or name == "AGENTS.md":
            continue
        if rel.startswith(("tools/frontend-vendor/", "tools/research-graph/", "tools/pdf-viewer/")):
            return True
        if rel.startswith("frontend/"):
            return True
        if rel.startswith("frontend-app/"):
            if rel.startswith(("frontend-app/.storybook/", "frontend-app/storybook-static/")):
                continue
            if is_frontend_unit_test(rel):
                continue
            if any(
                name.endswith(f".{kind}.{ext}")
                for kind in ("test", "spec", "stories")
                for ext in ("js", "jsx", "ts", "tsx", "vue")
            ):
                continue
            return True
    return False


# Packaged classic distribution gate (e2e-classic-distribution-gate.yml).
# It re-runs browser tests on the bundled production frontend, which differs
# from the source tree in its classic-script bundles and in what the service
# worker precaches. Routine pull requests run only the packaged smoke job (the
# Docker build and service-worker upgrade jobs always run): the Full E2E gate
# runs the tests of the changed features on the source tree, and the nightly
# master CI runs every test on both. A change to the packaging, the
# service worker, the shell page or the gate itself runs every test on the
# packaged frontend, and so do master (nightly master CI) and manual runs.
PACKAGED_FULL_PATHS = (
    "frontend/sw.source.js",
    "frontend/index.html",
    "frontend/manifest.webmanifest",
    "Dockerfile",
    "scripts/build_classic_distribution.py",
    "scripts/e2e_classic_sw_transitions.py",
    "scripts/classic_script_bundle.py",
    "tests/e2e/test_classic_sw_transitions.py",
    "tests/test_classic_distribution.py",
    "tests/test_e2e_classic_sw_transitions.py",
    ".github/workflows/e2e-classic-distribution-gate.yml",
    # The runner and planner that pick and run the packaged set.
    "tests/e2e/run.py",
    "tests/e2e/policy.py",
    # How the built assets are made, and the vendor islands: they change the
    # bundled assets and the service worker revision without other source.
    # npm files are in it: a runtime package can also be a build tool's dependency.
    "frontend-app/package.json",
    "frontend-app/package-lock.json",
    "frontend-app/scripts/**",
    "frontend-app/vite.config.*",
    "frontend-app/tsconfig*.json",
    "scripts/build_frontend.py",
    "scripts/dependency_gate.py",
    "tools/frontend-vendor/**",
    "tools/research-graph/**",
    "tools/pdf-viewer/**",
)
PACKAGED_FULL_SHARDS = 8


def plan_packaged_e2e(changed_paths, *, force_full: bool = False) -> dict:
    """Full or smoke packaged run for one pull request (never skip: the path filter decides that).

    Smoke has no shard matrix: the workflow runs its ``packaged-smoke`` job.
    """
    paths = [_posix(path) for path in changed_paths]
    risky = [p for p in paths if any(_path_matches(p, pattern) for pattern in PACKAGED_FULL_PATHS)]
    if force_full or risky:
        reason = "full packaged run requested" if force_full else "packaging paths changed: " + ", ".join(risky[:8])
        include = ci_matrix_include(PACKAGED_FULL_SHARDS, FULL_GATE_SHARD_JOBS)
        return {"mode": "full", "reason": reason, "matrix": {"include": include}}
    return {"mode": "smoke", "reason": "packaged smoke only: no packaging paths changed", "matrix": {"include": []}}


def plan_ci_e2e(changed_paths, *, force_full: bool = False):
    """Authoritative CI gate plan for ``--ci-plan`` / e2e-gate.yml.

    Single source of truth — path tables live only in ``AFFECTED_RULES`` /
    ``CONSERVATIVE_SMOKE_PREFIXES``. Returns::

        {
          "run": bool,
          "mode": "skip" | "affected" | "full",
          "features": [...],  # non-empty only for affected (always includes smoke)
          "reason": str,
          "pointer_capture": bool,
          "external_shards": int,
          "local_jobs": int,
        }

    Policy (prefer false-positive full over silent under-test):

    - docs / unit / ignored-only → ``skip``
    - feature production or E2E module paths → ``affected`` = mapped ∪ smoke
    - high-risk rules (``ci_mode: "full"``), unmapped production, requirements*,
      empty path list, or ``force_full`` → ``full``
    """
    if force_full:
        shape = ci_execution_shape("full")
        return {
            "run": True,
            "mode": "full",
            "features": [],
            "reason": "forced full E2E (master push, workflow_dispatch, or operator override)",
            **shape,
        }

    paths = list(changed_paths or [])
    if not paths:
        shape = ci_execution_shape("full")
        return {
            "run": True,
            "mode": "full",
            "features": [],
            "reason": "no changed paths reported — running full E2E (fail closed)",
            **shape,
        }

    features = []
    seen_f = set()
    any_relevant = False
    full_reasons = []

    for raw in paths:
        rel = _posix(raw)
        classified = classify_affected_path(rel)
        if classified["skip"]:
            continue
        any_relevant = True
        token = ci_reason_path_token(rel)
        rule_label = "+".join(classified["rules"]) or "?"
        if classified["ci_full"]:
            full_reasons.append("%s (%s)" % (token, rule_label))
            continue
        if classified["unmapped"]:
            # Local --affected keeps smoke; CI fails closed to full.
            full_reasons.append("%s (unmapped production → CI full)" % token)
            continue
        for feat in classified["features"]:
            if feat not in seen_f:
                seen_f.add(feat)
                features.append(feat)

    if full_reasons:
        shape = ci_execution_shape("full")
        preview = ", ".join(full_reasons[:3])
        extra = "" if len(full_reasons) <= 3 else " (+%d more)" % (len(full_reasons) - 3)
        return {
            "run": True,
            "mode": "full",
            "features": [],
            "reason": "high-risk / shared / unmapped changes — running full E2E: %s%s"
            % (preview, extra),
            **shape,
        }

    if not any_relevant:
        shape = ci_execution_shape("skip")
        return {
            "run": False,
            "mode": "skip",
            "features": [],
            "reason": "docs/unit/ignored-only changes — skipping E2E gate",
            **shape,
        }

    if not features:
        # Relevant path(s) mapped to an empty feature list — fail closed.
        shape = ci_execution_shape("full")
        return {
            "run": True,
            "mode": "full",
            "features": [],
            "reason": "E2E-relevant changes mapped to zero features — running full E2E (fail closed)",
            **shape,
        }

    features = _ensure_smoke(features)
    shape = ci_execution_shape("affected", test_count=None, features=features)
    return {
        "run": True,
        "mode": "affected",
        "features": features,
        "reason": "E2E-relevant feature changes — running affected + smoke (%s)"
        % ",".join(features),
        **shape,
    }


def refine_ci_plan_with_tests(plan, all_ids):
    """Attach test_count / execution shape; fail closed to full on empty selection.

    ``all_ids`` is the discovered E2E suite (same IDs ``--feature`` uses).
    Discovery failure is the caller's responsibility (upgrade to full before
    calling, or let this raise).
    """
    if not isinstance(plan, dict):
        shape = ci_execution_shape("full")
        return {
            "run": True,
            "mode": "full",
            "features": [],
            "reason": "malformed CI plan — running full E2E (fail closed)",
            "test_count": None,
            **shape,
        }
    mode = plan.get("mode")
    if mode not in CI_MODES:
        shape = ci_execution_shape("full")
        return {
            "run": True,
            "mode": "full",
            "features": [],
            "reason": "malformed CI plan mode %r — running full E2E (fail closed)" % mode,
            "test_count": None,
            **shape,
        }
    if mode != "affected":
        out = dict(plan)
        if mode == "full" and all_ids is not None:
            out["test_count"] = len(all_ids)
        elif mode == "skip":
            out["test_count"] = 0
        else:
            out.setdefault("test_count", None)
        shape = ci_execution_shape(mode, out.get("test_count"), out.get("features"))
        out.update(shape)
        return out

    features = list(plan.get("features") or [])
    if not features:
        shape = ci_execution_shape("full")
        return {
            "run": True,
            "mode": "full",
            "features": [],
            "reason": "affected plan missing features — running full E2E (fail closed)",
            "test_count": None,
            **shape,
        }
    try:
        test_ids = select_features(all_ids, features)
    except ValueError as exc:
        shape = ci_execution_shape("full")
        return {
            "run": True,
            "mode": "full",
            "features": [],
            "reason": "affected feature selection failed — running full E2E (fail closed): %s"
            % exc,
            "test_count": None,
            **shape,
        }
    if not test_ids:
        shape = ci_execution_shape("full")
        return {
            "run": True,
            "mode": "full",
            "features": [],
            "reason": "mapped features selected zero tests — running full E2E (fail closed)",
            "test_count": 0,
            **shape,
        }
    shape = ci_execution_shape("affected", len(test_ids), features)
    out = dict(plan)
    out["features"] = features
    out["test_count"] = len(test_ids)
    out["reason"] = (
        "E2E-relevant feature changes — running affected + smoke "
        "(%s; %d tests)" % (",".join(features), len(test_ids))
    )
    out.update(shape)
    return out


def full_e2e_ci_needed(changed_paths):
    """Whether the authoritative E2E CI gate should run for this diff.

    Thin wrapper over ``plan_ci_e2e`` for older callers: returns
    ``(run, reason)``. Prefer ``plan_ci_e2e`` for mode/features.

    Reuses the same docs/unit/ignored skip rules as ``--affected``. An empty
    path list fails closed (run) so a shallow/misconfigured checkout cannot
    silently drop the gate.
    """
    plan = plan_ci_e2e(changed_paths)
    return bool(plan["run"]), plan["reason"]


def select_affected(all_ids, changed_paths):
    """Map changed paths → feature union + explanation records.

    Returns dict:
      features, test_ids, decisions (per path), empty_reason, noop_ok

    `noop_ok` is True when the diff is only docs/unit/ignored paths (successful
    no-op for --affected). It is False when features were selected but yielded
    no tests, or when a production path mapped to an empty selection.
    """
    features = []
    seen_f = set()
    decisions = []
    for raw in changed_paths:
        rel = _posix(raw)
        rule_name, feats, skip, note = match_affected_path(rel)
        decisions.append(
            {
                "path": rel,
                "rule": rule_name,
                "features": list(feats),
                "skip": skip,
                "note": note,
            }
        )
        if skip:
            continue
        for feat in feats:
            if feat not in seen_f:
                seen_f.add(feat)
                features.append(feat)
    if not features:
        # Docs/unit/ignored-only (or empty changed list) → successful no-op.
        return {
            "features": [],
            "test_ids": [],
            "decisions": decisions,
            "empty_reason": "no E2E-relevant changes mapped",
            "noop_ok": True,
        }
    test_ids = select_features(all_ids, features)
    if not test_ids:
        return {
            "features": features,
            "test_ids": [],
            "decisions": decisions,
            "empty_reason": "mapped features selected zero tests",
            "noop_ok": False,
        }
    return {
        "features": features,
        "test_ids": test_ids,
        "decisions": decisions,
        "empty_reason": None,
        "noop_ok": False,
    }


# Untracked paths under these prefixes are included in --affected discovery.
# scripts/ covers scripts/e2e; tests/e2e/ covers policy/runner additions.
UNTRACKED_AFFECTED_PREFIXES = (
    "frontend/",
    "backend/",
    "tests/e2e/",
    "tools/",
    "scripts/",
    "prks_app.py",
)


def _git_stdout(repo: Path, args, what: str) -> str:
    """Run one read-only git command; raise ChangeDiscoveryError on any failure.

    Git failures (missing executable, damaged checkout, invalid base ref) must
    never be indistinguishable from "no changes" — see fail-closed note on
    ``list_changed_paths``.
    """
    cmd = ["git", "-C", str(repo), *args]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    except OSError as exc:
        raise ChangeDiscoveryError(
            "%s failed: could not run `git %s` (%s)"
            % (what, " ".join(args), exc.__class__.__name__)
        ) from exc
    if proc.returncode != 0:
        detail = [line.strip() for line in (proc.stderr or "").splitlines() if line.strip()]
        raise ChangeDiscoveryError(
            "%s failed: `git %s` exited %d%s"
            % (
                what,
                " ".join(args),
                proc.returncode,
                (" — " + detail[0]) if detail else "",
            )
        )
    return proc.stdout or ""


def _git_lines(repo: Path, args, what: str) -> list:
    """Newline-oriented wrapper around ``_git_stdout`` (ls-files, rev-parse)."""
    return [line.strip() for line in _git_stdout(repo, args, what).splitlines() if line.strip()]


def paths_from_name_status_z(raw: str) -> list[str]:
    """Extract paths from ``git diff --name-status -z`` stdout.

    Renames (``R*``) and copies (``C*``) contribute **both** the pre-image and
    post-image path. ``--name-only`` only reports the destination, so a
    production file renamed into docs/unit would otherwise look like a
    docs-only change and skip the full E2E CI gate.
    """
    if not raw:
        return []
    parts = raw.split("\0")
    out: list[str] = []
    i = 0
    n = len(parts)
    while i < n:
        status = parts[i]
        i += 1
        if not status:
            continue
        if i >= n:
            break
        first = parts[i]
        i += 1
        if not first:
            continue
        out.append(first)
        if status[0] in ("R", "C"):
            if i >= n:
                break
            second = parts[i]
            i += 1
            if second:
                out.append(second)
    return out


def _diff_changed_paths(repo: Path, ref: str, what: str) -> list[str]:
    """Paths changed vs ``ref``, including both sides of renames/copies."""
    raw = _git_stdout(
        repo,
        ["diff", "--name-status", "-z", "--diff-filter=ACMRD", ref, "--"],
        what,
    )
    return paths_from_name_status_z(raw)


def _verify_base_revision(repo: Path, base: str) -> None:
    """--affected compares the working tree to ONE base commit.

    Git accepts a range (`a..b`) and silently switches `git diff` to
    commit-vs-commit, dropping the working tree from the comparison, so a base
    that is not a single resolvable revision has to fail closed rather than
    answer a different question.
    """
    try:
        _git_lines(
            repo,
            ["rev-parse", "--verify", "%s^{commit}" % base],
            "base revision check vs %s" % base,
        )
    except ChangeDiscoveryError as exc:
        raise ChangeDiscoveryError(
            "invalid --base %r: not a single revision this repository resolves "
            "(a range like 'a..b', a path, or an unknown ref) — %s" % (base, exc)
        ) from exc


def list_changed_paths(repo: Path, base: str | None = None, include_untracked=True):
    """Working-tree changes vs base (default: HEAD). Explicit --base overrides.

    Default comparison is the agent-normal case: dirty working tree + index
    against HEAD (or against `base` when provided). Includes Added/Copied/
    Modified/Renamed/Deleted (D). Rename/copy detection contributes **both**
    the pre-image and post-image path (via ``--name-status -z``), so a
    production→docs move cannot look docs-only to ``--affected`` / ``--ci-plan``.
    Also includes untracked files under frontend/, backend/, tests/e2e/,
    tools/, scripts/ when include_untracked.

    Fails closed: any Git/change-discovery failure raises ChangeDiscoveryError
    instead of degrading to an empty (and therefore "nothing affected") list.
    A genuinely empty diff still returns [].

    `base` must name a single revision. A leading "-" is rejected (git would
    parse it as an option), the base is then verified to resolve to one commit
    (a range or a path does not), and the diff terminates revision parsing with
    "--". Each of those otherwise answers a different question, or exits 0 with
    no paths at all, which is the fail-open this guards against.
    """
    repo = Path(repo)
    if base is not None and base.startswith("-"):
        raise ChangeDiscoveryError(
            "invalid --base %r: a revision cannot start with '-' "
            "(git would read it as an option and report no changes)" % base
        )
    if base is not None and base != "HEAD":
        _verify_base_revision(repo, base)
    ref = base or "HEAD"
    paths = []
    # Staged + unstaged vs ref — include deletes and both rename images so
    # removed/moved production paths still drive feature / full-E2E selection.
    for line in _diff_changed_paths(repo, ref, "change discovery vs %s" % ref):
        if line not in paths:
            paths.append(line)
    # Also include staged-only relative to HEAD when base is HEAD — already covered
    # by diff HEAD. When base is another ref, also include uncommitted local work:
    if base and base != "HEAD":
        for line in _diff_changed_paths(
            repo, "HEAD", "local change discovery vs HEAD"
        ):
            if line not in paths:
                paths.append(line)
    if include_untracked:
        for line in _git_lines(
            repo,
            ["ls-files", "--others", "--exclude-standard"],
            "untracked change discovery",
        ):
            if any(
                line.startswith(p) or line == p.rstrip("/")
                for p in UNTRACKED_AFFECTED_PREFIXES
            ):
                if line not in paths:
                    paths.append(line)
    return paths


def merge_last_failed(previous_ids, executed_ids, current_failed_ids, known_ids=None):
    """Treat last-failed persistence as an unresolved-failure set.

    - Retain prior failed tests that were not actually executed this run
      (partial / fail-fast / crashed selections must not erase them).
    - Drop prior failures that were rerun and passed.
    - Add current failures.
    - When known_ids is provided, drop renamed/removed IDs that no longer
      exist in the suite (selection already skipped them; persistence must too).

    executed_ids must be tests that actually completed (timing observation or
    an explicit executed set) — never the full pre-run selection.
    """
    previous = list(previous_ids or ())
    if known_ids is not None:
        known = set(known_ids)
        previous = [tid for tid in previous if tid in known]
    executed = set(executed_ids or ())
    current_failed = list(current_failed_ids or ())
    if known_ids is not None:
        known = set(known_ids)
        current_failed = [tid for tid in current_failed if tid in known]
    retained = [tid for tid in previous if tid not in executed]
    merged = list(retained)
    seen = set(retained)
    for tid in current_failed:
        if tid not in seen:
            merged.append(tid)
            seen.add(tid)
    return merged


def save_last_failed(path: Path, test_ids, meta=None) -> bool:
    """Persist unresolved failures atomically; returns False when nothing was written.

    Same temp-file + os.replace commit used for timing history
    (tests/e2e/sharding.save_timings): a crash or disk error before the replace
    leaves the previous valid file untouched rather than a truncated one that
    load_last_failed would report as "no saved failures".

    The temp file gets a unique name so two runners sharing one checkout cannot
    write into, commit, or clean up each other's uncommitted state.
    """
    path = Path(path)
    payload = {
        "test_ids": list(test_ids),
        "meta": meta or {},
    }
    return _atomic_json_write(path, payload)


def load_last_failed(path: Path):
    path = Path(path)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    ids = data.get("test_ids")
    if not isinstance(ids, list) or not all(isinstance(x, str) for x in ids):
        return None
    return data


def _atomic_json_write(path: Path, payload: dict) -> bool:
    """Atomic JSON write (temp + replace). Returns False on OSError."""
    path = Path(path)
    tmp = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        handle_fd, raw_tmp = tempfile.mkstemp(
            dir=str(path.parent), prefix=path.name + ".", suffix=".tmp"
        )
        tmp = Path(raw_tmp)
        with os.fdopen(handle_fd, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(payload, indent=2, sort_keys=True) + "\n")
        os.replace(tmp, path)
        return True
    except OSError:
        if tmp is not None:
            try:
                tmp.unlink()
            except OSError:
                pass
        return False


def save_failure_diagnostics(path: Path, payload: dict) -> bool:
    """Persist privacy-safe hang/failure diagnostics for CI artifact upload.

    Payload must not include unittest traces, library content, paths under
    temporary storage, or other sensitive application data — only test ids,
    lifecycle stages, worker/report metadata, and last-failed summaries.
    """
    if not isinstance(payload, dict):
        return False
    return _atomic_json_write(Path(path), dict(payload))


def load_failure_diagnostics(path: Path):
    path = Path(path)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    return data


def clear_failure_diagnostics(path: Path) -> None:
    path = Path(path)
    if not path.is_file():
        return
    try:
        path.unlink()
    except OSError:
        pass


def extract_failed_ids(result) -> list:
    """Collect unittest failure/error test ids from a TextTestResult."""
    failed = []
    for group in (getattr(result, "failures", None) or (), getattr(result, "errors", None) or ()):
        for test, _trace in group:
            failed.append(test.id())
    return failed


def full_gate_timeout_s(environ=None) -> int:
    """Seconds for the full-gate deadline supervisor (0 disables).

    Enforced by re-execing the runner under a cross-platform subprocess
    deadline (Windows + POSIX) that covers shards and pointer_capture.
    """
    env = os.environ if environ is None else environ
    raw = env.get("PRKS_E2E_FULL_TIMEOUT")
    if raw is None or raw == "":
        return FULL_GATE_TIMEOUT_S
    try:
        return max(0, int(raw))
    except ValueError:
        return FULL_GATE_TIMEOUT_S


def per_test_watchdog_s(environ=None) -> int:
    """Seconds a single E2E test may run before the worker hang watchdog fires.

    ``0`` disables. Distinct from Playwright ``timeout=`` on assertions and from
    ``full_gate_timeout_s``: this names the stuck test+stage early so CI does
    not wait for the full-suite hard limit. Does not retry.
    """
    env = os.environ if environ is None else environ
    raw = env.get(TEST_WATCHDOG_ENV)
    if raw is None or raw == "":
        return TEST_WATCHDOG_TIMEOUT_S
    try:
        return max(0, int(raw))
    except ValueError:
        return TEST_WATCHDOG_TIMEOUT_S


def is_full_gate(tier: str, targeted: bool) -> bool:
    return tier == "full" and not targeted


def report_banner(tier: str, count: int, extra: str = "") -> str:
    label = TIER_LABELS.get(tier, tier)
    gate = "FULL REGRESSION GATE" if tier == "full" else "NOT a full E2E gate"
    parts = ["E2E tier=%s (%s)" % (tier, label), "tests=%d" % count, gate]
    if extra:
        parts.append(extra)
    return " | ".join(parts)
