"""Deterministic synthetic libraries for the application benchmarks.

Every title, name and identifier is generated here; nothing comes from a real
library. The same tier always builds the same shape, so two runs measure the
same work. Seeding goes through the HTTP API of the server under test, the way
a person would build the library.
"""
from __future__ import annotations

import time
import urllib.parse
from dataclasses import asdict, dataclass
from typing import Any

from scripts import b5_browser_baselines as b5

#: Works per tier. "small" is above the 142 Works the browser scenarios seed.
TIERS = {"small": 150, "medium": 1_000, "large": 10_000}
IMPORT_CHUNK = 500
TAGS = 30
FOLDERS = 25
CONCEPTS = 50
PERSONS = 20
WORDS = (
    "archive", "boundary", "cadence", "dialect", "ember", "fallow", "garnet", "harbor", "isthmus",
    "juniper", "kestrel", "lattice", "meridian", "nimbus", "orchard", "parable", "quarry", "ripple",
    "saffron", "tundra", "umber", "vertex", "willow", "xylem", "yarrow", "zenith", "anvil", "beacon",
    "cinder", "delta", "estuary", "fresco", "glacier", "hollow", "ingot", "jasper", "keystone",
    "lumen", "mosaic", "nectar", "obsidian", "prism", "quill", "rampart", "sextant", "tessera",
    "updraft", "vellum", "wicket", "yonder",
)
FAMILIES = ("Abel", "Brandt", "Castell", "Drago", "Eckert", "Falk", "Greer", "Holm", "Ivers", "Jarl",
            "Kade", "Lorne", "Marek", "Novak", "Orsini", "Petrov", "Quast", "Ruiz", "Stahl", "Tamm")
GIVEN = ("Ada", "Boris", "Clara", "Dmitri", "Elsa", "Felix", "Greta", "Hugo", "Ines", "Jonas")


@dataclass(frozen=True)
class Shape:
    """What a tier holds: the fixture part of a result's identity."""

    tier: str
    works: int
    imported: int
    tags: int
    folders: int
    concepts: int
    persons: int
    notes: int
    projects: int
    pdf_works: int

    def to_json(self) -> dict[str, Any]:
        return asdict(self)


def shape(tier: str) -> Shape:
    works = TIERS[tier]
    imported = works - (b5.TITLE_ONLY + b5.TINY_PDF + 2)
    return Shape(tier=tier, works=works, imported=imported, tags=TAGS, folders=FOLDERS,
                 concepts=CONCEPTS, persons=PERSONS, notes=min(max(works // 20, 5), 300),
                 projects=3 + works // 2_000, pdf_works=b5.TINY_PDF + 2)


def word(index: int) -> str:
    return WORDS[index % len(WORDS)]


def bibtex(start: int, count: int) -> str:
    """``count`` BibTeX entries numbered from ``start``; each DOI is unique."""
    entries = []
    for number in range(start, start + count):
        authors = " and ".join(
            f"{FAMILIES[(number + k * 7) % len(FAMILIES)]}, {GIVEN[(number + k) % len(GIVEN)]}"
            for k in range(1 + number % 3))
        entries.append(
            "@article{perf%05d,\n"
            "  title = {Synthetic study %05d on %s and %s},\n"
            "  author = {%s},\n"
            "  year = {%d},\n"
            "  journal = {Synthetic Journal %02d},\n"
            "  volume = {%d},\n"
            "  pages = {%d--%d},\n"
            "  doi = {10.5555/prks-perf.%05d}\n"
            "}\n" % (number, number, word(number), word(number * 7 + 3), authors, 1950 + number % 75,
                     number % 40, 1 + number % 30, number % 300 + 1, number % 300 + 12, number))
    return "\n".join(entries)


def _post(base: str, path: str, body: Any) -> dict[str, Any]:
    return b5._http_json_object("POST", base + path, body)


def _chunks(items: list[str], size: int) -> list[list[str]]:
    return [items[i:i + size] for i in range(0, len(items), size)]


def seed(base: str, tier: str) -> dict[str, Any]:
    """Build ``tier`` in the empty library at ``base``; the ids the scenarios need and seed timings."""
    plan = shape(tier)
    timings: dict[str, list[float]] = {"import_chunk": []}
    started = time.perf_counter()
    ids: dict[str, Any] = dict(b5.seed_library(base))
    timings["browser_seed"] = [time.perf_counter() - started]

    imported: list[str] = []
    for start in range(0, plan.imported, IMPORT_CHUNK):
        count = min(IMPORT_CHUNK, plan.imported - start)
        began = time.perf_counter()
        created = _post(base, "/api/works/import", {
            "format": "bibtex", "text": bibtex(start, count), "entries": list(range(1, count + 1))})
        timings["import_chunk"].append(time.perf_counter() - began)
        imported.extend(item["work_id"] for item in created["created"])
    if len(imported) != plan.imported:
        raise RuntimeError("the import created %d of %d Works" % (len(imported), plan.imported))

    began = time.perf_counter()
    root = _post(base, "/api/folders", {"title": "Synthetic Collections", "description": ""})
    folders = [root["id"]]
    for index in range(1, plan.folders):
        parent = folders[0] if index < 20 else folders[1]
        folders.append(_post(base, "/api/folders", {
            "title": "Collection %02d %s" % (index, word(index)), "description": "", "parent_id": parent})["id"])
    tags = [_post(base, "/api/tags", {"name": "synthetic-%s-%02d" % (word(index), index)})["id"]
            for index in range(plan.tags)]
    for index in range(plan.persons):
        _post(base, "/api/persons", {"first_name": GIVEN[index % len(GIVEN)],
                                     "last_name": "%s %02d" % (FAMILIES[index], index)})
    concepts = [_post(base, "/api/concepts", {"name": "Synthetic idea %s %02d" % (word(index), index),
                                              "description": ""})["id"] for index in range(plan.concepts)]
    timings["catalogue"] = [time.perf_counter() - began]

    began = time.perf_counter()
    for index, folder in enumerate(folders):
        members = [work for i, work in enumerate(imported) if i % len(folders) == index]
        for chunk in _chunks(members, IMPORT_CHUNK):
            _post(base, "/api/works/bulk", {"action": "move_folder", "work_ids": chunk, "folder_id": folder})
    for index, tag in enumerate(tags):
        members = [work for i, work in enumerate(imported) if i % len(tags) == index or (i * 7 + 3) % len(tags) == index]
        for chunk in _chunks(members, IMPORT_CHUNK):
            _post(base, "/api/works/bulk", {"action": "add_tags", "work_ids": chunk, "tag_ids": [tag]})
    timings["bulk"] = [time.perf_counter() - began]

    began = time.perf_counter()
    noted = set()
    for index in range(plan.notes):
        work = imported[index * 3 % len(imported)]
        noted.add(work)
        text = "Synthetic note %d on [[concept:Synthetic idea %s %02d]] and [[concept:Synthetic idea %s %02d]]." % (
            index, word(index), index % plan.concepts, word(index + 1), (index + 1) % plan.concepts)
        b5._http_json("PATCH", base + "/api/works/" + urllib.parse.quote(work), {"text_content": text})
    timings["notes"] = [time.perf_counter() - began]

    began = time.perf_counter()
    projects = []
    for index in range(plan.projects):
        project = _post(base, "/api/projects", {"title": "Synthetic project %02d" % index,
                                                "purpose": "Benchmark fixture"})["id"]
        path = "/api/projects/" + urllib.parse.quote(project)
        for q in range(3):
            _post(base, path + "/questions", {"statement": "Synthetic question %d.%d" % (index, q)})
        for k in range(10):
            _post(base, path + "/links", {"target": {"type": "work", "id": imported[(index * 10 + k) * 5 % len(imported)]}})
        _post(base, path + "/links", {"target": {"type": "concept", "id": concepts[index % len(concepts)]}})
        projects.append(project)
    timings["projects"] = [time.perf_counter() - began]

    batch = [work["id"] for work in b5._http_json("GET", base + "/api/works") or []
             if str(work.get("title") or "").startswith("Synthetic Work Batch")]
    ids.update({
        "imported": imported,
        # Never edited: a sync operation on one may name base revision 0.
        "fresh": [work for work in imported if work not in noted] + sorted(batch),
        "folders": folders, "tags": tags, "concepts": concepts, "projects": projects,
        "search_word": word(7), "seed_seconds": timings,
    })
    return ids
