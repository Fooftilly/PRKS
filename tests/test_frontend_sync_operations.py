"""Every operation of the sync protocol reaches the server from the page and explains its refusals."""

from __future__ import annotations

import json
import re
import subprocess
import unittest
from pathlib import Path

from backend.sync import envelope, protocol

ROOT = Path(__file__).resolve().parents[1]
FRONTEND = ROOT / "frontend" / "js"
SYNCED_RECORDS = {
    "arguments", "concepts", "folders", "passages", "person-groups", "persons", "playlists", "positions", "projects",
    "roles", "tags"}
# The sign-out check, the refused-changes notice, new Passages, the pins of records that are not sent
# yet and the PDF catch-up count or list the queue itself.
QUEUE_READERS = [
    "frontend-app/src/api/account.ts",
    "frontend-app/src/features/passages/records.ts",
    "frontend-app/src/features/pins/pins.ts",
    "frontend-app/src/features/refused-changes/RefusedChangesNotice.vue",
    "frontend/js/components/works-pdf.js",
]
# How often each file asks for a connection. No operation covers these actions: aliases of a Tag, relationships and merges
# of People, bulk organize, publishers, saved views, new files with a PDF and
# the pages of a library, which its own server has.
NEED_A_CONNECTION = {
    "frontend-app/src/features/create-forms/NewFileForm.vue": 1,
    "frontend-app/src/features/create-forms/new-file/save.ts": 2,
    "frontend-app/src/features/publishers/intents.ts": 2,
    "frontend-app/src/features/saved-views/SavedViewForm.vue": 1,
    "frontend-app/src/features/saved-views/records.ts": 1,
    "frontend/js/api.js": 1,
    "frontend/js/components/people.js": 3,
    "frontend/js/components/tags.js": 2,
    "frontend/js/components/works-pdf.js": 1,
    "frontend/js/ui.js": 1,
}
ASKS_FOR_A_CONNECTION = re.compile(
    r"(?<!function )\b(?:prksOfflineGuardMutation|prksPersonMutationBlocked|offlineBlocked|offlineRefused)(?:\?\.)?\(")


def page_sources() -> list[Path]:
    """The scripts of the page, without the tests and the types generated from the API."""
    return [path for root in (FRONTEND, ROOT / "frontend-app" / "src") for path in sorted(root.rglob("*"))
            if path.suffix in {".js", ".ts", ".vue"} and ".test." not in path.name and "generated" not in path.parts]


def files_with(name: str) -> list[str]:
    return sorted(path.relative_to(ROOT).as_posix() for path in page_sources() if name in path.read_text(encoding="utf-8"))


def domain_words(source: str) -> set[str]:
    """The operations, revision refusals and cache reconcilers that JavaScript names outside its comments."""
    code = re.sub(r"/\*.*?\*/|//[^\n]*", "", source, flags=re.S)
    named = envelope.supported_operations() | {"REVISION_CONFLICT", "FUTURE_REVISION"}
    return {word for word in re.findall(r"[A-Z_]{4,}|prksOfflineReconcile", code) if word in named | {"prksOfflineReconcile"}}


_WITHOUT_OPERATION = {"tags": "/aliases", "persons": "/portrait"}


def direct_writes(source: str) -> list[str]:
    """The HTTP writes that change a record which only a sync operation may change."""
    writes = re.findall(
        r"""/api/([a-z-]+)((?:(?!/api/).){0,300}?)\bmethod: *['"](POST|PUT|PATCH|DELETE)['"]""", source, re.S)
    # A Tag alias has no operation: no cached page shows it. A portrait has none: an operation carries no file.
    return [f"{method} /api/{records}" for records, rest, method in writes
            if (records in SYNCED_RECORDS and _WITHOUT_OPERATION.get(records, "\0") not in rest.split(",")[0])
            or (records, method) == ("works", "PATCH")]


class SyncOperationTests(unittest.TestCase):
    def test_runtime_selftest(self) -> None:
        refusals = {operation: sorted(protocol.refusals(operation)) for operation in protocol.supported_operations()}
        result = subprocess.run(
            ["node", str(ROOT / "tests" / "browser" / "run_sync_operations_selftest.js"), json.dumps(refusals)],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("sync operation checks passed", result.stdout)

    def test_the_coordinator_names_no_operation(self) -> None:
        """It sends, claims and retires any operation. What an answer means belongs to the handler of its family."""
        source = (FRONTEND / "sync-runtime.js").read_text(encoding="utf-8")
        coordinator = source[: source.index("root.createPrksSyncRuntime = createRuntime;")]
        self.assertEqual(domain_words(coordinator), set())
        self.assertEqual(
            domain_words("""if (op.operation === 'ADD_WORK_TAG') x();  // CREATE_FOLDER waits
                if (data.code === 'REVISION_CONFLICT') root.prksOfflineReconcileWorkTag(data);"""),
            {"ADD_WORK_TAG", "REVISION_CONFLICT", "prksOfflineReconcile"})

    def test_no_page_code_writes_a_synced_record_over_http(self) -> None:
        """A direct write has no base revision, so it replaces a change of another device and fails offline."""
        for path in page_sources():
            with self.subTest(file=path.relative_to(ROOT)):
                self.assertEqual(direct_writes(path.read_text(encoding="utf-8")), [])
        self.assertEqual(direct_writes("""
            prksRequest('/api/concepts/' + id, { method: 'PATCH', body });
            prksRequest(`/api/works/${id}`, { method: "PATCH" }); prksRequest('/api/works', { method: 'POST' });
            prksRequest('/api/folders'); prksRequest('/api/tags/' + id + '/aliases', { method: 'POST' });
            fetch(`/api/persons`, {\n  method: "POST" }); prksRequest('/api/tags/' + id, { signal, method: 'DELETE' });"""),
            ["PATCH /api/concepts", "PATCH /api/works", "POST /api/persons", "DELETE /api/tags"])

    def test_components_do_not_read_the_queue_of_operations(self) -> None:
        """The state modules overlay waiting changes on the records. A component that reads the queue itself is a second opinion."""
        readers = set()
        for root in (FRONTEND / "components", ROOT / "frontend-app" / "src"):
            for path in root.rglob("*"):
                if path.suffix in {".js", ".ts", ".vue"} and ".test." not in path.name and "test-support" not in path.parts:
                    if re.search(r"\blistOperations\b", path.read_text(encoding="utf-8")):
                        readers.add(path.relative_to(ROOT).as_posix())
        self.assertEqual(sorted(readers), QUEUE_READERS)

    def test_only_the_coordinator_sends_operations(self) -> None:
        self.assertEqual(files_with("/api/sync/operations"), ["frontend/js/sync-runtime.js"])

    def test_only_the_store_queues_an_operation(self) -> None:
        """Its writer for each family joins, cancels and orders the changes. A bare enqueue leaves two for one value."""
        self.assertEqual(files_with("enqueueOperation"), ["frontend/js/local-store.js"])

    def test_no_new_action_needs_a_connection(self) -> None:
        """A change that goes through the queue works offline, so it never asks for a connection."""
        asks = {path.relative_to(ROOT).as_posix(): len(ASKS_FOR_A_CONNECTION.findall(path.read_text(encoding="utf-8")))
                for path in page_sources()}
        self.assertEqual({path: count for path, count in asks.items() if count}, NEED_A_CONNECTION)


if __name__ == "__main__":
    unittest.main()
