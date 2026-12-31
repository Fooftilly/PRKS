# Outside sources

An outside source is a site that has items PRKS can describe, play or save,
such as the Internet Archive. Each source is one adapter that ships with PRKS.
Adapters live in `backend/domain/sources/`. The rest of PRKS asks an adapter
what it can do and never asks which one it is.

The video sites (`backend/domain/works/video_sites.py`) are no sources: they
have players only, and nothing to describe or save.

## The parts

| Part | Where |
|---|---|
| The interface | `backend/domain/sources/interface.py` |
| The list of sources, and everything the server asks them | `backend/domain/sources/registry.py` |
| One module for each source | `backend/domain/sources/internet_archive.py` |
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
| `pattern`, `page` | What a whole identifier looks like, and the page of an item |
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
`no_pdf` or `not_by_program`. The texts for the reasons are in the catalog of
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
  XML without entities, a DTD or external references.
- **Never pass a sign-in, a block, a CAPTCHA or a licence.** When a site stops
  programs, use `by_hand`.
- **Logs** name the source only: no address, no identifier and no title.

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
