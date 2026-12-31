"""Invented outside sources: what a new adapter needs, and nothing of PRKS knows them."""

from __future__ import annotations

import io
import json
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, Optional
from unittest import mock

from backend.domain.sources import registry
from backend.domain.sources.interface import AddressRule, Item, Part, Pdf, Player, Source
from backend.runtime import outbound

LIMIT = outbound.Limit("lantern", at_once=1, seconds_between=0)
ASK = outbound.Service("Lantern Library", hosts=("api.lantern.example",), timeout_seconds=5, max_answer_bytes=4096,
                       concurrency=1, accept="application/json", user_agent="PRKS", limit=LIMIT)
GET = outbound.Service("Lantern Library PDF", hosts=("files.lantern.example",), timeout_seconds=5, max_answer_bytes=0,
                       concurrency=1, accept="application/pdf", user_agent="PRKS", limit=LIMIT)


def _describe(identifier: str) -> Optional[Item]:
    body = outbound.fetch(ASK, f"https://api.lantern.example/{identifier}.json")
    if body is None:
        return None
    said = json.loads(body)
    return Item(identifier, "book", {"title": said["title"], "doc_type": "book", "author_text": "Ada Lantern"},
                rights="public", version="v2", parts=(Part(f"{identifier}/1", "1", "Volume one"),),
                pdfs=(Pdf("whole.pdf", size=9),), saving="automatic", playable=True)


#: Player, parts, books, and PDFs that PRKS may download.
LANTERN = Source(
    id="lantern", name="Lantern Library", hosts=("lantern.example",),
    addresses=(AddressRule("read", "{query}", query="book"), AddressRule(r"b/([^/]+)/([^/]+)", "{1}/{2}"),
               AddressRule(r"b/([^/]+)", "{1}")),
    pattern=r"[a-z]{3,20}(?:/[0-9])?", page="https://lantern.example/b/{id}",
    player=Player("https://view.lantern.example/{id}", start="t={seconds}"),
    limit=LIMIT, services=(ASK, GET), describe=_describe,
    open_pdf=lambda item, pdf: outbound.download(GET, f"https://files.lantern.example/{item.id}/{pdf.name}"),
    saving="automatic", has_parts=True, keeps_doc_type=True)

#: No program may take its PDFs, and it has no player.
VAULT = Source(
    id="vault", name="Paper Vault", hosts=("vault.example",), addresses=(AddressRule(r"id/([^/]+)", "{1}"),),
    pattern=r"[a-z]+\.[0-9]+", page="https://vault.example/id/{id}", limit=outbound.Limit("vault", at_once=1), services=(),
    describe=lambda identifier: Item(identifier, "book", {"title": "Vault book"}, rights="public", saving="by_hand",
                                     why_not="not_by_program"),
    saving="by_hand")


def registered() -> Any:
    return mock.patch.dict(registry.SOURCES, {LANTERN.id: LANTERN, VAULT.id: VAULT})


@contextmanager
def invented(pdf: bytes = b"%PDF-1.7\n", *, answer: Any = None) -> Iterator[list[str]]:
    """Both sources are registered and answer from here; yields the addresses that were asked for."""
    asked: list[str] = []

    def ask(service: outbound.Service, url: str) -> None:
        assert url.split("/")[2] in service.hosts, url
        asked.append(url)
        if isinstance(answer, Exception):
            raise answer

    def fetch(service: outbound.Service, url: str) -> bytes:
        ask(service, url)
        return b'{"title": "Lamps and lanterns"}'

    @contextmanager
    def download(service: outbound.Service, url: str) -> Iterator[outbound.Download]:
        ask(service, url)
        yield outbound.Download(io.BytesIO(pdf), len(pdf), service.name)

    with registered(), mock.patch.object(outbound, "fetch", fetch), \
            mock.patch.object(outbound, "download", download):
        yield asked
