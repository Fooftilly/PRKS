"""The one rule for a new Work's fields, for every create path.

HTTP create, BibTeX and RIS import, the ``CREATE_WORK`` operation and the
Processing import all build their :class:`~backend.domain.works.commands.NewWork`
here, so a value one path refuses no other path stores.
"""

from __future__ import annotations

from typing import Any, Optional

from backend.domain.works import metadata_rules, note_rules

#: The fields of a new Work and their defaults.
NEW_WORK_DEFAULTS: dict[str, Any] = {
    "title": "", "status": "Not Started", "abstract": "", "text_content": "", "published_date": "",
    "stored_key": "", "author_text": "", "year": "", "publisher": "", "location": "", "edition": "",
    "journal": "", "volume": "", "issue": "", "pages": "", "isbn": "", "doi": "", "doc_type": "article",
    "source_kind": "", "source_url": "", "source_mime": "", "thumb_url": "", "provider": "",
    "provider_id": "", "urldate": "", "thumb_page": None, "private_notes": "",
    "copy_kind": "", "copy_place": "", "borrowed_until": "",
}

UNTITLED = "Untitled"

_BIBLIOGRAPHIC = ("year", "published_date", "edition", "publisher", "location", "journal", "volume",
                  "issue", "pages", "isbn", "doi")
_COPY = ("copy_kind", "copy_place", "borrowed_until")
_TEXT = ("title", "abstract", "author_text", *_COPY, *_BIBLIOGRAPHIC)
_NOTES = {"text_content": note_rules.RESEARCH_OPERATION, "private_notes": note_rules.PRIVATE_OPERATION}


def new_work_fields(**fields: Any) -> dict[str, Any]:
    """``fields`` over :data:`NEW_WORK_DEFAULTS`; an unknown name or a missing title is ``TypeError``."""
    unknown = sorted(set(fields) - set(NEW_WORK_DEFAULTS))
    if unknown:
        raise TypeError("unknown Work fields: " + ", ".join(unknown))
    if "title" not in fields:
        raise TypeError("a new Work needs a title")
    return {**NEW_WORK_DEFAULTS, **fields}


def check(fields: dict[str, Any]) -> None:
    """Refuse with ``ValueError`` a value the metadata edit would refuse; ``fields`` may be any subset."""
    for name, value in fields.items():
        if isinstance(value, str) and "\x00" in value:
            raise ValueError("%s cannot contain NUL" % name)
        if name in _NOTES:
            try:
                note_rules.validate_text(_NOTES[name], _note(name, value))
            except ValueError:
                raise ValueError("%s is too long or contains invalid characters" % name) from None
            continue
        if name not in metadata_rules.SYNCED_FIELDS or name == "doc_type":
            continue
        if not metadata_rules.is_valid_field_value(name, value):
            if name in metadata_rules.FIELD_ALLOWLISTS or name in metadata_rules.FIELD_CODECS:
                raise ValueError("%s is not a valid value for %s" % (value, name))
            raise ValueError("%s exceeds the maximum supported length" % name)


def _text(value: Any) -> str:
    return str(value or "").strip()


def _note(name: str, value: Any) -> str:
    """The body a new Work stores: a Research Note keeps its whitespace."""
    return str(value or "") if name == "text_content" else _text(value)


def _checked(fields: dict[str, Any], url: Optional[str]) -> tuple[dict[str, str], str]:
    text = {name: _text(fields[name]) for name in _TEXT}
    status = _text(fields["status"]) or "Not Started"
    check({**text, "status": status, "source_url": _text(url),
           **{name: fields[name] for name in _NOTES}})
    return text, status


def check_new(fields: dict[str, Any], url: Optional[str] = None) -> None:
    """Refuse with ``ValueError`` the :func:`new_work_fields` that :func:`record` refuses."""
    _checked(fields, url)


def record(fields: dict[str, Any], *, asset: Any = None, url: Optional[str] = None,
           work_id: Optional[str] = None, manifestation_id: Optional[str] = None,
           asset_id: Optional[str] = None, fallback_title: str = UNTITLED) -> Any:
    """The ``commands.NewWork`` of :func:`new_work_fields` ``fields``; ``ValueError`` for a refused value.

    Text is stripped. A blank title is ``fallback_title``; a blank access date
    or private note is not set. ``url`` is the citation URL, which a stream
    has none of: its URL is its identity. Ids left out are minted.
    """
    from backend.domain.entity_ids import generate
    from backend.domain.works import commands

    text, status = _checked(fields, url)
    bibliographic: dict[str, Optional[str]] = {name: text[name] for name in _BIBLIOGRAPHIC}
    bibliographic["urldate"] = _text(fields["urldate"]) or None
    bibliographic["doc_type"] = metadata_rules.normalize_doc_type(fields["doc_type"])
    stream = asset is not None and isinstance(asset.source, commands.Stream)
    return commands.NewWork(
        work_id=work_id or generate("W"),
        manifestation_id=manifestation_id or generate("MF"),
        title=text["title"] or fallback_title.strip() or UNTITLED,
        status=status,
        abstract=text["abstract"],
        author_text=text["author_text"],
        copy={name: text[name] for name in _COPY},
        bibliographic=bibliographic,
        citation_url=None if stream else _text(url) or None,
        asset_id=(asset_id or generate("AS")) if asset is not None else None,
        asset=asset,
        research_note=_note("text_content", fields["text_content"]) or None,
        private_note=_note("private_notes", fields["private_notes"]) or None,
    )
