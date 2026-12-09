"""The page's offline runtime owns the disposable cache.

A store made per read opens an IndexedDB connection that stays open for the
page's life, and its reads skip the runtime's merge-repair and eligibility
checks. Reads go through ``prksOfflinePeekEntity``, ``prksOfflinePeekList`` and the
runtime instead.

Only the runtime writes or deletes cached values. The page reaches it through
semantic commands: a server answer with its read mark, a change after a
mutation, an ACK reconcile. A raw write or deletion would skip the fences that
order cache writes against reads, so the runtime publishes none, and no other
module calls the store's writers. The edit-base pins are written through
``prksOfflineCacheEditBase`` and ``prksOfflineCacheOrderBase``, which apply the
shared merge rule; the page has no generic merge write.
"""
import re
import unittest
from pathlib import Path

FRONTEND = Path(__file__).resolve().parents[1] / "frontend"
FRONTEND_JS = FRONTEND / "js"
OWNERS = {"offline-store.js", "offline-runtime.js"}
RUNTIME = FRONTEND_JS / "offline-runtime.js"

PAGE_SURFACE = "const production = createPrksOfflineRuntime("
RAW_CACHE_WRITERS = frozenset(
    {"cacheEntity", "cacheEntityIfCurrent", "invalidateEntity", "invalidateList", "mergeEntity"})
STORE_WRITE = re.compile(
    r"\.(?:putEntity|putList|updateEntity|deleteEntity|deleteList|deleteEntitiesByKind|clearAll)\s*\(")
COMMENT = re.compile(r"(?:^|(?<=\s))/\*.*?\*/|^\s*//.*$", re.DOTALL | re.MULTILINE)


def published_raw_writers(runtime_source):
    """Raw cache writers of the runtime instance that the page surface reaches."""
    surface = runtime_source[runtime_source.index(PAGE_SURFACE):]
    return sorted(set(re.findall(r"\bproduction\.(\w+)\b", surface)) & RAW_CACHE_WRITERS)


def store_writes(source):
    """Calls of an offline store writer in one module."""
    return [match.group(0) for match in STORE_WRITE.finditer(COMMENT.sub("", source))]


class OfflineStoreOwnerTests(unittest.TestCase):
    def test_only_the_runtime_makes_an_offline_store(self):
        makers = set()
        for path in FRONTEND_JS.rglob("*.js"):
            if re.search(r"\bcreatePrksOfflineStore\s*\(", path.read_text(encoding="utf-8")):
                makers.add(path.relative_to(FRONTEND_JS).as_posix())
        self.assertEqual(makers - OWNERS, set())

    def test_the_page_reaches_no_raw_cache_writer(self):
        self.assertEqual(published_raw_writers(RUNTIME.read_text(encoding="utf-8")), [])

    def test_every_runtime_put_goes_through_the_absence_gate(self):
        """Only the two gated writers put into the store: a server answer read
        before a 404 is refused there, and a patch of a copy read before it
        drops that copy, so no caller can bypass either rule."""
        source = RUNTIME.read_text(encoding="utf-8")
        self.assertEqual(sorted(put_sites(source)), sorted(PUT_WRITERS))
        for name in PUT_WRITERS:
            body = source[source.index("function " + name + "("):]
            gate = body.index("writeAfterAbsence(")
            self.assertIn("dropOverAbsence(", body[gate:gate + 300], name)

    def test_only_the_owners_call_store_writers(self):
        writers = {}
        for path in FRONTEND.rglob("*.js"):
            relative = path.relative_to(FRONTEND).as_posix()
            if relative.startswith("vendor/") or path.parent == FRONTEND_JS and path.name in OWNERS:
                continue
            found = store_writes(path.read_text(encoding="utf-8"))
            if found:
                writers[relative] = found
        self.assertEqual(writers, {})


PUT_WRITERS = {"cacheEntityIfCurrent": ".putEntity(", "cacheListForDomain": ".putList("}


def put_sites(runtime_source):
    """Names of the runtime functions that call the store's putEntity or putList."""
    source = runtime_source
    sites = []
    for match in re.finditer(r"\bstore\.(?:putEntity|putList)\(", source):
        names = re.findall(r"function\s+(\w+)\s*\(", source[:match.start()])
        sites.append(names[-1] if names else None)
    return sites


class OfflineStoreOwnerCheckTests(unittest.TestCase):
    """The checks above find the writes they exist to refuse."""

    def test_a_published_raw_deletion_is_found(self):
        source = (
            PAGE_SURFACE + "{});\n"
            "function prksOfflineDropEntity(kind, id) { return production.invalidateEntity(kind, id); }\n"
            "Object.assign(root, { prksOfflineCacheList: production.cacheEntityIfCurrent });\n"
        )
        self.assertEqual(published_raw_writers(source), ["cacheEntityIfCurrent", "invalidateEntity"])

    def test_a_published_generic_merge_is_found(self):
        source = (
            PAGE_SURFACE + "{});\n"
            "function prksOfflineMergeEntity(k, i, m, s) { return production.mergeEntity(k, i, m, s); }\n"
        )
        self.assertEqual(published_raw_writers(source), ["mergeEntity"])

    def test_a_put_outside_the_gated_writers_is_found(self):
        source = "function patchSomething(kind, id) { return store.putEntity(kind, id, 1); }"
        self.assertEqual(put_sites(source), ["patchSomething"])

    def test_semantic_commands_pass(self):
        source = (
            PAGE_SURFACE + "{});\n"
            "function prksOfflineCacheServerEntity(k, i, v, m) { return production.cacheServerEntity(k, i, v, m); }\n"
            "function prksOfflineMarkEntityChanged(k, i) { return production.markEntityChanged(k, i); }\n"
            "function prksOfflineCacheEditBase(k, i, r) { return production.cacheEditBase(k, i, r); }\n"
        )
        self.assertEqual(published_raw_writers(source), [])

    def test_a_reader_dropping_a_cached_copy_is_found(self):
        reader = ("/* store.clearAll() would drop every copy. */\n"
                  "const path = '/api/*'; if (!shape(value)) await store.deleteEntity('concept', id);\n"
                  "root.cache.putList(key, rows); // */")
        self.assertEqual(store_writes(reader), [".deleteEntity(", ".putList("])


if __name__ == "__main__":
    unittest.main()
