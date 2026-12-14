"""Write ``docs/asvs-crosswalk.json``: ASVS 5.0.0 requirements to OpenCRE and the standards it links.

OpenCRE maps ASVS 4.0.3 only. The bridge to 5.0.0 is the ASVS project's own
``mapping_v5.0.0_to_v4.0.3.yml``. Every 5.0.0 row keeps the bridge tag, so a
reader sees whether the 4.0.3 text was moved unchanged, modified, split or
merged, or whether the row was added in 5.0.0 and has no mapping.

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

_BRIDGE_ENTRY = re.compile(r"^v5\.0\.0-(\d+\.\d+\.\d+):\n  tag-v4\.0\.3: (.+)$", re.M)
_V4_ID = re.compile(r"v4\.0\.3-(\d+\.\d+\.\d+)")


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


def relation(tag: str) -> str:
    """How the 5.0.0 row relates to the 4.0.3 rows named in its bridge tag."""
    words = tag.upper()
    if not _V4_ID.search(tag):
        return "unmapped"
    if "SPLIT FROM" in words:
        return "narrower"
    if "MERGED" in words or "COVERS" in words:
        return "broader"
    if "MODIFIED" in words or "ADDED" in words:
        return "modified"
    return "same"


def bridge(text: str) -> dict[str, str]:
    return {match.group(1): match.group(2).strip() for match in _BRIDGE_ENTRY.finditer(text)}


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
            ids = [link["document"]["id"] for link in entry["links"] if link["document"]["doctype"] == "CRE"]
            links.setdefault(entry["sectionID"].lstrip("V"), []).extend(ids)
        page += 1
    return links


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
    tags = bridge(pinned(BRIDGE_URL, BRIDGE_SHA256).decode())
    asvs4 = opencre_asvs()
    cres: dict[str, dict[str, Any]] = {}
    hyperlinks: dict[str, str] = {}
    requirements: dict[str, Any] = {}
    for req_id in sorted(levels, key=lambda r: tuple(int(p) for p in r.split("."))):
        tag = tags.get(req_id, "")
        v4_ids = _V4_ID.findall(tag)
        cre_ids = sorted({cre for v4 in v4_ids for cre in asvs4.get(v4, [])})
        for cre in cre_ids:
            if cre not in cres:
                name, refs, links = cre_record(cre)
                cres[cre] = {"name": name, "refs": refs}
                hyperlinks.update(links)
        requirements[req_id] = {
            "level": levels[req_id],
            "bridge": tag,
            "relation": relation(tag),
            "asvs_4_0_3": v4_ids,
            "cre": cre_ids,
        }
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
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--output", type=Path, default=OUTPUT)
    args = parser.parse_args(argv)
    data = build()
    args.output.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {args.output} ({len(data['requirements'])} requirements, {len(data['cres'])} CREs)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
