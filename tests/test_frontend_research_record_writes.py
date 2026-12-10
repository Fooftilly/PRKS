"""Research Projects and Passages change in the browser only through the durable queue.

The page reads ``/api/projects`` and ``/api/passages`` routes, but every
change is a queued operation (``local-store.js``) that the sync runtime sends
to ``/api/sync/operations``. A direct POST, PATCH, PUT or DELETE to a Project
or Passage route would be a second write path beside the queue.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCES = (ROOT / "frontend" / "js", ROOT / "frontend-app" / "src")

ROUTE = re.compile(r"""/api/(?:projects|passages)\b|/api/works/[^'"`]*/passages\b""")
MUTATION = re.compile(r"""\bmethod\s*:\s*['"`](?:POST|PATCH|PUT|DELETE)['"`]|\.(?:POST|PATCH|PUT|DELETE)\(""")
# A request literal and its options sit within a few lines of each other.
WINDOW = 6


def production_sources():
    for base in SOURCES:
        for pattern in ("*.js", "*.ts", "*.vue"):
            for path in base.rglob(pattern):
                if (".test." in path.name or "test-support" in path.parts or "generated" in path.parts
                        or path.name.endswith(".d.ts")):
                    continue
                yield path


def direct_writes(text):
    """Lines that name a Project or Passage route with a mutating method nearby."""
    lines = text.splitlines()
    found = []
    for index, line in enumerate(lines):
        if ROUTE.search(line) and MUTATION.search("\n".join(lines[index:index + WINDOW])):
            found.append(index + 1)
    return found


class ResearchRecordWriteTests(unittest.TestCase):
    def test_no_page_module_writes_a_project_or_passage_route(self):
        for path in production_sources():
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                self.assertEqual(direct_writes(path.read_text(encoding="utf-8")), [])

    def test_the_guard_sees_a_direct_write(self):
        for write in (
            "await prksRequest('/api/projects/' + id, {\n    method: 'PATCH',\n    body: json,\n});",
            "client.POST('/api/passages', { body })",
            "fetch(`/api/works/${id}/passages`, { method: \"POST\" })",
        ):
            with self.subTest(write=write):
                self.assertEqual(direct_writes(write), [1])
        read = "await root.prksRequest('/api/projects/' + encodeURIComponent(projectId), { method: 'GET' });"
        self.assertEqual(direct_writes(read), [])


if __name__ == "__main__":
    unittest.main()
