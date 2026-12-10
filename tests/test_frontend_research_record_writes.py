"""Research Projects and Passages change in the browser only through the durable queue.

The page reads ``/api/projects`` and ``/api/passages`` routes, but every
change is a queued operation (``local-store.js``) that the sync runtime sends
to ``/api/sync/operations``. The rule that names the queue-owned routes is
``frontend-app/src/sync/queue-owned-writes.ts``. Both request transports
refuse a write to one of those routes before it is sent, whatever path helper
or default method built it: the Vue transport (``api/http.ts``) imports the
rule, and the classic request coordinator reads it from the built sync core.
The ESLint I/O owner rule (``scripts/ci/frontend_io_owners.mjs``) keeps every
other page module off ``fetch`` and ``XMLHttpRequest``. Behaviour:
``src/api/http.test.ts`` (queue-owned routes) and
``run_request_coordinator_selftest.js`` (testQueueOwnedWrites).
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RULE = ROOT / "frontend-app" / "src" / "sync" / "queue-owned-writes.ts"
SYNC_ENTRY = ROOT / "frontend-app" / "src" / "sync" / "reconcile-entry.ts"
HTTP = ROOT / "frontend-app" / "src" / "api" / "http.ts"
COORDINATOR = ROOT / "frontend" / "js" / "request-coordinator.js"
IO_OWNERS = ROOT / "scripts" / "ci" / "frontend_io_owners.mjs"

# Every page module that may call fetch or XMLHttpRequest itself, and why it
# cannot write a queue-owned route.
NETWORK_OWNERS = {
    "frontend/js/api.js": "literal client-error and backup URLs, pinned in test_frontend_request_coordinator.py",
    "frontend/js/request-coordinator.js": "refuses queue-owned writes",
    "frontend-app/src/api/http.ts": "refuses queue-owned writes",
    "frontend-app/src/features/setup/setup-service.ts": "first-run setup server, before the application runs",
    "frontend/sw.source.js": "the service worker answers page requests; it sends none of its own writes",
    "frontend-app/src/features/citations/engine.ts": "CSL asset reads",
    "frontend-app/src/features/create-forms/new-file/NewFileSource.vue": "YouTube oEmbed read",
}
_OWNER = re.compile(r"\{\s*file:\s*'([^']+)',\s*allow:\s*\[([^\]]*)\]")


def network_owners():
    owners = set()
    for file, allow in _OWNER.findall(IO_OWNERS.read_text(encoding="utf-8")):
        if "'fetch'" in allow or "'XMLHttpRequest'" in allow:
            owners.add(file)
    return owners


class ResearchRecordWriteTests(unittest.TestCase):
    def test_both_transports_apply_the_rule_before_sending(self):
        self.assertIn("export function queueOwnedWrite(", RULE.read_text(encoding="utf-8"))
        self.assertIn("queueOwnedWrite } from './queue-owned-writes'", SYNC_ENTRY.read_text(encoding="utf-8"))

        http = HTTP.read_text(encoding="utf-8")
        body = http[http.index("export async function prksApiRequest("):]
        self.assertLess(body.index("queueOwnedWrite(method, apiPath)"), body.index("await fetch("))

        coordinator = COORDINATOR.read_text(encoding="utf-8")
        self.assertIn("root.prksSyncReconcile", coordinator)
        self.assertIn("options.queueOwnedWrite || defaultQueueOwnedWrite", coordinator)
        mutation = coordinator[coordinator.index("if (mode === 'mutation') {"):]
        self.assertLess(mutation.index("queueOwnedWrite(method, parsed.pathname)"),
                        mutation.index("enqueueMutation("))

    def test_every_other_network_owner_is_reviewed(self):
        self.assertEqual(network_owners(), set(NETWORK_OWNERS))

    def test_the_owner_reader_sees_a_new_network_owner(self):
        text = IO_OWNERS.read_text(encoding="utf-8").replace(
            "export const IO_OWNERS = [",
            "export const IO_OWNERS = [\n  { file: 'frontend/js/project-state.js', allow: ['fetch'] },", 1)
        found = {file for file, allow in _OWNER.findall(text) if "'fetch'" in allow}
        self.assertIn("frontend/js/project-state.js", found)


if __name__ == "__main__":
    unittest.main()
