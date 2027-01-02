"""The BibLaTeX entry formatter.

``format_bibtex`` turns a citation record, its credits and the Library's
export profile into one entry (``backend.domain.works.citation`` reads the
inputs). It reads no store, so equal inputs give byte-identical text.

Metadata is plain text. Each field kind has its own writer: text and list
items (names, places) show every TeX-special character as a symbol, URLs and
valid DOIs stay verbatim, a DOI that ``doi`` cannot hold goes to ``note`` as
text, and cite keys keep only safe characters.
"""

from __future__ import annotations

import datetime
import re
import unicodedata
from typing import Any, Dict, List, Optional

from backend.domain.people import role_rules
from backend.domain.works.archive_place import archive_place
from backend.domain.works.credits import whole_author_list
from backend.domain.works.identifiers import DOI_RE, doi_name
from backend.domain.works.rules import normalize_doc_type

# Types whose container (the Work's ``journal``) is a book or proceedings title.
BOOKTITLE_TYPES = frozenset({"inbook", "incollection", "inproceedings"})
# Types whose issuing body (the Work's ``publisher``) is an institution.
INSTITUTION_TYPES = frozenset({"mastersthesis", "phdthesis", "techreport"})

# Characters a BibTeX entry key may keep: Unicode word characters, "-", "."
# and ":". Everything else either ends the key or is read as entry structure.
_CITE_KEY_UNSAFE_RE = re.compile(r"[^\w\-.:]")


def _biblatex_places(raw: Any) -> List[str]:
    """The place names of a ``;``-separated location, for the BibLaTeX list field."""
    if raw is None:
        return []
    s = str(raw).strip()
    if not s:
        return []
    parts: List[str] = []
    # Plain str.split: the per-segment strip below already absorbs the
    # whitespace a r"\s*;\s*" pattern would have consumed, without its
    # super-linear backtracking on long whitespace runs.
    for seg in s.split(";"):
        seg = re.sub(r"\s+", " ", seg.strip())
        if seg:
            parts.append(seg)
    return parts


def _format_biblatex_person_name(last_name: Any, first_name: Any) -> Optional[str]:
    """BibTeX/BibLaTeX author fragment: 'Family, Given' when both exist; else single name, no stray comma."""
    ln = str(last_name or "").strip()
    fn = str(first_name or "").strip()
    if ln and fn:
        return f"{ln}, {fn}"
    if ln:
        return ln
    if fn:
        return fn
    return None


def _bibtex_cite_key_part(text: Any) -> str:
    """``text`` with every character an entry key cannot safely hold removed.

    A key ends at whitespace or a comma, braces and quotes delimit the
    entry, and ``\\ # % ' ( ) = @ ~`` are read as structure by BibTeX,
    Biber or ``\\cite``. Unicode letters and digits (NFC, so a
    decomposed accent is kept), ``_``, ``-``, ``.`` and ``:`` remain.
    """
    return _CITE_KEY_UNSAFE_RE.sub("", unicodedata.normalize("NFC", str(text or "")))


def _cite_key_part_from_credit(credit: str) -> str:
    """Key part of one free-text Person credit: the family name of
    ``Family, Given``, else the last word of ``Given Family``; "" for none."""
    if "," in credit:
        words = credit.split(",", 1)[0].split()
        return _bibtex_cite_key_part(words[0]) if words else ""
    words = credit.split()
    return _bibtex_cite_key_part(words[-1]) if words else ""


def _biblatex_cite_key_part_from_person(p: dict) -> str:
    """First segment for cite key: prefer family name, else given / mononym, else
    the credit name the role exports under; "" when none is usable."""
    for name in (p.get("last_name"), p.get("first_name")):
        words = str(name or "").split()
        part = _bibtex_cite_key_part(words[0]) if words else ""
        if part:
            return part
    return _cite_key_part_from_credit(str(p.get("credit_name") or "").strip())


def _biblatex_role_name(p: dict) -> str:
    """The name a role row exports: its credit name, else the Person's; "" for none."""
    credit = (p.get("credit_name") or "").strip()
    if credit:
        return credit
    return _format_biblatex_person_name(p.get("last_name"), p.get("first_name")) or ""


def _biblatex_names_for_role(roles: List[dict], role_type: str) -> List[str]:
    out: List[str] = []
    for p in roles:
        if p.get("role_type") != role_type:
            continue
        nm = _biblatex_role_name(p)
        if nm:
            out.append(nm)
    return out


# Plain-text characters TeX reads as markup, written as the symbols they show.
_TEXT_REPLACEMENTS = {
    "\\": r"\textbackslash{}",
    "&": r"\&",
    "#": r"\#",
    "$": r"\$",
    "%": r"\%",
    "_": r"\_",
    "~": r"\textasciitilde{}",
    "^": r"\textasciicircum{}",
}
_NAME_AND_RE = re.compile(r"(?:^|\s)and(?:\s|$)", re.IGNORECASE)
# Characters a verbatim field cannot hold as they are: a brace would end the
# field, and whitespace or a backslash is no part of a URL.
_VERBATIM_UNSAFE_RE = re.compile(r"[{}\\\s]")
# A valid DOI that ``doi`` cannot hold: a verbatim field has no escape for
# these, and a percent-encoded DOI is another DOI.
_DOI_UNREPRESENTABLE_RE = re.compile(r"[{}\\]")
_NOTE_SPACE_RE = re.compile(r"[^\S\x00-\x08\x0e-\x1f\x7f-\x9f]+")


def _bibtex_text(value: Any, *, ligatures: bool = False) -> str:
    """``value`` as plain text in a braced field: every TeX-special character is a symbol.
    With ``ligatures`` a ``--`` stays as typed, as numbers and page ranges are written."""
    s = str(value) if value is not None else ""
    # BibTeX counts a brace whatever precedes it, so \{ and \} are only
    # safe in pairs: a lone "}" would end the field and a lone "{" swallow
    # the rest of the entry. A brace without its partner is written as the
    # LaTeX symbol, whose own braces balance.
    opened: List[int] = []
    unpaired: set[int] = set()
    for index, char in enumerate(s):
        if char == "{":
            opened.append(index)
        elif char == "}":
            if opened:
                opened.pop()
            else:
                unpaired.add(index)
    unpaired.update(opened)
    out: List[str] = []
    for index, char in enumerate(s):
        if char in "{}":
            if index in unpaired:
                out.append(r"{\textbraceleft}" if char == "{" else r"{\textbraceright}")
            else:
                out.append("\\" + char)
        else:
            # TeX reads two of these as a dash or a quotation mark; {} keeps them apart.
            if not ligatures and char in "-`'" and s[index - 1:index] == char:
                out.append("{}")
            out.append(_TEXT_REPLACEMENTS.get(char, char))
    return "".join(out)


def _bibtex_place(value: Any) -> str:
    """One place of a list field; braced when it holds the word "and", which separates items."""
    text = _bibtex_text(value)
    return "{" + text + "}" if _NAME_AND_RE.search(str(value or "")) else text


def _bibtex_name(value: Any) -> str:
    """One name of a name list. Each comma part ("Family", "Given") is escaped on
    its own, so its braces pair within it and every comma stays one BibTeX reads,
    as PRKS does. A part that holds the word "and" is braced, so the name keeps its parts."""
    parts = str(value or "").split(",")
    return ",".join(_brace_name_part(_bibtex_text(part)) if _NAME_AND_RE.search(part) else _bibtex_text(part)
                    for part in parts)


def _brace_name_part(part: str) -> str:
    core = part.strip()
    lead = part[:len(part) - len(part.lstrip())]
    return lead + "{" + core + "}" + part[len(lead) + len(core):]


_ACCESS_DATE_RE = re.compile(r"(\d{4})-(\d{1,2})-(\d{1,2})")


def _bibtex_whole_date(value: Any) -> str:
    """A stored date as ``YYYY-MM-DD``; "" unless it is a whole calendar date.

    ``urldate`` is free text, and Biber drops a date field it cannot parse."""
    match = _ACCESS_DATE_RE.fullmatch(str(value or "").strip())
    if not match:
        return ""
    try:
        return datetime.date(*(int(part) for part in match.groups())).isoformat()
    except ValueError:
        return ""


def _bibtex_verbatim(value: Any) -> str:
    """A URL for a verbatim field: kept as typed, unsafe characters percent-encoded."""
    return _VERBATIM_UNSAFE_RE.sub(lambda m: "".join(f"%{b:02X}" for b in m.group().encode("utf-8")),
                                   str(value or "").strip())


def _bibtex_doi(value: Any) -> tuple[str, str]:
    """``(doi, note)`` for a stored DOI: a valid DOI ``doi`` can hold, else a note."""
    text = str(value or "").strip()
    if not text:
        return "", ""
    doi = doi_name(text)
    if doi is None or not DOI_RE.fullmatch(doi):
        return "", "Invalid DOI: " + text
    if _DOI_UNREPRESENTABLE_RE.search(doi):
        return "", "DOI not representable in BibTeX: " + doi
    return doi, ""


def _ascii_note_part(part: str) -> str:
    """``part`` with whitespace runs as one space and every other character outside printable ASCII as ``[U+XXXX]``."""
    # pdfLaTeX without extra setup stops on a character it has no glyph for. "[" is
    # marked too, so every "[U+" in the note is a marker.
    text = _NOTE_SPACE_RE.sub(" ", part).strip()
    return "".join(c if " " <= c <= "~" and c != "[" else f"[U+{ord(c):04X}]" for c in text)


def _bibtex_note(parts: List[str]) -> str:
    """Note parts as one ASCII text field, joined with ``; ``."""
    joined = "; ".join(_ascii_note_part(part) for part in parts)
    return _bibtex_text(joined)


def _paper_copy(work: dict) -> str:
    """Where the paper copy is and until when it is borrowed, for BibLaTeX's ``library``; "" for none."""
    if not work.get("copy_kind"):
        return ""
    until = work.get("borrowed_until")
    return ", ".join(part for part in (str(work.get("copy_place") or "").strip(),
                                       f"borrowed until {until}" if until else "") if part)


def _natural_name(name: str) -> str:
    """``Family, Given`` or ``Family, Suffix, Given`` as it reads in a sentence."""
    parts = [part.strip() for part in name.split(",")]
    return " ".join(filter(None, (parts[-1], *parts[:-1]))) if len(parts) in (2, 3) else name


def format_bibtex(work: dict, roles: List[dict], export_fields: Dict[str, bool],
                  *, video: bool) -> str:
    """One BibLaTeX entry from a citation record, its credits and the export profile.

    ``work`` is the Work-shaped citation record (``citation_record``),
    ``roles`` the citation Manifestation's credits as Person rows with
    ``role_type`` and ``credit_name``, in role order, and
    ``export_fields`` the Library's ``bibtex_export_fields`` profile. Its
    ``journal`` key also governs ``booktitle``, and ``publisher`` also
    governs ``institution``.

    ``video`` is True when the citation Manifestation's primary Asset is
    an external stream: the stored source identity, not an inference from
    ``source_kind``, ``source_url`` or ``file_path``. A PDF's
    ``source_url`` is provenance, and a fileless PDF reads back on
    PostgreSQL with no ``source_kind`` at all, so neither may make a Work
    a video here (#690).
    """
    creators = role_rules.creators(roles)
    linked_authors = [name for name in map(_biblatex_role_name, creators) if name]
    editors = _biblatex_names_for_role(roles, "Editor")
    translators = _biblatex_names_for_role(roles, "Translator")
    introductions = _biblatex_names_for_role(roles, "Introduction")
    forewords = _biblatex_names_for_role(roles, "Foreword")
    afterwords = _biblatex_names_for_role(roles, "Afterword")
    interviewers = _biblatex_names_for_role(roles, "Interviewer")
    recipients = _biblatex_names_for_role(roles, "Recipient")

    # The visible Work credit line falls back to Author (text) when no
    # linked Author exists, and takes the authors who are not linked from it.
    # Preserve that credit in copied citations too.
    text_credit = str(work.get("author_text") or "").strip()
    # On a video, Author (text) is a channel/organization name, not
    # semicolon-delimited Person names. BibLaTeX needs it braced as one.
    corporate_credit = bool(text_credit) and not linked_authors and video
    text_authors = (
        [text_credit] if corporate_credit
        else [name.strip() for name in text_credit.split(";") if name.strip()]
    )
    whole_list = None if video else whole_author_list(text_credit, linked_authors)
    author_names = (
        [linked_authors[author] if isinstance(author, int) else author for author in whole_list] if whole_list
        else linked_authors or text_authors
    )

    # Year: prefer dedicated year field, fall back to published_date prefix
    year = work.get('year') or (work.get('published_date', '')[:4] if work.get('published_date') else None)

    # The key follows the first credit the author field shows: an Author
    # row that renders no name is skipped there, so it is skipped here,
    # and with none left both fall back to Author (text).
    named_creators = [p for p in creators if _biblatex_role_name(p)]
    first = whole_list[0] if whole_list else 0
    first_author_person = named_creators[first] if isinstance(first, int) and named_creators else None
    if first_author_person:
        first_author_last = _biblatex_cite_key_part_from_person(first_author_person) or "Unknown"
    elif text_authors:
        first_author_last = (
            _bibtex_cite_key_part(text_authors[0].split()[0]) if corporate_credit
            else _cite_key_part_from_credit(text_authors[0])
        ) or "Unknown"
    else:
        first_author_last = "Unknown"
    cite_key = first_author_last + (_bibtex_cite_key_part(year) or "UnknownYear")

    raw_dt = work.get("doc_type")
    if raw_dt is not None and str(raw_dt).strip() != "":
        entry_type = normalize_doc_type(raw_dt)
    else:
        entry_type = (
            "article"
            if work.get("journal")
            else "book"
            if work.get("publisher")
            else "misc"
        )

    # BibLaTeX has no entry type and no name field for these.
    written_type = {"interview": "Interview", "archival": "Letter" if recipients else "Archive document",
                    "film": "Film", "lecture": "Lecture"}.get(entry_type)
    if written_type:
        entry_type = "misc"

    esc = _bibtex_text

    def number(value: Any) -> str:
        return _bibtex_text(value, ligatures=True)

    def names(people: List[str]) -> str:
        # Each name on its own, so a brace in one cannot pair with a brace
        # in the next and hide the "and" between them.
        return " and ".join(_bibtex_name(name) for name in people)
    bf = export_fields

    def _export(key: str) -> bool:
        return bool(bf.get(key, True))

    bibtex = f"@{entry_type}{{{cite_key},\n"
    bibtex += f"  title = {{{esc(work['title'])}}},\n"
    if written_type:
        bibtex += f"  type = {{{written_type}}},\n"
    additions = [f"{words} {' and '.join(map(_natural_name, people))}" for words, field, people in (
        ("Interview by", "interviewer", interviewers), ("Letter to" if written_type == "Letter" else "Addressed to", "recipient", recipients)) if people and _export(field)]
    if additions:
        bibtex += f"  titleaddon = {{{esc('. '.join(additions))}}},\n"
    if author_names and _export("author"):
        if corporate_credit:
            author_value = "{" + esc(text_credit) + "}"  # BibLaTeX corporate name
        else:
            author_value = names(author_names)
        bibtex += f"  author = {{{author_value}}},\n"
    if editors and _export("editor"):
        bibtex += f"  editor = {{{names(editors)}}},\n"
    if translators and _export("translator"):
        bibtex += f"  translator = {{{names(translators)}}},\n"
    if introductions and _export("introduction"):
        bibtex += f"  introduction = {{{names(introductions)}}},\n"
    if forewords and _export("foreword"):
        bibtex += f"  foreword = {{{names(forewords)}}},\n"
    if afterwords and _export("afterword"):
        bibtex += f"  afterword = {{{names(afterwords)}}},\n"
    # Styles cite an interview, a letter or a lecture by its day. The day of an archive document stands before its Year field, as in CSL.
    day = _bibtex_whole_date(work.get("published_date")) if written_type else ""
    if written_type not in ("Letter", "Archive document") and year and not day.startswith(f"{year}-"):
        day = ""
    if (day or year) and _export("year"):
        # Biber takes the date before the year, and BibTeX reads only the year.
        bibtex += f"  year = {{{day[:4] or number(year)}}},\n"
        if day:
            bibtex += f"  date = {{{day}}},\n"
    if work.get('publisher') and _export("publisher"):
        issuer_field = "institution" if entry_type in INSTITUTION_TYPES else "publisher"
        bibtex += f"  {issuer_field} = {{{esc(work['publisher'])}}},\n"
    places = _biblatex_places(work.get("location"))
    if places and _export("location"):
        bibtex += f"  location = {{{' and '.join(_bibtex_place(place) for place in places)}}},\n"
    if work.get('edition') and _export("edition"):
        bibtex += f"  edition = {{{esc(work['edition'])}}},\n"
    if work.get('journal') and _export("journal"):
        container_field = "booktitle" if entry_type in BOOKTITLE_TYPES else "journal"
        bibtex += f"  {container_field} = {{{esc(work['journal'])}}},\n"
    if work.get('volume') and _export("volume"):
        bibtex += f"  volume = {{{number(work['volume'])}}},\n"
    if work.get('issue') and _export("number"):
        bibtex += f"  number = {{{number(work['issue'])}}},\n"
    if work.get('pages') and _export("pages"):
        bibtex += f"  pages = {{{number(work['pages'])}}},\n"
    if work.get('isbn') and _export("isbn"):
        bibtex += f"  isbn = {{{number(work['isbn'])}}},\n"
    place = ", ".join(filter(None, archive_place(work)))
    if place and _export("archive"):
        bibtex += f"  howpublished = {{{esc(place)}}},\n"
    shelf = _paper_copy(work)
    if shelf and _export("library"):
        bibtex += f"  library = {{{esc(shelf)}}},\n"
    notes: List[str] = []
    if _export("doi"):
        doi, invalid_doi = _bibtex_doi(work.get("doi"))
        if doi:
            bibtex += f"  doi = {{{doi}}},\n"
        if invalid_doi:
            notes.append(invalid_doi)
    # BibLaTeX: url + urldate for @online; optional url for other types (e.g. PDF saved from web).
    url = _bibtex_verbatim(work.get("source_url"))
    urldate = _bibtex_whole_date(work.get("urldate"))
    if _export("url"):
        if url:
            bibtex += f"  url = {{{url}}},\n"
        if urldate and (url or entry_type == "online"):
            bibtex += f"  urldate = {{{urldate}}},\n"
    if notes:
        bibtex += f"  note = {{{_bibtex_note(notes)}}},\n"
    if work.get('abstract') and _export("abstract"):
        bibtex += f"  abstract = {{{esc(work['abstract'])}}},\n"
    if work.get("my_summary") and _export("annotation"):
        bibtex += f"  annotation = {{{esc(work['my_summary'])}}},\n"
    bibtex += "}"
    return bibtex
