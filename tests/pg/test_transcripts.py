"""Transcripts of sound files (#2370): adding, replacing and deleting them, and their text in the search."""

from __future__ import annotations

from typing import Any, Optional
from unittest import mock

from backend.domain.dictionaries import library as dictionaries
from backend.domain.entity_ids import generate
from backend.domain.maintenance.overview import library_overview
from backend.domain.search import rebuild
from backend.domain.search import text as search_text
from backend.domain.works import recordings, transcripts
from tests.pg.facade_context import provision_actor
from tests.pg.test_recordings import RecordingTests

CUES = [{"at_ms": 1000, "end_ms": 2500, "text": "He first says twenty ships."},
        {"at_ms": 2500, "end_ms": None, "text": "Đorđe had\nthe list."}]


class TranscriptTests(RecordingTests):
    def put(self, cues: Any, name: Any = "talk.sr.srt", revision: Any = None, transcript: Optional[str] = None):
        return self.send("PUT", f"/api/assets/{self.asset}/transcripts/{transcript or generate('TR')}",
                         {"name": name, "cues": cues, "revision": revision})

    def kept(self, cues: Any, name: Any = "talk.sr.srt", revision: Any = None, transcript: Optional[str] = None) -> dict[str, Any]:
        transcript = transcript or generate("TR")
        kept = self.listed(transcript, self.ok(self.put(cues, name, revision, transcript)))
        assert kept is not None
        return kept

    @staticmethod
    def listed(transcript: str, recording: dict[str, Any]) -> Optional[dict[str, Any]]:
        return next((one for one in recording["transcripts"] if one["id"] == transcript), None)

    def remove(self, transcript: str, revision: int):
        return self.call("DELETE", f"/api/assets/{self.asset}/transcripts/{transcript}?revision={revision}",
                         cookies=self.cookies, epoch=self.library_epoch())

    def found(self, query: str) -> list[Any]:
        rows = self.ok(self.get(f"/api/search?q={query}&any=1"))
        return [(row["id"], [match["field"] for match in row["matches"]]) for row in rows]

    def test_a_transcript_is_added_replaced_and_deleted(self) -> None:
        first = self.kept(CUES)
        self.assertEqual((first["name"], first["revision"]), ("talk.sr.srt", 1))
        self.assertEqual(self.recording()["transcripts"], [first])
        url = f"/api/assets/{self.asset}/transcripts/{first['id']}"
        self.assertEqual(self.ok(self.get(url)), {**first, "cues": CUES})
        # The same request again, after its answer was lost.
        self.assertEqual(self.kept(CUES, transcript=first["id"]), first)
        second = self.kept([{"text": "New"}], "new.txt", 1, first["id"])
        self.assertEqual(self.ok(self.get(url)),
                         {"id": first["id"], "name": "new.txt", "revision": 2, "cues": [{"at_ms": None, "end_ms": None, "text": "New"}]})
        for stale in (self.put(CUES, revision=1, transcript=first["id"]), self.remove(first["id"], 1)):
            self.assertEqual((stale.status, stale.body["code"], self.listed(first["id"], stale.body["recording"])), (409, "TRANSCRIPT_CHANGED", second))
        other = self.kept(CUES, "talk.en.srt")
        self.assertEqual([one["id"] for one in self.recording()["transcripts"]], [first["id"], other["id"]])
        for _ in range(2):
            self.ok(self.remove(first["id"], 2))
        self.assertEqual(self.recording()["transcripts"], [other])
        self.refused(self.get(url), 404)
        gone = self.put(CUES, revision=2, transcript=first["id"])
        self.assertEqual((gone.status, self.listed(first["id"], gone.body["recording"])), (409, None))

    def test_a_late_request_never_makes_a_deleted_transcript_again(self) -> None:
        kept = self.kept(CUES)
        times = [self.recording()["changed"], self.ok(self.remove(kept["id"], 1))["changed"], self.recording()["changed"]]
        self.assertTrue(times[0] < times[1] == times[2], times)
        late = self.put(CUES, transcript=kept["id"])
        self.assertEqual((late.status, late.body["code"], late.body["recording"]["transcripts"]), (409, "TRANSCRIPT_CHANGED", []))
        self.assertEqual(self.recording()["transcripts"], [])

    def test_a_transcript_that_cannot_be_is_refused(self) -> None:
        for cues in (None, [], "text", [{"text": " "}], [{"text": "a\0b"}], [{"text": 5}], [{"text": "a", "at_ms": -1}],
                     [{"text": "a", "at_ms": 1.5}], [{"text": "a", "at_ms": True}], [{"text": "a", "at_ms": 5, "end_ms": 4}],
                     [{"text": "a", "at_ms": 5}, {"text": "b", "at_ms": 4}], [{"text": "a", "at_ms": 2**31}],
                     [{"text": "a"}] * (transcripts.CUES_MAX + 1), [{"text": "a" * (transcripts.TEXT_MAX + 1)}]):
            with self.subTest(cues=str(cues)[:60]):
                self.refused(self.put(cues), 400)
        for name in (None, "", " ", "a\nb", "x" * 256):
            with self.subTest(name=str(name)[:8]):
                self.refused(self.put(CUES, name), 400)
        for bad in (self.put(CUES, transcript="TR-1"), self.put(CUES, transcript=generate("MK")), self.put(CUES, revision=True)):
            self.refused(bad, 400)
        self.assertEqual(self.recording()["transcripts"], [])

    def test_a_file_has_a_limited_number_of_transcripts(self) -> None:
        for _ in range(transcripts.TRANSCRIPTS_MAX):
            self.kept([{"text": "One"}])
        full = self.put(CUES)
        self.assertEqual((full.status, full.body["code"]), (409, "TOO_MANY_TRANSCRIPTS"))

    def test_the_search_finds_what_is_said(self) -> None:
        kept = self.kept(CUES)
        other = self.kept([{"text": "Dvadeset brodova"}], "talk.hr.srt")
        self.run_jobs()
        for query in ("twenty", "%22twenty%20ships%22", "djordje%20had", "brodov"):
            with self.subTest(query=query):
                self.assertEqual(self.found(query), [(self.work, ["transcript"])])
        self.assertEqual(self.found("!pdf%20twenty"), [])
        self.kept([{"text": "Thirty ships"}], revision=1, transcript=kept["id"])
        self.run_jobs()
        self.assertEqual((self.found("twenty"), self.found("thirty")), ([], [(self.work, ["transcript"])]))
        for one, revision in ((kept, 2), (other, 1)):
            self.ok(self.remove(one["id"], revision))
        self.run_jobs()
        self.assertEqual((self.found("thirty"), self.sql("SELECT count(*) AS n FROM derived.asset_text")), ([], [{"n": 0}]))

    def test_a_text_that_the_index_cannot_hold_is_cut(self) -> None:
        words = " ".join(f"w{number:x}q{number * 7919:x}" for number in range(120_000))
        self.kept([{"text": words}])
        self.run_jobs()
        self.assertEqual(self.found("w0q0"), [(self.work, ["transcript"])])
        self.assertEqual(self.sql("SELECT truncated FROM derived.asset_text"), [{"truncated": True}])

    def test_a_rebuild_reads_the_transcripts_again(self) -> None:
        self.kept(CUES)
        self.run_jobs()
        self.sql("DELETE FROM derived.asset_text")
        self.ok(self.send("POST", "/api/works/reindex-pdf-text", {}))
        self.run_jobs()
        self.assertEqual(self.found("twenty"), [(self.work, ["transcript"])])

    def test_a_rebuild_repairs_a_row_that_a_lost_job_left(self) -> None:
        self.kept(CUES)
        self.run_jobs()
        for change in ("UPDATE prks.transcripts SET cues = '[{\"text\": \"Thirty ships\"}]'", "DELETE FROM prks.transcripts"):
            with self.subTest(change=change):
                self.sql(change)
                self.ok(self.send("POST", "/api/works/reindex-pdf-text", {}))
                self.run_jobs()
                self.assertEqual(self.found("twenty"), [])
                self.assertEqual(self.found("thirty"), [(self.work, ["transcript"])] if change[0] == "U" else [])
        self.assertEqual(self.sql("SELECT asset_id FROM derived.asset_text"), [])

    def test_each_transcript_is_a_text_of_its_own(self) -> None:
        self.kept([{"text": "This is the last inter-"}])
        self.kept([{"text": "national chapter one over-"}, {"text": "all is long"}], "b.srt")
        self.run_jobs()
        def check() -> None:
            for query in ("%22inter%20national%22", "%22last%20inter-national%22", "international"):
                self.assertEqual(self.found(query), [], query)
            for query in ("overall", "%22one%20overall%22"):
                self.assertEqual(self.found(query), [(self.work, ["transcript"])], query)
        check()
        # A rebuild that stops before its jobs run leaves the row as it was.
        self.ok(self.send("POST", "/api/works/reindex-pdf-text", {}))
        with mock.patch.object(search_text, "_index_transcripts", return_value=None):
            self.run_jobs()
        check()

    def test_a_long_transcript_leaves_room_for_the_others(self) -> None:
        self.assertEqual(search_text._share(["a" * 50, "b" * 3, "c" * 50], 25), ["a" * 10, "b" * 3, "c" * 10])
        self.assertEqual(search_text._share(["ab", "c"], 25), ["ab", "c"])
        words = " ".join(f"w{number:x}q{number * 7919:x}" for number in range(120_000))
        self.kept([{"text": words}])
        self.kept([{"text": "Dvadeset brodova"}], "b.srt")
        self.run_jobs()
        self.assertEqual(self.found("brodova"), [(self.work, ["transcript"])])

    def test_a_reader_reads_and_another_library_does_not(self) -> None:
        kept = self.kept(CUES)
        other = provision_actor(self.db, name="Other").context
        for run, refusal in (
                (lambda: transcripts.read(self.db, other, self.asset, kept["id"]), transcripts.NoSuchTranscript),
                (lambda: transcripts.put(self.db, other, self.asset, kept["id"], "a", [{"text": "b"}], 1), transcripts.NoSuchRecording),
                (lambda: transcripts.delete(self.db, other, self.asset, kept["id"], 1), transcripts.NoSuchRecording)):
            with self.assertRaises(refusal):
                run()
        self.user("Reader", library=self.lib, role="reader")
        self.cookies = self.session_cookie("Reader")
        self.assertEqual(self.ok(self.get(f"/api/assets/{self.asset}/transcripts/{kept['id']}"))["cues"], CUES)
        for refused in (self.put(CUES), self.put(CUES, "b", 1, kept["id"]), self.remove(kept["id"], 1)):
            self.refused(refused, 403)

    def test_the_index_of_another_library_is_not_touched(self) -> None:
        from backend.domain.identity.library_scope import Capability, library_command

        self.kept(CUES)
        self.run_jobs()
        other = provision_actor(self.db, name="Other").context
        index = lambda scope: search_text._index_transcripts(scope, self.asset, 10)
        self.assertIsNone(library_command(self.db, other, Capability.EDIT_LIBRARY, index))
        self.assertEqual(library_command(self.db, other, Capability.EDIT_LIBRARY,
                                         lambda scope: recordings.state(scope, self.asset)["transcripts"]), [])
        self.assertEqual(library_command(self.db, other, Capability.EDIT_LIBRARY,
                                         lambda scope: search_text.file_text_matches(scope, "twenty")), {})
        # The word is nowhere but in the recording, so a dictionary counts that file here and none there.
        self.assertEqual(self.ok(self.get("/api/dictionaries/word?text=twenty"))["files"], 1)
        self.assertEqual(dictionaries.looked_up(self.db, other, "twenty")["files"], 0)
        self.assertEqual(self.found("twenty"), [(self.work, ["transcript"])])
        # A rebuild of the other Library leaves a stale row here, and its overview tells no time from here.
        self.sql("UPDATE derived.asset_text SET text = 'stale'")
        library_command(self.db, other, Capability.EDIT_LIBRARY, lambda scope: rebuild.enqueue(scope, ("text",)))
        self.run_jobs()
        self.assertEqual(self.sql("SELECT text FROM derived.asset_text"), [{"text": "stale"}])
        self.sql("UPDATE prks.transcripts SET updated_at = '2100-01-01'")
        self.assertNotIn("2100", str(library_overview(self.db, other)["library"]["changed_at"]))


# The base class keeps its tests in its own module.
del RecordingTests
