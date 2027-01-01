# Passages

A Passage quotes one place in one file. It stores the source text as it was
captured. It holds no interpretation: a reading of the quote belongs to the
record that uses the Passage.

A Passage is a neutral record. It becomes evidence, a quotation, a
definition or a counter-example through the record that refers to it.
Highlights stay lightweight; a Passage is optional.

## Model

`prks.passages` (`190_passages.sql`), ids `PS-…`. The domain is
`backend/domain/passages`, the routes are `backend/api/passages.py`.

| Group | Fields | Rule |
| --- | --- | --- |
| Source | `asset_id`, `source_sha256`, `page_index_start`, `page_index_end`, `page_label_start`, `page_label_end`, `quote`, `prefix`, `suffix`, `geometry`, `capture_method`, `capture_detail` | Written once. No route and no statement changes them. |
| Researcher | `title` | Edited with `base_revision`. `revision` counts its changes. |
| References | `annotation_id`, `corrects_passage_id` | Set at capture. Each clears when the record it names is deleted. |

A read also returns values that PRKS derives at read time: `work_id`,
`manifestation_id`, `asset_state`, `source_state`,
`current_page_label_start`, `current_page_label_end` and `corrected_by`.

## Source identity

The request names the Asset. The server takes everything else from its own
records in the create transaction. A `work_id`, `manifestation_id` or
`source_sha256` in the request is ignored.

- `asset_id` is the lineage identity: the file the Passage was captured on.
  PRKS never changes it.
- `work_id` is the Asset's Work. The composite foreign key keeps it current
  when a Work merge moves the Asset. `manifestation_id` is read from the
  Asset.
- `source_sha256` is the Asset's `document_sha256` at capture. It proves which
  bytes the Passage quotes. It is null when the Asset records no hash; the
  Passage is then identified by lineage only.

`source_state` compares the two. It is `current` while `source_sha256`
equals the Asset's `document_sha256`. A PDF replacement or repair puts another document
into the same Asset; the Passage then reads `replaced`. Its pages and
geometry describe bytes that the Asset no longer holds, so a client MUST
NOT jump to them or mark them. The Passage keeps every captured value.

## Anchor

- **Pages.** `page_index_start` and `page_index_end` are positions in the
  file, from 0. A Passage spans at most 50 pages of one Asset.
- **Page labels.** `page_label_start` and `page_label_end` are the labels
  the pages showed when the server captured the Passage. They never change.
  A captured label is as long as the page-label mapping makes it.
  `current_page_label_start` and `current_page_label_end` are the labels the
  pages show now. They are empty for a replaced file and when the server
  cannot read the stored file; the stored Passage still reads.
- **Text.** `quote` is the selected text as the reader gives it, at most
  10,000 characters. `prefix` and `suffix` are up to 200 characters of the text
  before and after it.
- **Geometry.** A list of `{page_index, rects}` in ascending page order.
  It marks the first and the last page of the Passage. A rectangle is
  `[x0, y0, x1, y1]` in the file's page coordinates, with `x0 < x1` and
  `y0 < y1`. A Passage holds at most 500 rectangles. The server stores each
  coordinate rounded to three decimal places and checks the corner order
  after rounding.

In an e-book `page_index_start` and `page_index_end` are the number of one
section of its spine, and a Passage stays inside that section. `geometry` is
empty, because the place of the words changes with the letter size. The page
labels are the printed pages of `capture_detail`. A project link gives the
`chapter` (`null` for a PDF).

A Markdown or plain text file has the same fields. `cfi` is empty, and the
sections are parts that only the reader makes from a long file. `chapter` is
the heading of a Markdown file, and the line or lines of a plain text.

## Capture provenance

`capture_method` says how the quote text was obtained. `capture_detail` is
an object whose keys the method owns (`rules.CAPTURE_DETAIL_KEYS`).

| Method | Quote text | Detail |
| --- | --- | --- |
| `pdf_text` | The PDF's own text layer, as selected | none |
| `transcription` | Typed by the researcher for a region | none |
| `reader_text` | The words marked in the reader of an e-book or a text file | `start`, `end`: characters in the section; `cfi`; `chapter`; `page_start`, `page_end`: printed pages, empty when the book has none |
| `ocr` | Reserved for OCR text (#49) | Refused (`capture_method_unavailable`) until #49 defines it |

A new method adds one entry to `CAPTURE_DETAIL_KEYS` and one value to the
column check.

## Server checks

A capture is refused when:

| Check | Code |
| --- | --- |
| The Asset is not in this Library | `source_not_found` (404) |
| The Asset is in the trash or is not a stored file | `source_unavailable` (409) |
| The file cannot be read as a PDF | `source_unreadable` (409) |
| A page is outside the file | `page_out_of_range` (400) |
| The pages, geometry, text, title, capture method or detail break a rule above | `invalid_…` (400) |
| `corrects_passage_id` names no Passage on the same Asset | `corrected_passage_not_found` (404) |
| `annotation_id` names no annotation on the same Asset | `annotation_not_found` (404) |
| The Asset holds 5,000 Passages | `too_many_passages` (409) |
| `base_document_version` is missing or not a string | `invalid_request` (400) |
| `base_document_version` is empty | `invalid_base_document_version` (400) |
| The file holds another document than `base_document_version` names | `source_changed` (409) |
| The page labels changed at each of three reads during the capture | `source_changed` (409) |

The request MUST send `base_document_version`: the `document_version` that
`GET /api/assets/{asset_id}/pages` named when the selection was made. That
read answers for each PDF file of a Work, with the page count and the label
of each page. When the labels together are longer than 1,000,000 characters,
`page_labels` is empty; a capture still stores the labels of its pages. `GET /api/works/{work_id}/page-labels` names the same value
for the Work's primary PDF only.
The server compares it with the Asset's document and does not store it. A
replacement between the selection and the capture refuses the capture, so
a quote is never stored on a document it was not selected from.

The server reads the pages before the transaction. The transaction holds
the Asset row and compares the page-label revision with what that read
saw. After a change of the labels alone it reads again, so the bounds, the
labels and `source_sha256` are of one document. The read opens the stored
file only while no page-label row holds the pages of its document; a file
it cannot open is `source_unreadable`. Two captures on one Asset run one
after the other, so the 5,000 limit holds.

The server does not open the file to compare the quote with its text.

## Correction

A capture is never edited. To correct one, capture again on the same Asset
with `corrects_passage_id`. The earlier Passage stays and lists the new one
in `corrected_by`. Deleting the earlier Passage is not required. When it is
deleted, the correction stays and its `corrects_passage_id` clears.

Research Project links to the earlier Passage stay where they are until the
researcher moves them. **Move links** on the earlier Passage's row in the
Work panel lists every link to it in a Research Project. The researcher
chooses the links, and the correction when there are more than one, and
confirms. Each choice names the Project, the question and the role. PRKS
queues one `MOVE_PROJECT_LINK` for each chosen link, in one write, and moves
nothing else. When the store refuses one move, no link moves and the panel
says why. The list waits for this device's queue: an unread queue lists no
links. A read that an answered change crosses is read again.
A capture that waits lists the links this device queued for it. The role, the question and the reading (`note`) of a link stay.
The server moves a link only to a Passage that corrects the link's Passage.

## A Passage as the source of an Argument

A source of an Argument or Stance names a Work and its pages. It MAY also
name one Passage of that Work (`passage_id`). The source is then pinned to
the Version of the Passage's file, and a read of the Argument gives the
quote and the place of the Passage beside it. The pages are filled in from
the captured labels and stay editable. An Argument has a Passage at most
once; it MAY cite one Work at different pages.

A source that names a waiting capture waits for `CREATE_PASSAGE`. Such a
capture is sent even when the researcher deletes it first: only the server
can name the Version that the pages belong to. A source that loses its
Passage keeps its Work, its pages and that Version. `DELETE_PASSAGE` waits for each queued source
list that names the Passage or takes it out, because the delete advances
the revision of that list on the server.

## What changes around a Passage

| Event | Passage |
| --- | --- |
| Annotation or page-label save rewrites the working bytes | Unchanged; `source_state` stays `current` |
| The Asset's page labels change | Captured labels stay; current labels follow |
| The annotation it came from is deleted | Stays; `annotation_id` clears |
| The PDF is replaced | Stays; `source_state` is `replaced` |
| The Work is merged into another | Moves with its Asset; only `work_id` changes |
| The Asset or its Work is deleted | Deleted |
| The Passage is deleted | Its Research Project links are deleted. A source of an Argument that quotes it stays, with its Work and its pages |

A confirmation for a permanent delete of a Work MUST state how many
Passages the delete removes. `GET /api/works/{work_id}/passage-ids` gives
their ids without their text; captures that wait are added and deletions
that wait are taken away. A waiting deletion is sent before the Work
deletion, so it removes that Passage by itself. When
the delete removes no Passage, the confirmation says nothing about
Passages. When only a cached list or no list can be read, the confirmation
says that any Passages on the Work's files go too.

## API

| Route | Use |
| --- | --- |
| `GET /api/works/{work_id}/passages` | The Passages on the Work's files, by file, first page, `created_at` second and id |
| `GET /api/works/{work_id}/passage-ids` | The ids of the Passages on the Work's files, for the delete confirmation |
| `POST /api/passages` | Capture (keyed) |
| `GET /api/passages/{id}` | Read |
| `PATCH /api/passages/{id}` | Edit `title` |
| `DELETE /api/passages/{id}` | Delete |

## Reader and Work panel

The selection menu of the PDF reader has **Save as Passage**. It saves the
selected text as the quote, the same text that Copy gives: the lines of a
paragraph are joined, an empty line separates two paragraphs, and verse,
lists, headings, tables and code keep their lines
(`tools/pdf-viewer/src/reading-text.ts`). A Passage saved earlier keeps its
text. Its place comes from its rectangles, never from its text. The capture
is made with `capture_method` `pdf_text`. The geometry is the rectangles of
the selection on each page, in the space that annotations use. `prefix` and `suffix` stay empty. The reader reads
`GET /api/assets/{asset_id}/pages` when it opens the file, and each capture
names that `document_version`. The answer also carries `content_url`, which
serves the bytes that hold that document. The reader MUST use the answer only
when it shows those bytes. A capture made on a file that PRKS never read, or
on bytes that the answer does not describe, is refused with a message.

The comment popup of a highlight or another text markup has **Save as
Passage** too. The quote is the text of the page under the rectangles of the
annotation, joined by the same rule (`readTextUnder` of the viewer), the
geometry is those rectangles, and `annotation_id` names the annotation. The popup stays open. An annotation
that PRKS has not sent yet is sent before the capture. A shape, ink or a note
marks no text, so its popup has no Save as Passage. A highlight that PRKS
could not save on the device is refused with a message: no row names it.
A refusal that comes after the tab was parked or left opens no alert.

After a save, the reader says so at the selection and offers **Insert in
notes**. It writes the quote as a Markdown quote whose last line is a link to
the Passage:

```
> The quoted text.
>
> ([[passage:PS-…|Chalmers 1995, p. 4]])
```

The label names the authors, the year and the captured page label, or the
position when the page has no label. It is plain text: PRKS does not change
it later. The link holds the id of the Passage, so it works in every note. It
opens the Work at the first line of the Passage. PRKS looks the id up in the
queue of this device and in the Passages of the open Work, then asks
`GET /api/passages/{passage_id}`. So without a connection, a link to a
Passage of another Work opens only while its capture waits on this device. A
link to a deleted Passage, or to one whose file was replaced, says so and
opens nothing.

The Work panel lists the Work's Passages under **Passages**: the title, the
quote, the captured page label with the PDF position, and whether the text is
a transcription, the file was replaced, or the capture waits for the server.
A row names the page by the label it had at capture. When the page shows
another label now, the row adds **Now page** with that label. An end of a
range with no label now shows its PDF position. The list reads
again after a page-label save and after the reader loads other bytes of the
file.

Each Passage has **Go to page**, **Title** and **Delete**. Go to page shows
`page_index_start` in the pane that owns the Work. A Passage has no Go to
page when its file was replaced or when the reader shows another file of the
Work. Go to page moves only when the reader shows the document of the
Passage: the answer of `GET /api/assets/{asset_id}/pages` for the bytes shown
names the Passage's `source_sha256`, or the `base_document_version` of a
capture that waits. Delete asks first.

The capture, the title and the deletion are the three sync operations, so
they work without a connection and stay after a reload.

The reader marks each Passage of the file it shows: a line under the captured
rectangles, also for a capture that waits for the server. The marks take no
pointer input, so selection and annotations work as before. The host gives
them to the viewer (`setPassageMarkers`) from `prksWatchPassageMarkers`,
which reads the Work's list once, then again when a file changed, the
connection returned, or the server answered a capture or a deletion of this
Work, this file or a Passage in the list. A Work merge moves Passages, so a
waiting deletion can still name the Work they came from. While the list is
unread or a read is on its way, any capture or deletion answer reads it again. The read
after an answer does not share an earlier request. A queue change alone
starts no read: it waits for the read on its way. A title answer moves no
mark and reads nothing, but a title refused with `ENTITY_NOT_FOUND` reads the
list again: another device deleted the Passage. The marks need the document
of the reader (`prksReadAssetPages`): a read of it that failed is tried again
when the connection returns.

**Transcribe a region** in the Passages card saves a part of a page that has
no text layer. The reader takes the focus and lets the user drag one
rectangle with one pointer on one page (`pickPassageRegion` of the viewer).
A page that scrolls out of the reader during the drag ends that drag.
Escape in the reader, Cancel in the card (`cancelPassageRegion`) or parking
the pane ends that. The card offers Cancel only until the rectangle is
picked. PRKS then asks for the text in a dialog and saves the capture with
`capture_method` `transcription`, the typed text as the quote and the
rectangle as the geometry. PRKS reads no text from the page for it. When the
device refuses the capture, the dialog opens again with the typed text and
the reason, unless the pane was parked. When the refusal also ended the
correction that the capture carried, the confirm control of that dialog is
`Save as a new Passage`.

**Capture again** on a Passage of the file that the reader shows starts a
correction, also when that file was replaced: the new capture is made on the
document that the reader shows now. The reader holds the Passage's id
(`prksSetPdfPassageCorrection`), and the next capture on that file carries it
as `corrects_passage_id`. The earlier Passage stays. Its row says that a later
capture corrects it, and the new row says that it corrects an earlier
capture. Cancel, a reader that loads another file, or the deletion of the
Passage ends the correction without a capture.

A capture that the server refuses stays in the queue with its text. The
Passages card shows it above the list with the reason, **Copy text** and
**Discard**. Discard asks first and removes the operation from this device.
PRKS does not send a refused capture again: the user selects the text again,
so the new capture names the document that the reader shows.

## Sync operations

The server accepts three durable operations (`docs/local-first-sync.md`).
The entity type is `passage`. The entity id is the Passage id. The client
makes the id: `PS-` and 32 upper-case hex characters.

| Operation | Base revision | Payload |
| --- | --- | --- |
| `CREATE_PASSAGE` | none | Each field of a capture: `asset_id`, `base_document_version`, `page_index_start`, `page_index_end`, `quote`, `prefix`, `suffix`, `title`, `geometry`, `capture_method`, `capture_detail`, `annotation_id`, `corrects_passage_id`. Each key is required. `annotation_id` and `corrects_passage_id` can be `null`. |
| `SET_PASSAGE_FIELDS` | the Passage `revision` | `{"fields": {"title": …}}` |
| `DELETE_PASSAGE` | none | `{}` |

A payload that breaks a field rule is `INVALID_ENVELOPE` (400). It is not
recorded, and its `op_id` stays free.

`CREATE_PASSAGE` applies the checks of `POST /api/passages`. The server
derives the Work, the source hash and the page labels when it records the
capture. A capture made without a connection takes the labels the pages show
at that time, not the labels the device showed. Until the answer, the device
shows its own labels. When those two labels take more than 1,024 JSON bytes,
it shows PDF page numbers. The answers:

| Case | Answer |
| --- | --- |
| The capture is recorded | `ACKNOWLEDGED`, `changed: true`, `server_revision: 0`, and `passage`: the Passage as `GET /api/passages/{id}` gives it |
| The Library holds a Passage with this id | `ACKNOWLEDGED`, `changed: false`, its `server_revision`, no `passage`. The stored Passage keeps its text. |
| Another Library holds the id | Refused as forbidden. Not recorded. |
| A check of the table in "Server checks" fails on the state of the file | The code of that table in upper case: `SOURCE_NOT_FOUND` (404), `SOURCE_UNAVAILABLE`, `SOURCE_UNREADABLE`, `SOURCE_CHANGED`, `PAGE_OUT_OF_RANGE`, `TOO_MANY_PASSAGES` (409), `CORRECTED_PASSAGE_NOT_FOUND`, `ANNOTATION_NOT_FOUND` (404). Recorded. |
| The page labels changed at each of three reads | `SOURCE_CHANGED` (409). Not recorded: the same operation can be sent again. |

`SET_PASSAGE_FIELDS` answers:

| Case | Answer |
| --- | --- |
| The Passage holds this title | `ACKNOWLEDGED`, `changed: false` |
| `base_revision` is the Passage `revision` | `ACKNOWLEDGED`, `changed: true`, `server_revision` |
| `base_revision` is older and the title differs | `REVISION_CONFLICT` (409) with `current_revision` and `fields` |
| `base_revision` is newer | `FUTURE_REVISION` (400) with `current_revision` |
| No such Passage | `ENTITY_NOT_FOUND` (404) |

`DELETE_PASSAGE` answers `ACKNOWLEDGED`. `changed` is `false` when the
Passage is not there.

The client queue, the pending overlay and the ACK rules are in
`docs/local-first-sync.md` ("Passages"). No page captures a Passage yet.

## Backup and restore

`prks.passages` is a backed-up table. A restore brings back each Passage
with its Asset.
