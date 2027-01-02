# PDFs and Annotations

Managed PDFs are first-class PRKS Work sources. PRKS separates canonical annotation meaning from rendered PDF bytes so synchronization and UI state do not depend on rewriting a binary file for every edit.

## PDF annotations

PRKS stores annotation *meaning* as structured rows in the `annotations` table
(id, type, content, page_index, color, geometry_json). Those are the persisted column names. That metadata is the canonical
source for the sidebar, comments, sync, and offline durable ops
(`CREATE_PDF_ANNOTATION` / `SET_PDF_ANNOTATION` / `DELETE_PDF_ANNOTATION`).
Managed PDF bytes are a materialized rendering of a known annotation-set
generation — never the sync protocol, and never placed inside a durable
operation envelope.

The `annotations` table is used by the sidebar, comments, and
`GET /api/works/{id}/annotations`. Extra EmbedPDF fields that are not
first-class columns are stored in `geometry_json` so the submitted object can
be reconstructed.

Legacy byte-only user markup (highlights present in PDF bytes but missing from
metadata) is adopted into `annotations` on mount via
`POST /api/works/{id}/annotations/adopt`. The request names the document the
markup was read from, and a replaced document is refused. Links and other non-user artifacts
are left alone. The older full-list
`POST /api/works/{id}/annotations` replace path remains only as online-legacy
compat when the durable store is unavailable. It names the PDF of the list, and
another PDF is refused.

Schema v13 removed the former `work_annotations` JSON snapshot. Schema v15
tracks `canonical_annotation_set_revision` vs
`materialized_pdf_annotation_revision` so PDF export can lag without data loss
(`ANNOTATION_MATERIALIZATION_STALE`).

When you replace a PDF on one device, a reader that is open on another device
opens the new file before you can annotate again. If you are writing a comment
there, the old file stays until you close the comment, so you can copy it. If the new file cannot be
loaded, the reader stays read-only, says so, and tries again.

Each highlight color has a meaning: Claim, Evidence, Definition or Question.
Select text and press a color, or the keys 1 to 4. The next Highlight uses the
same color. To change it later, open the highlight and choose another meaning.
The annotation list can show the highlights of one meaning. An owner changes the
names, icons and colors in Settings, Reading & layout, Highlight colors. Older
highlights, and highlights from other programs, keep their color and have no
meaning. The saved PDF has the color and, as the subject of the annotation, the
name of the meaning. Other programs can read both. A subject that another program
wrote stays. When an owner changes a name, the subject changes the next time that
you choose a meaning for the highlight.

You can also select text without a mouse. Click in the pages or move the focus
to them, and press **S**, or choose **Select by sentence** in More tools (⋯).
The first sentence in view gets a frame.

- Down and Up go to the next and the previous sentence.
- Shift+Down and Shift+Up add and remove a sentence, also over the end of a
  column or a page. A sentence that goes on on the next page has two parts:
  Shift+Down adds the second one.
- Right and Left add and remove a word at the end.
- Enter opens the actions: highlight, underline, save as a Passage, copy. The
  keys 1 to 4 highlight at once, and Ctrl/Cmd+C copies.
- Esc ends it, and the arrow keys scroll again.

A scan has no text to select. The switch in **Keyboard shortcuts** (press `?`)
turns the key S off.

To see your comments while you read, press **Comments** above the notes beside
the PDF. Each comment stands beside its text, with a thin line to it, and moves
with the pages. Press a comment to find its highlight and to change the comment
there. **Notes** brings your notes back. PRKS remembers the choice on this
device. A narrow window or a phone has no room for this. There, press the
highlight to read its comment.

Text that you highlight twice in one color stays one highlight. If the new selection is
longer, the highlight gets longer and keeps its comment. Undo takes this back.
Underlines work in the same way. Highlights from other programs do not change.
To start the new selection on highlighted text, choose Highlight in the toolbar
first. With the Pointer, a click there opens the highlight.

PRKS keeps the marked text with each highlight and underline. It reads the text
from the stored PDF in the background, also for highlights that you made without
a connection or that came with the file. A scan without a text layer has none.
When you replace the PDF, a highlight keeps the text of the old file.

## PDF text search

PRKS stores searchable PDF text in PostgreSQL (`derived.asset_text`). A background worker runs the rebuild job (`derived.rebuild`). Scanned or image-only PDFs may have no searchable text because PRKS does not perform OCR.

The index is disposable and is rebuilt after backup restore. If results seem incomplete, use **Settings → Maintenance → Rebuild index**. PRKS tells you whether it queued a rebuild or one was already pending. The background worker extracts missing text for the current files and extractor version. You can keep working while it runs.

PDF linearization for faster loading is unavailable for existing files.

## Viewer lifecycle

The Work page mounts the PRKS PDF viewer for managed PDF Works. Viewer lifecycle is scoped to the Work's TabContext, which matters when several Works are open or visible in split panes.

The Outline control in the PDF toolbar shows the PDF's bookmarks as a tree. Choosing an entry jumps to it and keeps the zoom. In a narrow pane the outline closes after the jump, and the outline and Find in document close each other. A PDF without an outline says so. Ctrl/Cmd+F in the PDF pane, or the Find in document control in the toolbar, opens Find in document. It counts matches and scrolls to each one as you step through them. Closing it returns focus to the pages.

A PDF with 10 pages or more has a map at its right edge, a narrow strip that stands
for the whole file. Blocks in two greys are the chapters, short marks are your
annotations in their colors, and the frame is the part that you see. While Find in
document has results, thin lines show where they are. Point at the map to read the
chapter, the page and the start of the text. Click to go there; **Back to page**
brings you back. **Map of the document** in More tools (⋯) turns the map off on this
device. Phones and narrow tiles do not show it.

A PDF first opens at the width of the pane, but not larger than 150%. After you choose a zoom, PRKS uses that zoom for this file. In the zoom menu you can also choose One page, Two pages, or Two pages with a cover. With a cover the first page stands alone, so that the left and right pages of a book are correct. Page Up and Page Down then move by two pages. Two pages need a wide pane: a narrow one shows one page until there is room again. The choice stays with the file on this device.

### Page labels

Many PDFs have a cover, a preface with Roman numbers, and a body that starts at 1. The position of a page in the file is then not the number printed on it. PRKS shows both.

- The page box in the PDF toolbar shows the label of the page. The position in the file is beside it, for example `PDF 6 / 240`. A narrow reader shows it as `#6`.
- Type a label and press Enter to go to that page. Type `#` and a number to go to a position, for example `#6`.
- If more than one page has the label, PRKS lists those pages. Choose one.
- A label can look like a position, for example `#2`. PRKS then lists the page at that position and the page with that label. Choose one.
- If no page has the label, PRKS says so and stays on the page.
- The outline and the annotation list show the label. A copied annotation link uses the label as its page number.

PRKS reads the page labels that a PDF already has. To change them, select the page position beside the page box (`/ 240`, `PDF 6 / 240` or `#6`). Its tooltip is **Page numbering**.

1. Go to the page that has the printed number 1.
2. Select the page position, then **Number from here**.
3. Select **Save page numbering**.

For other cases, choose **Add range** and enter the starting PDF page. Select a sample under **Numbers** to preview the format. Use the arrow keys to move between formats. The × beside a range removes it from the draft.

| Case | Range |
|---|---|
| Roman front matter | From PDF page 1, `i, ii, iii` |
| Body that starts at 1 | From the first body page, `1, 2, 3`, start at 1 |
| Appendix `A-1`, `A-2` | From the first appendix page, `1, 2, 3`, prefix `A-` |
| One page with its own label, such as a plate | **Label this page**, then type the text |
| Pages without a number | `Text only` with an empty text |

The preview shows the labels before you save. Two pages can have the same label. Page numbering never changes the order of the pages, the annotations, or the reading position.

**Use the labels of the uploaded PDF** goes back to the labels the file had. **Remove all ranges** shows positions only and removes the labels from the stored PDF.

Each save writes the labels into the stored PDF in the background, so other PDF readers show the same numbers. PRKS keeps the uploaded file unchanged. A backup holds the numbering, and a restore brings it back.

Page labels and page numbering need a connection to PRKS. Without one, the reader shows positions.

The annotation list opens from the PDF toolbar on that pane. It lists annotations, jumps to one, edits its comment, deletes it, and copies a `[[pdf:id]]` link. The link works in the file notes of every Work: when the annotation belongs to another Work, that Work opens at the annotation. A link that the Highlights tab inserts also names the Work, as in `[[pdf:id@W-…]]`, because copies of one PDF can hold the same annotation id. Overlay does not change the PDF's width, zoom, or reading position. Pin, on a wide pane, narrows the viewer and remembers the list width; Fit Width and Fit Page follow the new box, and a chosen percentage stays. A narrow pane stays overlay. A small window uses a full-pane list. Work Details remains the metadata panel.

## Quote a Passage in your notes

1. Select text in the PDF and choose **Save as Passage**.
2. Choose **Insert in notes** beside `Passage saved`. The quote goes to the caret in your notes, with a link that names the author, the year and the page. Undo removes it.
3. In the preview of the note, choose the link. The PDF opens at the Passage.

Choose **Use in an argument** to make the passage a source of an Argument or Stance: see [Research Network](Research-Network.md#arguments-and-stances).

The comment box of a highlight offers the same after **Save as Passage**. You can copy the link into the note of another file. Without a connection, that link opens only when this device still holds the Passage.

Relevant implementation areas include `frontend/js/pdf-*.js`, `frontend/js/components/works-pdf.js`, the backend `pdf_*.py` modules, and the vendored PRKS PDF viewer package.

## Backup behavior

Managed PDFs and canonical annotation metadata are included in supported PRKS backups. Derived PDF text-search data is rebuilt after restore.

## Testing

PDF behavior has structural/unit coverage and real-browser coverage. Pointer capture, viewer integration, annotation persistence, and offline behavior have specialized tests because synthetic DOM events are not sufficient for every browser interaction.

See [Testing](Testing.md).
