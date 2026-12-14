"""Write ``docs/asvs-crosswalk.json``: ASVS 5.0.0 requirements to OpenCRE and the standards it links.

OpenCRE maps ASVS 4.0.3 only. The bridge to 5.0.0 is the ASVS project's own
``mapping_v5.0.0_to_v4.0.3.yml``. Every 5.0.0 row keeps the bridge tag, so a
reader sees whether the 4.0.3 text was moved unchanged, modified, split or
merged, or whether the row was added in 5.0.0 and has no mapping. Each
4.0.3 predecessor keeps its own link and the CREs reached through it, so a
reference traces back to the 4.0.3 row that brought it.

A crosswalk entry is a lead for gap analysis and test planning. It is not
evidence: verification status lives only in ``docs/asvs-verification.md``.

Usage: ``python scripts/asvs_crosswalk.py`` (network). Normal development,
tests and releases read the committed JSON and never need the network.
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import re
import sys
import urllib.request
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "docs" / "asvs-crosswalk.json"

ASVS_TAG = "v5.0.0_release"
ASVS_JSON_URL = (
    f"https://raw.githubusercontent.com/OWASP/ASVS/{ASVS_TAG}/5.0/docs_en/"
    "OWASP_Application_Security_Verification_Standard_5.0.0_en.json"
)
ASVS_JSON_SHA256 = "bcdbec214d70abcfad9284a31d4f9e5134305831d628aad3aa85d7e26626cb35"
BRIDGE_URL = f"https://raw.githubusercontent.com/OWASP/ASVS/{ASVS_TAG}/5.0/mappings/mapping_v5.0.0_to_v4.0.3.yml"
BRIDGE_SHA256 = "36178ed1c289b3f36c21bc1ae2647d29a1499b76cddfabe8fdcfe31fd114d46a"
OPENCRE_API = "https://opencre.org/rest/v1"
OPENCRE_ASVS_VERSION = "v4.0.3"
# OpenCRE also holds "Automatically linked to" entries made by text similarity; only curated links are kept.
CURATED = "Linked To"

# OpenCRE standard name -> prefix of the reference id in the output.
STANDARDS = {
    "CWE": "CWE",
    "OWASP Web Security Testing Guide (WSTG)": "WSTG",
    "OWASP Cheat Sheets": "CS",
    "NIST 800-63": "NIST-800-63",
    "NIST 800-53 v5": "NIST-800-53",
    "NIST SSDF": "NIST-SSDF",
    "ISO 27001": "ISO-27001",
    "OWASP Proactive Controls": "OPC",
}

_V5_KEY = re.compile(r"v5\.0\.0-(\d+\.\d+\.\d+)")
_V4_ID = re.compile(r"v4\.0\.3-(\d+\.\d+\.\d+)")
# Bridge keyword -> how the 5.0.0 row relates to the 4.0.3 rows it names. An id after a comma keeps the keyword before it.
_LINKS = {"MOVED FROM": "moved", "SPLIT FROM": "split", "MERGED FROM": "merged", "COVERS": "covers",
          "DEPRECATES": "deprecates"}
_FLAGS = {"ADDED", "MODIFIED", "GRAMMAR"}


def fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "prks-asvs-crosswalk"})
    with urllib.request.urlopen(request, timeout=60) as answer:
        return answer.read()


def pinned(url: str, sha256: str) -> bytes:
    body = fetch(url)
    actual = hashlib.sha256(body).hexdigest()
    if actual != sha256:
        raise SystemExit(f"{url}: SHA-256 {actual} does not match the pin {sha256}")
    return body


def asvs_requirements(document: dict[str, Any]) -> dict[str, int]:
    if document.get("Version") != "5.0.0":
        raise SystemExit("the ASVS document is not version 5.0.0")
    levels: dict[str, int] = {}
    for chapter in document["Requirements"]:
        for section in chapter["Items"]:
            for item in section["Items"]:
                levels[item["Shortcode"].lstrip("V")] = int(item["L"])
    return levels


def predecessors(tag: str) -> dict[str, str]:
    """4.0.3 id -> link kind, for every id the bridge tag names. Raises ``ValueError`` on an unknown token."""
    links: dict[str, str] = {}
    kind = ""
    for token in (part.strip() for part in tag.split(",")):
        if token in _FLAGS:
            continue
        keyword, _, rest = token.rpartition(" ")
        if keyword:
            if keyword not in _LINKS:
                raise ValueError(f"unknown bridge keyword {keyword!r}")
            kind = _LINKS[keyword]
        match = _V4_ID.fullmatch(rest)
        if match is None or not kind:
            raise ValueError(f"unknown bridge token {token!r}")
        links[match.group(1)] = kind
    return links


def relation(tag: str) -> str:
    """How the 5.0.0 row relates to its 4.0.3 predecessors as a whole; ``predecessors`` keeps each link."""
    kinds = set(predecessors(tag).values())
    words = {part.strip() for part in tag.split(",")}
    if not kinds:
        return "unmapped"
    narrower = "split" in kinds
    broader = bool(kinds & {"merged", "covers"})
    if narrower and broader:
        return "mixed"
    if narrower:
        return "narrower"
    if broader:
        return "broader"
    # A deprecated predecessor is made obsolete, not folded in: no claim of a wider row.
    if "deprecates" in kinds:
        return "deprecates"
    if words & {"MODIFIED", "ADDED"}:
        return "modified"
    return "same"


def bridge(text: str, ids: set[str]) -> dict[str, str]:
    """5.0.0 id -> its full bridge tag. The YAML parser joins folded lines; every ASVS id must have one tag."""
    document = yaml.safe_load(text)
    tags: dict[str, str] = {}
    for key, value in document.items():
        match = _V5_KEY.fullmatch(str(key))
        if match is None or not isinstance(value, dict) or not isinstance(value.get("tag-v4.0.3"), str):
            raise SystemExit(f"unexpected bridge entry {key!r}")
        tag = " ".join(value["tag-v4.0.3"].split())
        try:
            predecessors(tag)
        except ValueError as exc:
            raise SystemExit(f"bridge entry {key}: {exc}") from None
        tags[match.group(1)] = tag
    if set(tags) != ids:
        raise SystemExit(f"bridge ids differ from ASVS: missing {sorted(ids - set(tags))}, extra {sorted(set(tags) - ids)}")
    return tags


def opencre_asvs() -> dict[str, list[str]]:
    """ASVS 4.0.3 id -> the CRE ids OpenCRE links to it."""
    links: dict[str, list[str]] = {}
    page, pages = 1, 1
    while page <= pages:
        data = json.loads(fetch(f"{OPENCRE_API}/standard/ASVS?page={page}"))
        pages = int(data["total_pages"])
        for entry in data["standards"]:
            if f"/{OPENCRE_ASVS_VERSION}/" not in entry.get("hyperlink", ""):
                raise SystemExit(f"OpenCRE ASVS entry {entry['sectionID']} is not ASVS {OPENCRE_ASVS_VERSION}")
            links.setdefault(entry["sectionID"].lstrip("V"), []).extend(curated_cres(entry))
        page += 1
    return links


def curated_cres(entry: dict[str, Any]) -> list[str]:
    """The CRE ids that one OpenCRE ASVS entry links by curation."""
    return [link["document"]["id"] for link in entry["links"]
            if link["document"]["doctype"] == "CRE" and link["ltype"] == CURATED]


def requirement(level: int, tag: str, asvs4: dict[str, list[str]]) -> dict[str, Any]:
    """One 5.0.0 entry. Each 4.0.3 predecessor keeps its own link and CREs; ``cre`` is their union."""
    edges = {v4: {"link": link, "cre": sorted(set(asvs4.get(v4, [])))} for v4, link in predecessors(tag).items()}
    return {
        "level": level,
        "bridge": tag,
        "relation": relation(tag),
        "asvs_4_0_3": edges,
        "cre": sorted({cre for edge in edges.values() for cre in edge["cre"]}),
    }


def reference(name: str, section: str) -> str:
    prefix = STANDARDS[name]
    if prefix == "CWE":
        return f"CWE-{section}"
    if prefix == "WSTG":
        return section
    return f"{prefix}:{section}"


def cre_record(cre_id: str) -> tuple[str, list[str], dict[str, str]]:
    data = json.loads(fetch(f"{OPENCRE_API}/id/{cre_id}"))["data"]
    refs: list[str] = []
    hyperlinks: dict[str, str] = {}
    for link in data.get("links", []):
        document = link["document"]
        if document["doctype"] == "CRE" or document["name"] not in STANDARDS or link["ltype"] != CURATED:
            continue
        section = document.get("sectionID") or document.get("section") or ""
        if not section:
            continue
        ref = reference(document["name"], section)
        refs.append(ref)
        if document.get("hyperlink") and STANDARDS[document["name"]] in ("WSTG", "CS"):
            hyperlinks[ref] = document["hyperlink"]
    return data["name"], sorted(set(refs)), hyperlinks


def build() -> dict[str, Any]:
    levels = asvs_requirements(json.loads(pinned(ASVS_JSON_URL, ASVS_JSON_SHA256)))
    tags = bridge(pinned(BRIDGE_URL, BRIDGE_SHA256).decode(), set(levels))
    asvs4 = opencre_asvs()
    cres: dict[str, dict[str, Any]] = {}
    hyperlinks: dict[str, str] = {}
    requirements: dict[str, Any] = {}
    for req_id in sorted(levels, key=lambda r: tuple(int(p) for p in r.split("."))):
        entry = requirement(levels[req_id], tags[req_id], asvs4)
        for cre in entry["cre"]:
            if cre not in cres:
                name, refs, links = cre_record(cre)
                cres[cre] = {"name": name, "refs": refs}
                hyperlinks.update(links)
        requirements[req_id] = entry
    return {
        "note": "Leads for gap analysis and test planning, not evidence. Status lives in asvs-verification.md.",
        "sources": {
            "asvs": {"version": "5.0.0", "tag": ASVS_TAG, "url": ASVS_JSON_URL, "sha256": ASVS_JSON_SHA256},
            "bridge": {"tag": ASVS_TAG, "url": BRIDGE_URL, "sha256": BRIDGE_SHA256},
            "opencre": {
                "api": OPENCRE_API,
                "asvs_version_mapped": OPENCRE_ASVS_VERSION,
                "retrieved": datetime.date.today().isoformat(),
                "license": "CC0-1.0",
                "link_type": CURATED,
            },
        },
        "requirements": requirements,
        "cres": dict(sorted(cres.items())),
        "hyperlinks": dict(sorted(hyperlinks.items())),
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").partition("\n")[0])
    parser.add_argument("--output", type=Path, default=OUTPUT)
    args = parser.parse_args(argv)
    data = build()
    args.output.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {args.output} ({len(data['requirements'])} requirements, {len(data['cres'])} CREs)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
