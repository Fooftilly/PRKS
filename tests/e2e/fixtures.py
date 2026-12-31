"""Deterministic library seed for real-app E2E. Uses public PRKS domain methods."""
from __future__ import annotations

import os
import shutil
from contextlib import contextmanager
from pathlib import Path

from backend.storage.config import StorageConfig
from tests.acting_context import current_context

REPO = Path(__file__).resolve().parents[2]
MINIMAL_PDF = REPO / "tests" / "browser" / "assets" / "minimal.pdf"
OUTLINE_PDF = REPO / "tests" / "browser" / "assets" / "outline.pdf"

WORK_A_TITLE = "E2E Research Work"
WORK_B_TITLE = "E2E Related Work"
PERSON_FIRST = "E2E"
PERSON_LAST = "Author"
PERSON_DISPLAY = "E2E Author"
PDF_NAME = "e2e-research.pdf"


# The PostgreSQL Library a seed writes to, bound by ``seeding_into`` for one
# seed (tests/e2e/postgres_identity.py).
_POSTGRES_LIBRARY = None


@contextmanager
def seeding_into(library):
    """Run the seeds inside this block against ``library`` (a bound :class:`backend.library.PostgresLibrary`)."""
    global _POSTGRES_LIBRARY
    previous, _POSTGRES_LIBRARY = _POSTGRES_LIBRARY, library
    try:
        yield
    finally:
        _POSTGRES_LIBRARY = previous


def open_library(cfg: StorageConfig):
    """The Library a seed writes: the PostgreSQL handle ``seeding_into`` bound.

    ``cfg`` names the seed's storage root; the handle already serves it. A
    seed run outside ``seeding_into`` has no Library and is refused.
    """
    if _POSTGRES_LIBRARY is None:
        raise RuntimeError("E2E seeds run inside seeding_into(library)")
    return _POSTGRES_LIBRARY


def _sync_research(cfg: StorageConfig, work_id: str, notes: str, db) -> None:
    """Index a seeded Research Note before any test reads it.

    The note save queued ``research.reindex_work``, which the server's
    worker runs at some point after start; a test that opened the Research Graph or a mention count
    before then saw no mentions (a Work is a graph node only through them).
    So the seed runs that job's transaction itself, as the Library's owner:
    the Library a test opens already holds the note's mentions, and the
    queued job later rebuilds the same rows.
    """
    from backend.domain.identity.authorization import Capability
    from backend.domain.identity.library_scope import library_command
    from backend.domain.research import reindex
    from tests.acting_context import current_context

    library_command(db.database, current_context(), Capability.EDIT_LIBRARY,
                    lambda scope: reindex.reindex_work(scope, work_id))


def _managed_pdf(cfg: StorageConfig, name: str) -> str:
    """Copy the fixture PDF into the root as ``name``; the Work's create adopts it."""
    shutil.copy2(str(MINIMAL_PDF), os.path.join(cfg.pdfs_dir, name))
    return "/api/pdfs/%s" % name


def seed_library(storage_root: str, *, prepare_related_pdf=None) -> dict:
    """Create Works, a managed PDF, and an Author role. Returns generated IDs.

    ``prepare_related_pdf(path)`` changes Work B's PDF before any Work names
    it: on PostgreSQL the Work's create adopts the bytes as an immutable
    Asset, so they must be final by then.
    """
    from tests import works_fixtures
    from backend.domain.research import note_commands
    from backend.domain.works import work_commands
    from backend.domain.people import role_commands
    from tests import people_fixtures
    if not MINIMAL_PDF.is_file():
        raise RuntimeError("missing fixture PDF: %s" % MINIMAL_PDF)
    cfg = StorageConfig.for_testing(storage_root)
    os.makedirs(cfg.pdfs_dir, exist_ok=True)
    os.makedirs(cfg.thumbs_dir, exist_ok=True)
    dest_pdf = os.path.join(cfg.pdfs_dir, PDF_NAME)
    shutil.copy2(str(MINIMAL_PDF), dest_pdf)
    dest_pdf_b = os.path.join(cfg.pdfs_dir, "e2e-related.pdf")
    shutil.copy2(str(MINIMAL_PDF), dest_pdf_b)
    if prepare_related_pdf is not None:
        prepare_related_pdf(dest_pdf_b)
    db = open_library(cfg)
    work_a = works_fixtures.add_work(db.database, current_context(), db.storage, WORK_A_TITLE, status="In Progress", text_content="Initial research notes.", file_path="/api/pdfs/%s" % PDF_NAME, doc_type="book")
    work_b = works_fixtures.add_work(db.database, current_context(), db.storage, WORK_B_TITLE, status="Not Started", text_content="Related notes.", file_path="/api/pdfs/e2e-related.pdf", doc_type="article")
    person_id = people_fixtures.add_person(db.database, current_context(), PERSON_FIRST, PERSON_LAST, about="E2E fixture author used for People profile and graph focus.", link_wikipedia="https://example.com/wiki/e2e-author", birth_date="1903", death_date="1969")
    role_commands.add(db.database, current_context(), person_id, work_a, "Author")
    # Work nodes appear in the graph via explicit note markup / argument sources.
    seed_notes = "Initial research notes.\n\n[[concept:E2E Fixture Concept]]"
    note_commands.save(db.database, current_context(), work_a, seed_notes)
    _sync_research(cfg, work_a, seed_notes, db)
    # Each managed PDF's create queued its text.extract job, which the
    # server's embedded worker runs (backend/domain/search/text.py).
    def content_url(work_id: str) -> str:
        detail = work_commands.detail(db.database, current_context(), work_id)
        assert detail is not None
        return str(detail["file_path"])

    return {
        "work_a": work_a,
        "work_b": work_b,
        "person": person_id,
        "pdf_name": PDF_NAME,
        # Each Work's PDF URL: its Asset content route and version (#1427).
        "pdf_path": content_url(work_a),
        "pdf_b_path": content_url(work_b),
        "work_a_title": WORK_A_TITLE,
        "work_b_title": WORK_B_TITLE,
        "person_display": PERSON_DISPLAY,
    }


PEOPLE_WORK_TITLE = "E2E People Work"
PEOPLE_CREDITED_TITLE = "E2E Credited Work"
PEOPLE_EDITOR_TITLE = "E2E Editor Fallback Work"
JANE_DISPLAY = "Jane Doe"
ED_DISPLAY = "Ed Smith"


def seed_work_people_library(storage_root: str) -> dict:
    """Three Works chosen for the credit precedence rule, plus two Persons.

    Each Work isolates one branch of `Authors -> author_text -> Editor`, so a
    test about one branch cannot pass because another happened to supply the
    same string.
    """
    from tests import works_fixtures
    from tests import people_fixtures
    ids = seed_library(storage_root)
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    jane = people_fixtures.add_person(db.database, current_context(), "Jane", "Doe")
    ed = people_fixtures.add_person(db.database, current_context(), "Ed", "Smith")

    # No linked Author: `author_text` is what the credit shows today.
    people_work = works_fixtures.add_work(db.database, current_context(), db.storage, PEOPLE_WORK_TITLE, file_path=_managed_pdf(cfg, "e2e-people.pdf"), author_text="Text Author", doc_type="article")
    # A linked Author AND `author_text`, so removing the Author must reveal it.
    credited = works_fixtures.add_work(db.database, current_context(), db.storage, PEOPLE_CREDITED_TITLE, file_path=_managed_pdf(cfg, "e2e-credited.pdf"), author_text="Text Author", doc_type="article")
    people_fixtures.insert_initial_role(db.database, current_context(), credited, jane, "Author", order_index=0)
    # An Author and an Editor with NO `author_text`, so removing the Author
    # must fall through to the Editor rather than to an empty credit.
    editor_work = works_fixtures.add_work(db.database, current_context(), db.storage, PEOPLE_EDITOR_TITLE, file_path=_managed_pdf(cfg, "e2e-editor.pdf"), doc_type="article")
    people_fixtures.insert_initial_role(db.database, current_context(), editor_work, jane, "Author", order_index=0)
    people_fixtures.insert_initial_role(db.database, current_context(), editor_work, ed, "Editor", order_index=1)

    ids.update({
        "jane": jane, "ed": ed, "people_work": people_work,
        "credited_work": credited, "editor_work": editor_work,
    })
    return ids


def seed_person_profile_draft_library(storage_root: str) -> dict:
    """Two independently editable Persons and four deterministic Groups."""
    from backend.domain.people import group_commands
    from tests import people_fixtures
    ids = seed_library(storage_root)
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    person_a = people_fixtures.add_person(db.database, current_context(), "Ada", "Alpha", aliases="A. Alpha", about="Saved biography A", birth_date="1972-03-12")
    person_b = people_fixtures.add_person(db.database, current_context(), "Bea", "Beta", aliases="B. Beta", about="Saved biography B", birth_date="1980")
    group_alpha = group_commands.create(db.database, current_context(), "Group Alpha")
    group_beta = group_commands.create(db.database, current_context(), "Group Beta")
    group_gamma = group_commands.create(db.database, current_context(), "Group Gamma")
    group_delta = group_commands.create(db.database, current_context(), "Group Delta")
    group_commands.add_member(db.database, current_context(), group_alpha, person_a)
    group_commands.add_member(db.database, current_context(), group_beta, person_b)
    ids.update(
        {
            "person_a": person_a,
            "person_b": person_b,
            "group_alpha": group_alpha,
            "group_beta": group_beta,
            "group_gamma": group_gamma,
            "group_delta": group_delta,
        }
    )
    return ids


GRAPH_CONCEPT_A = "Culture"
GRAPH_CONCEPT_B = "Philosophy"
GRAPH_UNRELATED_POSITION = "Unrelated Position"
GRAPH_UNRELATED_ARGUMENT = "Unrelated Argument"
GRAPH_SOURCED_ARGUMENT = "Sourced Argument"


IMPORTED_HIGHLIGHT_COMMENT = "Imported highlight comment"


def _add_imported_highlight(pdf_path: str) -> None:
    """Write a highlight made "elsewhere" into the PDF's bytes."""
    import pymupdf

    doc = pymupdf.open(pdf_path)
    try:
        page = doc[0]
        quads = page.search_for("Hello page one", quads=True)
        if not quads:
            raise RuntimeError("fixture text missing from minimal.pdf")
        annot = page.add_highlight_annot(quads)
        annot.set_info(content=IMPORTED_HIGHLIGHT_COMMENT)
        annot.update()
        doc.saveIncr()
    finally:
        doc.close()


def seed_marked_library(storage_root: str) -> dict:
    """The default library with three highlights in Work A and both Works in one Folder."""
    import json

    import pymupdf

    from backend.domain.annotations import annotation_commands
    from backend.domain.organization import folder_commands
    from backend.domain.projects import commands as project_commands
    from backend.domain.research import argument_commands, concept_commands
    from tests.request_keys import test_key

    ids = seed_library(storage_root)
    db = open_library(StorageConfig.for_testing(storage_root))
    items = []
    with pymupdf.open(str(MINIMAL_PDF)) as doc:
        for name, page, words, more in (
            ("mark-one", 0, "Hello page one", {"custom": {"prksMeaning": "claim"}}),
            ("mark-two", 1, "page two", {"custom": {"prksMeaning": "evidence"}, "color": "#86efac", "contents": "My *own* thought"}),
            ("mark-scan", 1, "", {}),
        ):
            box = doc[page].search_for(words)[0] if words else pymupdf.Rect(400, 700, 480, 720)
            rect = {"origin": {"x": box.x0, "y": box.y0}, "size": {"width": box.width, "height": box.height}}
            items.append({"id": name, "type": 9, "pageIndex": page, "contents": "", "color": "#ffcd45",
                          "rect": rect, "segmentRects": [rect], **more})
    annotation_commands.save(db.database, current_context(), ids["work_a"], json.dumps(items))
    ids["folder"] = folder_commands.create(db.database, current_context(), "Marked files", "", None)
    for work in (ids["work_a"], ids["work_b"]):
        folder_commands.file_work(db.database, current_context(), ids["folder"], work)
    ids["argument"] = argument_commands.create(
        db.database, current_context(), name="Pages speak", kind="argument", main_text="A first thought.")["id"]
    ids["concept"] = concept_commands.create(db.database, current_context(), "Page", "Synthetic definition.")["id"]
    ids["project"] = project_commands.create(
        db.database, current_context(), {"title": "Synthetic project", "purpose": "Read pages"}, test_key("POST /api/projects"))["id"]
    return ids


def seed_imported_highlight_library(storage_root: str) -> dict:
    """The default library, but Work B's PDF carries a highlight made elsewhere.

    The highlight lives only in the PDF bytes, the way a file annotated in
    another reader arrives. Tests that need it to have no canonical row
    until the user edits it stop the open-time adoption from finding it.
    """
    ids = seed_library(storage_root, prepare_related_pdf=_add_imported_highlight)
    ids["imported_highlight_comment"] = IMPORTED_HIGHLIGHT_COMMENT
    return ids


EXTERNAL_UNDERLINE_COMMENT = "Underline made elsewhere"
EXTERNAL_STAMP_COMMENT = "Stamp made elsewhere"


def _add_external_markup(pdf_path: str) -> None:
    """A highlight, an underline and a stamp written into the PDF by another reader."""
    import pymupdf

    _add_imported_highlight(pdf_path)
    doc = pymupdf.open(pdf_path)
    try:
        page = doc[0]
        quads = page.search_for("Hello page one", quads=True)
        underline = page.add_underline_annot(quads)
        # The look of an underline from PRKS (`PRKS_TOOL_DEFAULTS`), so only its author tells them apart.
        underline.set_colors(stroke=(0x25 / 255, 0x63 / 255, 0xEB / 255))
        underline.set_info(content=EXTERNAL_UNDERLINE_COMMENT)
        underline.update()
        stamp = page.add_stamp_annot(pymupdf.Rect(300, 300, 420, 340), stamp=0)
        stamp.set_info(content=EXTERNAL_STAMP_COMMENT)
        stamp.update()
        doc.saveIncr()
    finally:
        doc.close()


def seed_external_markup_library(storage_root: str) -> dict:
    """The default library, but Work B's PDF arrives with markup another reader made."""
    return seed_library(storage_root, prepare_related_pdf=_add_external_markup)


def seed_outline_library(storage_root: str) -> dict:
    """The default library, but Work B's PDF has a nested outline. Work A's has none."""
    return seed_library(
        storage_root,
        prepare_related_pdf=lambda path: shutil.copy2(str(OUTLINE_PDF), path),
    )


LONG_SEARCH_PAGES = 1200


def _long_search_pdf(pdf_path: str) -> None:
    """Many pages of text with one match on page 2, so a search shows its first hit long before the scan ends."""
    import pymupdf

    doc = pymupdf.open()
    filler = "A plain line of reading text that matches nothing. " * 6
    try:
        for number in range(1, LONG_SEARCH_PAGES + 1):
            page = doc.new_page()
            page.insert_text((72, 72), "Page %d" % number, fontsize=14)
            for line in range(20):
                page.insert_text((72, 110 + line * 18), filler[:90], fontsize=10)
            if number == 2:
                page.insert_text((72, 520), "wombat lantern", fontsize=12)
        doc.save(pdf_path)
    finally:
        doc.close()


def seed_long_search_library(storage_root: str) -> dict:
    """The default library, but Work B's PDF is long and holds one search match on page 2."""
    return seed_library(storage_root, prepare_related_pdf=_long_search_pdf)


MAPPED_BOOK_PAGES = 40
MAPPED_BOOK_CHAPTERS = (("First part", 1), ("Second part", 11), ("Third part", 31))


def _mapped_book_pdf(pdf_path: str) -> None:
    """A book with three chapters under its title, highlights on the pages 21 and 36, and one word on the pages 6 and 26."""
    import pymupdf

    doc = pymupdf.open()
    try:
        for number in range(1, MAPPED_BOOK_PAGES + 1):
            page = doc.new_page()
            page.insert_text((72, 396), "Sentence of page %d" % number, fontsize=12)
            if number in (6, 26):
                page.insert_text((72, 430), "wombat", fontsize=12)
            if number in (21, 36):
                mark = page.add_highlight_annot(page.search_for("Sentence of page", quads=True))
                mark.set_colors(stroke=(0, 0.5, 0) if number == 21 else (0.5, 0, 0))
                mark.update()
        doc.set_toc([[1, "The whole book", 1], *([2, title, number] for title, number in MAPPED_BOOK_CHAPTERS)])
        doc.save(pdf_path)
    finally:
        doc.close()


def seed_mapped_book_library(storage_root: str) -> dict:
    """The default library, but Work B's PDF is a book. Work A's has two pages."""
    return seed_library(storage_root, prepare_related_pdf=_mapped_book_pdf)


# Width, height and /Rotate of each page, and the line of text on it.
MIXED_PAGES = [
    (420, 595, 0, (40, 560), "Small page closing words"),
    (842, 420, 0, (40, 60), "Wide page opening words"),
    (612, 792, 90, (72, 120), "Turned page sentence here"),
]


def _mixed_pages_document():
    import pymupdf

    doc = pymupdf.open()
    for width, height, rotation, origin, text in MIXED_PAGES:
        page = doc.new_page(width=width, height=height)
        page.insert_text(origin, text, fontsize=14)
        page.set_rotation(rotation)
    return doc


def mixed_pages_words() -> list[list[dict]]:
    """Per page, each word with its box in page space and its box as a part of the shown page."""
    import pymupdf

    doc = _mixed_pages_document()
    try:
        out = []
        for page in doc:
            shown = page.rect
            words = []
            for x0, y0, x1, y1, word, *_ in page.get_text("words"):
                box = pymupdf.Rect(x0, y0, x1, y1)
                view = box * page.rotation_matrix
                words.append({
                    "word": word,
                    "box": [box.x0, box.y0, box.x1, box.y1],
                    "shown": [view.x0 / shown.width, view.y0 / shown.height,
                              view.x1 / shown.width, view.y1 / shown.height],
                })
            out.append(words)
        return out
    finally:
        doc.close()


def _mixed_pages_pdf(pdf_path: str) -> None:
    doc = _mixed_pages_document()
    try:
        doc.save(pdf_path)
    finally:
        doc.close()


def seed_mixed_pages_library(storage_root: str) -> dict:
    """The default library, but Work B's PDF has pages of three sizes and a page turned 90 degrees."""
    return seed_library(storage_root, prepare_related_pdf=_mixed_pages_pdf)


READING_FIRST = (
    "The harbour records were kept by a small number of clerks who understood the constitution of the port and its"
    " long-standing rules, and their well-known books describe the first offices and the fleet of the coast."
)
READING_SECOND = (
    "Nobody read the books for a long time, because the building stood empty and the papers were damp. When the town"
    " bought it, two readers carried every volume to a dry room, copied the damaged pages and made a list of the"
    " ships that they found there, year after year, until the list was longer than the books themselves."
)
READING_VERSE = ["The morning came with little light,", "And all the boats lay on the sand.", "We heard no engine through the night"]
_READING_LINES = 4


def _reading_document():
    """Two paragraphs over two columns and a page break, then three lines of verse."""
    import pymupdf

    def broken(text: str) -> list[str]:
        lines = [""]
        for word in text.split():
            longer = f"{lines[-1]} {word}".strip()
            if pymupdf.get_text_length(longer, fontsize=11) <= 200:
                lines[-1] = longer
            else:
                lines.append(word)
        return lines

    second = broken(READING_SECOND)
    doc = pymupdf.open()
    page = doc.new_page(width=500, height=400)
    first = broken(READING_FIRST)
    for at, line in enumerate(first):
        page.insert_text((40, 60 + at * 14), line, fontsize=11)
    top = 60 + len(first) * 14 + 10
    for at, line in enumerate(second[:_READING_LINES]):
        page.insert_text((40, top + at * 14), line, fontsize=11)
    for at, line in enumerate(second[_READING_LINES:2 * _READING_LINES - 1]):
        page.insert_text((270, 60 + at * 14), line, fontsize=11)
    page = doc.new_page(width=500, height=400)
    rest = second[2 * _READING_LINES - 1:]
    for at, line in enumerate(rest):
        page.insert_text((40, 60 + at * 14), line, fontsize=11)
    for at, line in enumerate(READING_VERSE):
        page.insert_text((40, 60 + len(rest) * 14 + 10 + at * 14), line, fontsize=11)
    return doc


def _reading_pdf(pdf_path: str) -> None:
    doc = _reading_document()
    try:
        doc.save(pdf_path)
    finally:
        doc.close()


def reading_text_end() -> tuple[float, float]:
    """The end of the last line, on the second page, as a part of that page."""
    doc = _reading_document()
    try:
        page = doc[1]
        _x0, y0, x1, y1 = (float(edge) for edge in page.get_text("words")[-1][:4])
        return x1 / page.rect.width, (y0 + y1) / 2 / page.rect.height
    finally:
        doc.close()


def seed_reading_text_library(storage_root: str) -> dict:
    """The default library, but Work B's PDF has paragraphs over two columns and two pages, and verse."""
    return seed_library(storage_root, prepare_related_pdf=_reading_pdf)


def seed_dictionary_library(storage_root: str) -> dict:
    """The reading library with both dictionaries, loaded by the real job from a small file."""
    import gzip
    import json
    from datetime import timedelta
    from unittest import mock

    from backend.domain.dictionaries import library, load
    from backend.jobs import queue
    from backend.jobs.handlers import REGISTRY
    from backend.jobs.runner import run_job
    from backend.runtime import outbound

    def entry(code: str, word: str, pos: str, *glosses: str, **more) -> dict:
        return {"lang_code": code, "word": word, "pos": pos, "senses": [{"glosses": [gloss]} for gloss in glosses], **more}

    files = {
        "en": [
            entry("en", "harbour", "noun", "A place where ships lie safely.", "A place of shelter.",
                  sounds=[{"ipa": "/ˈhɑːbə/"}], forms=[{"form": "harbours"}],
                  translations=[{"code": "sh", "word": "lȕka"}, {"code": "sh", "word": "pristanište"}]),
            entry("en", "harbour", "verb", "To give shelter to."),
            entry("en", "harbour", "adj", "Of a harbour."),
            entry("en", "coastal", "adj", "Near the sea."),
            entry("en", "fleet", "noun", "A group of ships."),
        ],
        "sh": [entry("sh", "fleet", "noun", "The same letters in another language."),
               entry("sh", "luka", "noun", "harbour, port", forms=[{"form": "luke", "source": "declension"}])],
    }

    class Answer:
        def __init__(self, data: bytes) -> None:
            self.data, self.position, self.length, self.modified = data, 0, len(data), "Fri, 30 Oct 2026 23:09:26 GMT"

        def read(self, _size: int = -1) -> bytes:
            piece, self.position = self.data[self.position:], self.length
            return piece

    @contextmanager
    def opened(_service, url: str):
        rows = files["en" if "English" in url else "sh"]
        yield Answer(gzip.compress("\n".join(json.dumps(row) for row in rows).encode()))

    ids = seed_reading_text_library(storage_root)
    db = open_library(StorageConfig.for_testing(storage_root)).database
    lease = timedelta(minutes=1)
    enqueue = queue.enqueue_instance_job_for_library

    def enqueue_first(*args, **options):
        # Before the jobs of the seeded files, which wait for the server's worker.
        return enqueue(*args, **{**options, "priority": 100})

    with mock.patch.object(outbound, "opened", opened), \
            mock.patch.object(queue, "enqueue_instance_job_for_library", enqueue_first):
        for language in files:
            library.added(db, current_context(), language)
            job = queue.claim(db, "e2e-seed", lease=lease)
            assert job is not None and job.kind == load.KIND
            run_job(db, job, registry=REGISTRY, lease=lease)
    return ids


PAGE_LABELS = ["i", "ii", "1", "2", "1"]


def _add_page_labels(pdf_path: str) -> None:
    """The outline PDF with Roman front matter and a numbering that restarts: two pages are ``1``."""
    import pymupdf

    shutil.copy2(str(OUTLINE_PDF), pdf_path)
    doc = pymupdf.open(pdf_path)
    try:
        doc.set_page_labels([
            {"startpage": 0, "prefix": "", "style": "r", "firstpagenum": 1},
            {"startpage": 2, "prefix": "", "style": "D", "firstpagenum": 1},
            {"startpage": 4, "prefix": "", "style": "D", "firstpagenum": 1},
        ])
        doc.saveIncr()
    finally:
        doc.close()


def seed_page_labels_library(storage_root: str) -> dict:
    """The default library, but Work B's PDF has an outline and its own page labels. Work A's has none."""
    return seed_library(storage_root, prepare_related_pdf=_add_page_labels)


def seed_graph_context_library(storage_root: str) -> dict:
    from backend.domain.research import argument_commands
    from backend.domain.research import note_commands
    from backend.domain.research import position_commands
    ids = seed_library(storage_root)
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    notes = "[[concept:%s]]\n\n[[concept:%s]]\n" % (GRAPH_CONCEPT_A, GRAPH_CONCEPT_B)
    note_commands.save(db.database, current_context(), ids["work_a"], notes)
    _sync_research(cfg, ids["work_a"], notes, db)
    pos = position_commands.create(db.database, current_context(), GRAPH_UNRELATED_POSITION)
    arg = argument_commands.create(db.database, current_context(), name=GRAPH_UNRELATED_ARGUMENT, kind="argument")
    # Deliberately separate from GRAPH_UNRELATED_ARGUMENT and sourced to work_b (not work_a):
    # this gives tests a deterministic argument_source edge (e.g. relation-filter selection
    # regressions) without perturbing edge counts incident to work_a, which other graph tests
    # (e.g. the node-selection dimming test) assert exactly.
    sourced_arg = argument_commands.create(db.database, current_context(), name=GRAPH_SOURCED_ARGUMENT, kind="argument", sources=[{"work_id": ids["work_b"], "pages": "1-2"}])
    ids["position"] = pos["id"]
    ids["argument"] = arg["id"]
    ids["sourced_argument"] = sourced_arg["id"]
    ids["concept_a"] = GRAPH_CONCEPT_A
    ids["concept_b"] = GRAPH_CONCEPT_B
    return ids


CONCEPT_PARENT_NAME = "E2E Parent Concept"
CONCEPT_CHILD_NAME = "E2E Child Concept"
CONCEPT_UNVISITED_NAME = "E2E Unvisited Concept"
CONCEPT_CHILD_ALIAS = "E2E Child Alias"
CONCEPT_CHILD_DEFINITION = "Child concept definition used by offline Concept detail assertions."


def seed_concepts_library(storage_root: str) -> dict:
    """seed_library plus an explicit Concept hierarchy for offline Concept scenarios.

    Gives the offline tests a parent/child pair to navigate between, a Concept
    that is deliberately never opened online (so "cached index, uncached detail"
    is testable), and a child Concept that is mentioned by Work A's research
    notes so a Concept -> Work mention link can be followed offline.
    """
    from backend.domain.research import concept_commands
    from backend.domain.research import note_commands
    ids = seed_library(storage_root)
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    parent = concept_commands.create(db.database, current_context(), CONCEPT_PARENT_NAME, "Parent concept definition.")
    child = concept_commands.create(db.database, current_context(), CONCEPT_CHILD_NAME, CONCEPT_CHILD_DEFINITION)
    unvisited = concept_commands.create(db.database, current_context(), CONCEPT_UNVISITED_NAME, "Never opened while online.")
    concept_commands.replace_parents(db.database, current_context(), child["id"], [parent["id"]])
    concept_commands.replace_aliases(db.database, current_context(), child["id"], [CONCEPT_CHILD_ALIAS])
    notes = "Initial research notes.\n\n[[concept:%s]]\n" % CONCEPT_CHILD_NAME
    note_commands.save(db.database, current_context(), ids["work_a"], notes)
    _sync_research(cfg, ids["work_a"], notes, db)
    ids.update(
        {
            "concept_parent": parent["id"],
            "concept_child": child["id"],
            "concept_unvisited": unvisited["id"],
            "concept_parent_name": CONCEPT_PARENT_NAME,
            "concept_child_name": CONCEPT_CHILD_NAME,
            "concept_unvisited_name": CONCEPT_UNVISITED_NAME,
            "concept_child_alias": CONCEPT_CHILD_ALIAS,
        }
    )
    return ids


POSITION_A_NAME = "E2E Cached Position"
POSITION_A_DESCRIPTION = "Position description used by offline Position detail assertions."
POSITION_B_NAME = "E2E Unvisited Position"
POSITION_ARGUMENT_NAME = "E2E Targeting Argument"
POSITION_ARGUMENT_VERDICT_LABEL = "Supports"


def seed_positions_library(storage_root: str) -> dict:
    """seed_concepts_library plus Positions and a targeting Argument.

    Gives the offline tests a Position whose detail embeds an Argument summary
    (name/kind/verdict) — the cross-domain dependency Position coherence has to
    handle — a Position that is deliberately never opened online, and the
    Concept fixtures alongside them so domain independence can be observed with
    two live domains at once.
    """
    from backend.domain.research import argument_commands
    from backend.domain.research import position_commands
    ids = seed_concepts_library(storage_root)
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    position_a = position_commands.create(db.database, current_context(), POSITION_A_NAME, POSITION_A_DESCRIPTION)
    position_b = position_commands.create(db.database, current_context(), POSITION_B_NAME, "Never opened while online.")
    argument = argument_commands.create(db.database, current_context(), name=POSITION_ARGUMENT_NAME, kind="argument", targets=[{"type": "position", "id": position_a["id"], "verdict_id": "supports"}])
    ids.update(
        {
            "position_a": position_a["id"],
            "position_b": position_b["id"],
            "position_argument": argument["id"],
            "position_a_name": POSITION_A_NAME,
            "position_b_name": POSITION_B_NAME,
            "position_argument_name": POSITION_ARGUMENT_NAME,
        }
    )
    return ids


ARGUMENT_A_NAME = "E2E Cached Argument"
ARGUMENT_A_TEXT = "Argument main text used by offline Argument detail assertions."
ARGUMENT_B_NAME = "E2E Target Argument"
ARGUMENT_C_NAME = "E2E Response Argument"
ARGUMENT_UNVISITED_NAME = "E2E Unvisited Argument"
STANCE_NAME = "E2E Cached Stance"
STANCE_TEXT = "Stance main text used by offline Stance detail assertions."
ARGUMENT_SOURCE_PAGES = "11-22"


def seed_arguments_library(storage_root: str) -> dict:
    """seed_positions_library plus a full Argument/Stance relationship set.

    Argument A is the interesting one: it targets a Position *and* another
    Argument, sources a Work (whose Author is a real Person), is answered by a
    response Argument, and is mentioned by a second Work's research notes. That
    single record therefore depends on five different canonical record families,
    which is exactly the coherence surface this milestone has to get right.
    """
    from backend.domain.research import argument_commands
    from backend.domain.research import note_commands
    ids = seed_positions_library(storage_root)
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    target = argument_commands.create(db.database, current_context(), name=ARGUMENT_B_NAME, kind="argument")
    stance = argument_commands.create(db.database, current_context(), name=STANCE_NAME, kind="stance", main_text=STANCE_TEXT, targets=[{"type": "position", "id": ids["position_a"], "verdict_id": "holds"}])
    unvisited = argument_commands.create(db.database, current_context(), name=ARGUMENT_UNVISITED_NAME, kind="argument")
    argument_a = argument_commands.create(db.database, current_context(), name=ARGUMENT_A_NAME, kind="argument", main_text=ARGUMENT_A_TEXT, sources=[{"work_id": ids["work_a"], "pages": ARGUMENT_SOURCE_PAGES}], targets=[
            {"type": "position", "id": ids["position_a"], "verdict_id": "supports"},
            {"type": "argument", "id": target["id"], "verdict_id": "opposes"},
        ])
    response = argument_commands.create(db.database, current_context(), name=ARGUMENT_C_NAME, kind="argument", targets=[{"type": "argument", "id": argument_a["id"], "verdict_id": "opposes"}])
    # Work B's research notes mention Argument A, giving it a mention backlink.
    notes = "Related notes.\n\n[[argument:%s|%s]]\n" % (argument_a["id"], ARGUMENT_A_NAME)
    note_commands.save(db.database, current_context(), ids["work_b"], notes)
    _sync_research(cfg, ids["work_b"], notes, db)
    ids.update(
        {
            "argument_a": argument_a["id"],
            "argument_target": target["id"],
            "argument_response": response["id"],
            "argument_unvisited": unvisited["id"],
            "stance": stance["id"],
            "argument_a_name": ARGUMENT_A_NAME,
            "stance_name": STANCE_NAME,
        }
    )
    return ids


PERSON_B_FIRST = "Bea"
PERSON_B_LAST = "Reviewer"
PERSON_B_DISPLAY = "Bea Reviewer"
PERSON_UNVISITED_FIRST = "Uma"
PERSON_UNVISITED_LAST = "Unvisited"
PERSON_UNVISITED_DISPLAY = "Uma Unvisited"
PERSON_A_ABOUT = "Biography text used by offline Person detail assertions."
PERSON_A_ALIASES = "E. Author"
PERSON_GROUP_NAME = "E2E Person Group"
PERSON_A_BIRTH = "1903"
PERSON_A_DEATH = "1969"


def seed_people_library(storage_root: str) -> dict:
    """seed_arguments_library plus a richer People shape.

    Person A keeps the seeded Author role on Work A and gains a biography,
    aliases, a lifespan and a Group membership; Person B carries a *non-Author*
    role so the People-vs-Arguments coherence boundary is observable; Person C is
    deliberately never opened so "cached index, uncached detail" is testable.
    """
    from backend.domain.people import group_commands
    from backend.domain.people import person_commands
    from backend.domain.people import role_commands
    from tests import people_fixtures
    ids = seed_arguments_library(storage_root)
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    person_commands.update_profile(db.database, current_context(), ids["person"], {
            "about": PERSON_A_ABOUT,
            "aliases": PERSON_A_ALIASES,
            "birth_date": PERSON_A_BIRTH,
            "death_date": PERSON_A_DEATH,
            "link_wikipedia": "https://example.com/wiki/e2e-author",
        })
    group_id = group_commands.create(db.database, current_context(), PERSON_GROUP_NAME)
    group_commands.add_member(db.database, current_context(), group_id, ids["person"])
    person_b = people_fixtures.add_person(db.database, current_context(), PERSON_B_FIRST, PERSON_B_LAST)
    role_commands.add(db.database, current_context(), person_b, ids["work_b"], "Reviewer")
    person_unvisited = people_fixtures.add_person(db.database, current_context(), PERSON_UNVISITED_FIRST, PERSON_UNVISITED_LAST)
    ids.update(
        {
            "person_a": ids["person"],
            "person_b": person_b,
            "person_unvisited": person_unvisited,
            "person_group": group_id,
            "person_b_display": PERSON_B_DISPLAY,
            "person_unvisited_display": PERSON_UNVISITED_DISPLAY,
        }
    )
    return ids


PLAYLIST_A_TITLE = "E2E Cached Playlist"
PLAYLIST_A_DESCRIPTION = "Ordered lecture series used by the offline Playlist tests."
PLAYLIST_A_URL = "https://example.com/playlist/e2e"
PLAYLIST_B_TITLE = "E2E Unvisited Playlist"
PLAYLIST_VIDEO_ONE_TITLE = "E2E Playlist Video One"
PLAYLIST_VIDEO_TWO_TITLE = "E2E Playlist Video Two"
PLAYLIST_CHANNEL = "E2E Lecture Channel"
PLAYLIST_VIDEO_ONE_DATE = "2021-03-04"


def seed_playlists_library(storage_root: str) -> dict:
    """seed_people_library plus an ordered Playlist and an unvisited one.

    Playlist A holds two videos in a deliberate order with channel/date
    subtitles, so cached ordering and the rendered item fields are both
    observable offline. Playlist B is never opened online so "cached index,
    uncached detail" is testable, and `work_a` stays outside every Playlist so
    the member-vs-non-member coherence boundary can be asserted.
    """
    from tests import works_fixtures
    from backend.domain.organization import playlist_commands
    ids = seed_people_library(storage_root)
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    # `provider_id` is written here because Work creation writes it: the server
    # derives it from the URL before the row exists, and the audit in
    # docs/work-source-identity.md found it populated on every video Work in
    # the real library. A fixture that left it blank would be testing a row
    # shape the product cannot produce -- and video IDENTITY is
    # provider + provider_id, so tests of it would be testing nothing.
    video_one = works_fixtures.add_work(db.database, current_context(), db.storage, PLAYLIST_VIDEO_ONE_TITLE, published_date=PLAYLIST_VIDEO_ONE_DATE, author_text=PLAYLIST_CHANNEL, doc_type="online", source_kind="video", source_url="https://www.youtube.com/watch?v=e2e0000001", provider="youtube", provider_id="e2e0000001")
    video_two = works_fixtures.add_work(db.database, current_context(), db.storage, PLAYLIST_VIDEO_TWO_TITLE, author_text=PLAYLIST_CHANNEL, doc_type="online", source_kind="video", source_url="https://www.youtube.com/watch?v=e2e0000002", provider="youtube", provider_id="e2e0000002")
    playlist_a = playlist_commands.create(db.database, current_context(), PLAYLIST_A_TITLE, PLAYLIST_A_DESCRIPTION, PLAYLIST_A_URL)
    playlist_b = playlist_commands.create(db.database, current_context(), PLAYLIST_B_TITLE, "Never opened while online.")
    playlist_commands.add_item(db.database, current_context(), playlist_a, video_one)
    playlist_commands.add_item(db.database, current_context(), playlist_a, video_two)
    ids.update(
        {
            "playlist_a": playlist_a,
            "playlist_b": playlist_b,
            "playlist_video_one": video_one,
            "playlist_video_two": video_two,
        }
    )
    return ids


FOLDER_PARENT_TITLE = "E2E Parent Folder"
FOLDER_CHILD_TITLE = "E2E Child Folder"
FOLDER_UNVISITED_TITLE = "E2E Unvisited Folder"
FOLDER_PARENT_DESCRIPTION = "Parent folder used for cached hierarchy assertions."
FOLDER_TAG_NAME = "E2E Folder Tag"


def seed_folders_library(storage_root: str) -> dict:
    """seed_playlists_library plus a real Folder hierarchy.

    The parent holds `work_a` (a PDF Work with an Author role, a status and a
    doc type, so a cached Folder detail's Work card has every field the card
    renderer reads) and has one child folder, so parent<->child navigation is
    observable offline. The child holds `work_b`. A third folder is never
    opened online, giving the "cached index, uncached detail" case. The parent
    also carries a tag so the right-panel tag list is part of the cached
    payload.
    """
    from backend.domain.organization import folder_commands
    from backend.domain.organization import tag_commands
    ids = seed_playlists_library(storage_root)
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    parent = folder_commands.create(db.database, current_context(), FOLDER_PARENT_TITLE, FOLDER_PARENT_DESCRIPTION, None)
    child = folder_commands.create(db.database, current_context(), FOLDER_CHILD_TITLE, "Child folder.", parent)
    unvisited = folder_commands.create(db.database, current_context(), FOLDER_UNVISITED_TITLE, "Never opened while online.", None)
    folder_commands.file_work(db.database, current_context(), parent, ids["work_a"])
    folder_commands.file_work(db.database, current_context(), child, ids["work_b"])
    tag_id = tag_commands.create(db.database, current_context(), FOLDER_TAG_NAME, "#556677")["id"]
    tag_commands.tag_folder(db.database, current_context(), parent, tag_id)
    ids.update(
        {
            "folder_parent": parent,
            "folder_child": child,
            "folder_unvisited": unvisited,
            "folder_tag": tag_id,
        }
    )
    return ids


LIBRARY_NAV_RESEARCH = "Research"
LIBRARY_NAV_PHILOSOPHY = "Philosophy"
LIBRARY_NAV_ETHICS = "Ethics"
LIBRARY_NAV_EPISTEMOLOGY = "Epistemology"
LIBRARY_NAV_COMPUTING = "Computing"
LIBRARY_NAV_AI = "AI"
LIBRARY_NAV_NETWORKING = "Networking"


def seed_library_nav_folders(storage_root: str) -> dict:
    """Multi-level Folder tree for Library Navigation V1 E2E.

    Research
    ├── Philosophy
    │   ├── Ethics
    │   └── Epistemology
    └── Computing
        ├── AI
        └── Networking
    """
    from backend.domain.organization import folder_commands
    cfg = StorageConfig.for_testing(storage_root)
    db = open_library(cfg)
    research = folder_commands.create(db.database, current_context(), LIBRARY_NAV_RESEARCH, "Library nav root.", None)
    philosophy = folder_commands.create(db.database, current_context(), LIBRARY_NAV_PHILOSOPHY, "Philosophy branch.", research)
    ethics = folder_commands.create(db.database, current_context(), LIBRARY_NAV_ETHICS, "Ethics leaf.", philosophy)
    epistemology = folder_commands.create(db.database, current_context(), LIBRARY_NAV_EPISTEMOLOGY, "Epistemology leaf.", philosophy)
    computing = folder_commands.create(db.database, current_context(), LIBRARY_NAV_COMPUTING, "Computing branch.", research)
    ai = folder_commands.create(db.database, current_context(), LIBRARY_NAV_AI, "AI leaf.", computing)
    networking = folder_commands.create(db.database, current_context(), LIBRARY_NAV_NETWORKING, "Networking leaf.", computing)
    return {
        "research": research,
        "philosophy": philosophy,
        "ethics": ethics,
        "epistemology": epistemology,
        "computing": computing,
        "ai": ai,
        "networking": networking,
    }



LONG_LIST_LENGTH = 30


def seed_long_lists_library(storage_root: str) -> dict:
    """Every list page holds more rows than one screen shows, named so that the last row is known."""
    from backend.domain.organization import folder_commands
    from backend.domain.organization import playlist_commands
    from backend.domain.organization import tag_commands
    from backend.domain.people import group_commands
    from backend.domain.people import publisher_commands
    from backend.domain.research import argument_commands
    from backend.domain.research import concept_commands
    from backend.domain.research import position_commands
    from tests import people_fixtures
    from tests import works_fixtures
    db = open_library(StorageConfig.for_testing(storage_root))
    ctx = current_context()
    folder = folder_commands.create(db.database, ctx, "Long folder", "", None)
    group = group_commands.create(db.database, ctx, "Long group")
    playlist = playlist_commands.create(db.database, ctx, "Long playlist", "")
    works: list[str] = []
    videos: list[str] = []
    for number in range(1, LONG_LIST_LENGTH + 1):
        name = "%02d" % number
        work = works_fixtures.add_work(db.database, ctx, db.storage, "Long work " + name, status="Not Started", doc_type="article")
        works.append(work)
        folder_commands.file_work(db.database, ctx, folder, work)
        video_id = "longlist0%s" % name
        video = works_fixtures.add_work(
            db.database, ctx, db.storage, "Long video " + name, doc_type="online", source_kind="video",
            source_url="https://www.youtube.com/watch?v=" + video_id, provider="youtube", provider_id=video_id,
        )
        videos.append(video)
        playlist_commands.add_item(db.database, ctx, playlist, video)
        person = people_fixtures.add_person(db.database, ctx, "Long", "Person " + name)
        group_commands.add_member(db.database, ctx, group, person)
        group_commands.create(db.database, ctx, "Group " + name)
        playlist_commands.create(db.database, ctx, "Playlist " + name, "")
        folder_commands.create(db.database, ctx, "Folder " + name, "", None)
        publisher_commands.create(db.database, ctx, "Publisher " + name)
        tag = tag_commands.create(db.database, ctx, "Tag " + name, "#556677")["id"]
        tag_commands.tag_folder(db.database, ctx, folder, tag)
        concept_commands.create(db.database, ctx, "Concept " + name)
        position_commands.create(db.database, ctx, "Position " + name)
        argument_commands.create(db.database, ctx, name="Argument " + name, kind="argument")
    return {"folder": folder, "group": group, "playlist": playlist, "work_without_file": works[-1], "video": videos[-1]}
