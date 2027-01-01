# Outside sources

An outside source is a site that has items PRKS can describe, play or save,
such as the Internet Archive, arXiv, Gallica and HathiTrust. Each source is one adapter that ships with PRKS.
Adapters live in `backend/domain/sources/`. The rest of PRKS asks an adapter
what it can do and never asks which one it is.

The video sites (`backend/domain/works/video_sites.py`) are no sources: they
have players only, and nothing to describe or save.

## The parts

| Part | Where |
|---|---|
| The interface | `backend/domain/sources/interface.py` |
| The list of sources, and everything the server asks them | `backend/domain/sources/registry.py` |
| One module for each source | `backend/domain/sources/internet_archive.py`, `arxiv.py`, `gallica.py`, `hathitrust.py` |
| What adapters share: XML without a DTD, the names of Creative Commons licences | `backend/domain/sources/records.py` |
| The limits of each source, for the whole server | `backend/domain/sources/ledger.py`, `backend/db/schema/035_outbound.sql` |
| The address rules in the browser | `frontend-app/src/domain/sources.ts`; `generated/sources.ts` is written by `scripts/write_sources.py` |
| The two routes | `POST /api/sources/describe`, `POST /api/processing-items/from-source` |
| What New File shows | `features/create-forms/new-file/NewFileItem.vue` |
| "Save a copy in PRKS" on the page of a Work | `features/work/pdf-file/SaveCopy.vue` |

## What an adapter declares

`Source` is data and two functions.

| Field | Meaning |
|---|---|
| `id`, `name`, `name_in_text` | The stable key, the name, and the name inside a sentence ("the Internet Archive") |
| `hosts` | Every host that an address, the page, the player or a picture of the source can have |
| `addresses` | The forms of address, as data: a pattern for the path, an optional query field, and how the identifier is made of them |
| `written` | The forms that people write without an address, such as `arXiv:2301.00001`, as data. The address field reads them before a DOI |
| `version` | What ends an identifier that names one version. Two versions of an item are the same item when PRKS looks for a duplicate |
| `pattern`, `page` | What a whole identifier looks like, and the page of an item |
| `other_pages` | The page of identifiers that have another form, such as the number of a record instead of a volume |
| `services` | One `outbound.Service` for each kind of request: hosts, content type, time and size limits, requests at once, and the domain a download may be redirected to |
| `limit` | What the site permits to this PRKS as a whole: the time between two requests, and the requests at once |
| `describe(id)` | One normalized `Item`, or None when there is no such public item |
| `open_pdf(item, pdf)` | The PDF as a stream. Only with `saving = "automatic"` |

Capabilities, also data:

| Field | Meaning |
|---|---|
| `saving` | `automatic`: PRKS may download the PDF. `by_hand`: a person downloads it and gives it to PRKS. `none`: it cannot be saved |
| `player` | The viewer of the source for a frame, with its one origin, and how it starts by itself or at a time |
| `has_parts` | An item holds recordings or volumes, and one of them can be kept alone (`<item>/<part>`) |
| `keeps_doc_type` | An item can be a book or another cited kind, so it is not always a video |

`Source.saving` is the most a source permits. `Item.saving` says what is so for
one item, and `why_not` gives the reason from a fixed list: `lent`, `closed`,
`no_pdf`, `not_by_program`, `not_public` (the source does not call it public
domain), `issue` (a whole periodical: one issue has to be named), `volume` (a
record with several volumes or copies), `members` (only members get the whole PDF) or
`search_only`. `Item.view` says who can read the whole item at the source, when
that differs between its items. The texts for the reasons are in the catalog of
the browser, so an adapter answers no sentence of its own.

## Rules

- **No name outside the adapter.** `tests/test_sources.py` fails when code
  outside it compares a source by name. Add a capability instead.
- **One copy of the address rules.** The server owns them, and
  `scripts/write_sources.py` writes them for the browser. A pattern uses only
  what Python and JavaScript read alike: no flag and no named group. Both read
  `tests/fixtures/sources.json`.
- **Requests** go through `backend/runtime/outbound.py`, to declared hosts,
  with an address that is built from the checked identifier. A test fails when
  an adapter uses a host that no service of it declares.
- **The limit holds for all processes.** It is counted in
  `prks.outbound_limits` and `prks.outbound_places`. After 429 or 503 the
  source is left alone for the time of `Retry-After`. When the database cannot
  count, nothing is sent.
  A picture at a host of the source counts too, wherever PRKS loads it.
- **Text from outside is plain text.** `lookup.plain_text` removes markup. Parse
  XML with `records.xml_root`: it refuses a DTD, so there are no entities and no
  external references.
- **Never pass a sign-in, a block, a CAPTCHA or a licence.** When a site stops
  programs, use `by_hand`.
- **Logs** name the source only: no address, no identifier and no title.

## Versions

`Item.id` is the identifier that PRKS keeps. An address without a version gets
the one of the newest version, and `Item.version` shows it before saving. An
address with a version stays at that version. Say a fact only of the version it
belongs to: arXiv tells the licence of the newest version, so an earlier one has
“Rights unknown”.

A source can ask for several requests with a wait between them. Then an answer
that does not change, such as a licence or a size, may stay in memory for an
hour, so that saving does not ask for it again. `outbound.length` reads the size
of a file without its bytes.

## The sources

| Source | Saving | Its rules | What to know |
|---|---|---|---|
| Internet Archive | `automatic`; a book that is only lent cannot be saved | <https://archive.org/about/terms.php> | Has a player and items with several recordings |
| arXiv | `automatic` | <https://info.arxiv.org/help/api/tou.html> | One request every three seconds and one connection, for all of PRKS. A description needs three requests, so it takes some seconds. The rules permit to store an e-print for personal use and for research. To serve it to others needs its licence, so the licence stands before the choice, and a copy is for members of the Library only |
| Gallica | `by_hand`, only when the record says public domain | <https://api.bnf.fr/fr/conditions-dutilisation-et-quotas-des-api-gallica> | The record and the picture come from `openapi.bnf.fr`, the gateway of the library for programs. Its pages name no address for a PDF, and `gallica.bnf.fr` answers a program with a block page (checked on 2026-12-31). A periodical is not one document, and a sound has no PDF |
| HathiTrust | `by_hand`, never for a volume that can only be searched | <https://www.hathitrust.org/acceptable-use> | Programs may ask the Bibliographic API for single records (`catalog.hathitrust.org/api`) and nothing else: no page, picture, text or PDF. The record says which volumes Google digitized; only members get a whole PDF of these. A record with several volumes is not one document. The viewer is not offered inside PRKS: its host blocks programs, so a frame could not be tested (checked on 2027-01-01) |

## How a PDF is saved

1. The server asks `describe` again and takes only a file that the item offers
   now, whatever the browser sent.
2. The stream takes the path of an upload into Files for Processing: `%PDF-`
   check, size limit, malware scan, checksum and duplicate check. The
   `Idempotency-Key` of the request is the key of the item, so a second try
   repeats a failed download and finds a finished one. A broken download leaves
   no item.
3. The browser imports the item as a new Work, or gives it to a Work that is
   there. The server accepts the second only when the Work has no file, or shows
   the player of the same item.

The PDF keeps `origin_source`, `origin_ref`, `origin_url`, `origin_version` and
`origin_rights` in `prks.assets`; its date is the date of the asset. A repaired
copy keeps them, and another PDF in its place has none. With `by_hand` the
browser says where the PDF is from, so this is the statement of the person who
added it. The server accepts it for a source with `by_hand` only.

## Add a source

1. Read the rules of the site: what a program may ask, how often, and whether it
   may download. Write the address of those rules in the module.
2. Save real answers of the site as fixtures: a normal item, one that is not
   found, one that is restricted, a broken answer, one that is too large, and
   429.
3. Write `backend/domain/sources/<name>.py` with one `SOURCE`, and add it to
   `SOURCES` in `registry.py`.
4. Run `python scripts/write_sources.py`.
5. Add the addresses to `tests/fixtures/sources.json`, and write
   `tests/test_source_<name>.py` with the fixtures.
6. Add a text only when the source needs a new reason or a new kind of rights.
7. Add its rows to `docs/threat-model.md` §5.2 and its hosts to
   `docs/wiki/Security-and-Operations.md`.
8. Try at least three real items by hand. Tests never contact the site.

New File, citations, the offline queue, the player, the routes and the content
security policy need no change. `tests/source_fixtures.py` has two invented
sources, one `automatic` and one `by_hand`; the tests take them through
every step.
