"""Dictionaries on PostgreSQL (#2349): the download job, the lookup, and one copy for several Libraries."""

from __future__ import annotations

import gzip
import json
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, Callable, Optional
from unittest import mock

import psycopg

from backend.domain.dictionaries import library, load
from backend.domain.identity.authorization import AccessRefused
from backend.domain.works import work_commands
from backend.jobs import queue
from backend.jobs.handlers import REGISTRY
from backend.jobs.runner import Outcome, run_job
from backend.runtime import outbound
from tests import works_fixtures
from tests.pg.jobs_fixtures import LEASE
from tests.pg.test_works_mutations import MutationTestCase

Row = dict[str, Any]


def entry(word: str, pos: str, *glosses: str, forms: tuple[str, ...] = (), code: str = "en", **more: Any) -> Row:
    return {"word": word, "pos": pos, "lang_code": code, "senses": [{"glosses": [gloss]} for gloss in glosses],
            "forms": [{"form": form, "source": "declension"} for form in forms], **more}


def form_of(word: str, lemma: str, pos: str = "verb", code: str = "en") -> Row:
    return {"word": word, "pos": pos, "lang_code": code,
            "senses": [{"glosses": [f"form of {lemma}"], "form_of": [{"word": lemma}]}]}


ENGLISH = [
    form_of("existeth", "exist"),
    form_of("causes", "cause", "noun"),
    entry("cause", "noun", "The source of an event.", forms=("causes",), sounds=[{"ipa": "/kɔːz/"}],
          translations=[{"code": "sh", "word": "ùzrok"}]),
    entry("cause", "verb", "To set off an event."),
    entry("exist", "verb", "To be."),
    entry("causal", "adj", "Of a cause."),
]
SERBO_CROATIAN = [
    entry("uzrok", "noun", "cause, reason", code="sh", forms=("uzroka", "uzrocima")),
    entry("узрок", "noun", "cause, reason", code="sh", forms=("узрока", "узроцима")),
    entry("uzročan", "adj", "causal", code="sh"),
    entry("povod", "noun", "motive; cause", code="sh"),
    entry("kuća", "noun", "house", code="sh"),
    entry("kuca", "noun", "doggy", code="sh"),
]


class Answer:
    def __init__(self, data: bytes) -> None:
        self.data, self.position, self.length = data, 0, len(data)
        self.modified = "Fri, 30 Oct 2026 23:09:26 GMT"
        self.before_read: Callable[[], None] = lambda: None

    def read(self, size: int = -1) -> bytes:
        self.before_read()
        piece = self.data[self.position:self.position + 200]
        self.position += len(piece)
        return piece


class DictionaryTestCase(MutationTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.files: dict[str, Any] = {}
        self.asked: list[str] = []
        self.serve("en", ENGLISH)
        self.serve("sh", SERBO_CROATIAN)
        patcher = mock.patch.object(outbound, "opened", self.opened)
        patcher.start()
        self.addCleanup(patcher.stop)

    def serve(self, language: str, rows: list[Row]) -> Answer:
        answer = Answer(gzip.compress("\n".join(json.dumps(row) for row in rows).encode()))
        self.files[language] = answer
        return answer

    @contextmanager
    def opened(self, service: outbound.Service, url: str) -> Iterator[Optional[Answer]]:
        self.assertIs(service, load.DICTIONARIES)
        self.asked.append(url)
        found = self.files["en" if "English" in url else "sh"]
        if isinstance(found, BaseException):
            raise found
        yield found

    def run_jobs(self) -> list[Outcome]:
        outcomes = []
        while (job := queue.claim(self.db, "test-worker", lease=LEASE)) is not None:
            outcomes.append(run_job(self.db, job, registry=REGISTRY, lease=LEASE))
        return outcomes

    def state(self, language: str, ctx: Any = None) -> dict[str, Any]:
        return next(row for row in library.listed(self.db, ctx or self.ctx) if row["language"] == language)

    def install(self, *languages: str) -> None:
        for language in languages:
            library.added(self.db, self.ctx, language)
        self.run_jobs()

    def look_up(self, text: str, ctx: Any = None, *, work: str = "", app: str = "") -> dict[str, Any]:
        return library.looked_up(self.db, ctx or self.ctx, text, work_id=work, app_language=app)

    def words(self, text: str) -> list[tuple[str, str]]:
        return [(found["word"], found["kind"]) for found in self.look_up(text)["entries"]]

    def stored(self, language: str) -> int:
        return int(self.sql("SELECT count(*) AS n FROM prks.dictionary_entries WHERE language = %s", (language,))[0]["n"])


class LookUpTests(DictionaryTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve("en", [*ENGLISH, entry("most", "adv", "In the greatest degree.")])
        self.serve("sh", [*SERBO_CROATIAN, entry("most", "noun", "bridge", code="sh")])
        self.install("en", "sh")

    def test_a_word_is_found_by_its_forms_in_both_scripts_and_without_accents(self) -> None:
        for text, words in {
            "Causes": [("cause", "noun")], "existeth": [("exist", "verb")], "uzrocima": [("uzrok", "noun")],
            "узрока": [("узрок", "noun")], "UZROKA,": [("uzrok", "noun")],
            "uzrocan": [("uzročan", "adjective")],
        }.items():
            with self.subTest(text=text):
                self.assertEqual(self.words(text), words)

    def test_a_form_of_the_verb_finds_the_verb_although_the_noun_lists_it(self) -> None:
        self.serve("en", [*ENGLISH, form_of("causes", "cause", "verb")])
        library.removed(self.db, self.ctx, "en")
        self.install("en")
        self.assertEqual(self.words("causes"), [("cause", "verb"), ("cause", "noun")])

    def test_a_form_finds_its_word_only_as_the_same_part_of_speech(self) -> None:
        self.serve("en", [
            entry("go", "noun", "A board game."), entry("go", "verb", "To move."), form_of("went", "go", "verb"),
            entry("fast", "adj", "Quick."), form_of("fasts", "fast", "noun")])
        library.removed(self.db, self.ctx, "en")
        self.install("en")
        self.assertEqual(self.words("went"), [("go", "verb")])
        self.assertEqual(self.words("fasts"), [("fast", "adjective")])

    def test_the_word_as_it_is_written_comes_first(self) -> None:
        self.assertEqual(self.words("kuća")[0], ("kuća", "noun"))
        self.assertEqual(self.words("kuca")[0], ("kuca", "noun"))

    def test_an_english_word_has_the_words_that_mean_it(self) -> None:
        noun, verb = self.look_up("cause", app="sr")["entries"]
        self.assertEqual((noun["sound"], noun["senses"]), ("/kɔːz/", ["The source of an event."]))
        self.assertEqual(noun["translations"], ["uzrok", "povod"])
        self.assertEqual(verb["translations"], [])
        self.assertEqual(self.look_up("causal", app="sr")["entries"][0]["translations"], ["uzročan"])
        for app in ("", "en", "de"):
            self.assertEqual([entry["translations"] for entry in self.look_up("cause", app=app)["entries"]], [[], []], app)

    def test_the_language_of_the_file_comes_first_then_the_spelling_then_the_language_of_the_app(self) -> None:
        def first(text: str, ctx: Any = None, *, work: str = "", app: str = "") -> str:
            return self.look_up(text, ctx, work=work, app=app)["entries"][0]["language"]

        work = works_fixtures.add_work(self.db, self.ctx, self.storage, "On most")
        self.assertEqual((first("most", app="en"), first("most", app="hr")), ("en", "sh"))
        self.assertEqual(first("môst", app="en"), "en")
        for language, expected in (("bs", "sh"), ("en", "en"), ("de", "en")):
            work_commands.update_metadata(self.db, self.ctx, work, {"language": language})
            self.assertEqual(first("most", app="en", work=work), expected, language)
        work_commands.update_metadata(self.db, self.ctx, work, {"language": "sr"})
        with psycopg.connect(self.harness.fixture_conninfo(self.database_name)) as conn:
            conn.execute("ALTER TABLE prks.works DISABLE ROW LEVEL SECURITY")
            conn.execute("ALTER TABLE prks.manifestations DISABLE ROW LEVEL SECURITY")
        other = self.other_actor().context
        for language in ("en", "sh"):
            library.added(self.db, other, language)
        self.assertEqual(first("most", app="en", work=work, ctx=other), "en")

    def test_without_an_entry_the_nearest_words_are_named(self) -> None:
        found = self.look_up("uzročnog")
        self.assertEqual((found["entries"], found["nearest"]), ([], [{"language": "sh", "word": "uzročan"}]))
        self.assertEqual(self.look_up("zzzzzz")["nearest"], [])

    def test_the_files_with_the_word_are_counted_in_this_library_only(self) -> None:
        works_fixtures.add_work(self.db, self.ctx, self.storage, "Cause and effect")
        self.assertEqual(self.look_up("cause")["files"], 1)
        other = self.other_actor()
        found = self.look_up("cause", other.context)
        self.assertEqual((found["files"], found["entries"], found["dictionaries"]), (0, [], []))


class DownloadTests(DictionaryTestCase):
    def test_a_download_is_queued_and_its_entries_show_when_it_is_whole(self) -> None:
        self.assertEqual(self.state("sh")["state"], "available")
        self.assertEqual({row["state"] for row in library.added(self.db, self.ctx, "sh")}, {"available", "loading"})
        seen: list[Any] = []
        self.files["sh"].before_read = lambda: seen.append((self.state("sh")["state"], self.words("uzrok")))
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual({(state, tuple(words)) for state, words in seen}, {("loading", ())})
        ready = self.state("sh")
        self.assertEqual((ready["state"], ready["entries"], ready["published"], ready["error"]),
                         ("ready", len(SERBO_CROATIAN), "2026-10-30", None))
        self.assertEqual(self.asked, ["https://kaikki.org/dictionary/Serbo-Croatian/"
                                      "kaikki.org-dictionary-SerboCroatian.jsonl.gz"])
        library.added(self.db, self.ctx, "sh")
        self.assertEqual(self.run_jobs(), [], "a dictionary that is there is not downloaded again")

    def test_a_form_that_its_word_lists_takes_no_row(self) -> None:
        self.install("en")
        rows = self.sql("SELECT word FROM prks.dictionary_entries WHERE cardinality(senses) = 0")
        self.assertEqual([row["word"] for row in rows], ["existeth"])

    def test_a_form_of_two_words_finds_the_word_that_does_not_list_it(self) -> None:
        axes = form_of("axes", "axe", "noun")
        axes["senses"][0]["form_of"].append({"word": "axis"})
        self.serve("en", [axes, entry("axe", "noun", "A tool that cuts wood.", forms=("axes",)),
                          entry("axis", "noun", "A line to measure from.")])
        self.install("en")
        self.assertEqual(sorted(self.words("axes")), [("axe", "noun"), ("axis", "noun")])

    def test_a_failure_says_why_and_a_second_try_starts_again(self) -> None:
        for failure, error in ((OSError("no route"), "unreachable"), (None, "broken")):
            with self.subTest(error=error):
                self.files["sh"] = failure if failure else Answer(b"<html>not a dictionary</html>")
                self.install("sh")
                self.assertEqual((self.state("sh")["state"], self.state("sh")["error"], self.stored("sh")),
                                 ("failed", error, 0))
        self.serve("sh", SERBO_CROATIAN)
        self.install("sh")
        self.assertEqual((self.state("sh")["state"], self.state("sh")["error"]), ("ready", None))

    def test_a_download_that_breaks_off_leaves_nothing(self) -> None:
        answer = self.serve("sh", SERBO_CROATIAN)

        def cut() -> None:
            if answer.position:
                raise OSError("cut off")

        answer.before_read = cut
        with mock.patch.object(load, "BATCH", 1):
            self.install("sh")
        self.assertEqual((self.state("sh")["state"], self.stored("sh")), ("failed", 0))

    def test_a_run_after_a_crash_repeats_nothing(self) -> None:
        library.added(self.db, self.ctx, "sh")
        self.sql("""INSERT INTO prks.dictionary_entries (language, position, word, head, kind, senses, translations,
                    meanings, lemmas, keys) VALUES ('sh', 1, 'uzrok', 'uzrok', 'noun', '{x}', '{}', '{}', '{}', '{uzrok}')""")
        self.run_jobs()
        self.assertEqual(self.stored("sh"), len(SERBO_CROATIAN))

    def test_a_job_that_is_gone_can_be_started_again(self) -> None:
        library.added(self.db, self.ctx, "sh")
        self.sql("DELETE FROM prks.jobs")
        self.assertEqual((self.state("sh")["state"], self.state("sh")["error"]), ("failed", "stopped"))
        self.install("sh")
        self.assertEqual(self.state("sh")["state"], "ready")


class RemoveTests(DictionaryTestCase):
    def test_a_removed_dictionary_gives_its_space_back(self) -> None:
        self.install("en", "sh")
        library.removed(self.db, self.ctx, "sh")
        self.assertEqual((self.state("sh")["state"], self.stored("sh"), self.stored("en") > 0), ("available", 0, True))
        library.removed(self.db, self.ctx, "sh")

    def test_a_removal_ends_the_download(self) -> None:
        library.added(self.db, self.ctx, "sh")
        self.files["sh"].before_read = lambda: library.removed(self.db, self.ctx, "sh")
        self.assertEqual(self.run_jobs(), [Outcome.SUCCEEDED])
        self.assertEqual((self.state("sh")["state"], self.stored("sh")), ("available", 0))

    def test_one_copy_serves_two_libraries_until_the_last_removes_it(self) -> None:
        self.install("sh")
        other = self.other_actor().context
        self.assertEqual(self.state("sh", other)["state"], "available")
        library.added(self.db, other, "sh")
        self.assertEqual((self.state("sh", other)["state"], len(self.asked)), ("ready", 1))
        self.assertEqual(self.state("sh")["state"], "ready")
        library.removed(self.db, self.ctx, "sh")
        self.assertEqual((self.state("sh")["state"], self.look_up("uzrok")["entries"]), ("available", []))
        self.assertEqual(self.look_up("uzrok", other)["entries"][0]["word"], "uzrok")
        library.removed(self.db, other, "sh")
        self.assertEqual(self.stored("sh"), 0)

    def test_only_the_owner_adds_and_removes(self) -> None:
        self.install("sh")
        for role in ("editor", "reader"):
            member = self.member_context(role)
            for change in (library.added, library.removed):
                with self.subTest(role=role, change=change.__name__), self.assertRaises(AccessRefused):
                    change(self.db, member, "sh")
            self.assertEqual(self.look_up("uzrok", member)["entries"][0]["word"], "uzrok")

    def test_an_unknown_language_is_refused(self) -> None:
        for change in (library.added, library.removed):
            with self.assertRaises(library.DictionaryRefused):
                change(self.db, self.ctx, "xx")
