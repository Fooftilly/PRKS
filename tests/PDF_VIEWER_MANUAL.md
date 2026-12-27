# PDF viewer manual checklist

How-to for a human pass over the PRKS PDF viewer. Automated KEEP coverage lives in `PDF_VIEWER_PARITY.md`. Run this after `python prks_app.py --testing` on a work with a real PDF.

Each item is a command. Check it off when the behavior matches.

## Open and navigate

- [ ] Open a PDF. Pages paint. Scroll is continuous and vertical. `[manual:pdf-open]`
- [ ] The work title and type badge sit in the PDF toolbar. No separate title row above the viewer. `[manual:toolbar-title]`
- [ ] Click the current page number. Type a valid page and press Enter. The viewer navigates. Invalid input does not navigate. Scrolling updates the field. `[manual:page-input]`
- [ ] Open a PDF with page labels. The page box shows the label and `PDF n / N` beside it. Type a label and press Enter. The viewer goes to that page. Type `#3`. The viewer goes to the third page. Type a label that two pages have. A menu lists both pages. Type a label that no page has. A message shows and the page does not change. `[manual:page-labels]`
- [ ] Scroll rapidly. Pages stay readable. No blank stuck viewport. `[manual:rapid-scroll]`
- [ ] Last page of a previously opened work restores. `[manual:last-page-memory]`
- [ ] Click Outline in the toolbar. Expand entries with the arrow keys. Press Enter on one. The viewer jumps there and keeps its zoom. Escape closes the panel. A PDF without an outline says so. `[manual:outline-panel]`
- [ ] Click a link in the PDF. `Back to page N` shows for a few seconds. Alt+Left returns to the line that was read. `[manual:way-back]`

## Zoom

- [ ] Zoom − and + change the percentage. `[manual:zoom-buttons]`
- [ ] Click the zoom percentage. Choose 150%. The page scales. `[manual:zoom-menu]`
- [ ] Ctrl/Cmd+wheel zooms without a leftover CSS scale on the page. `[manual:ctrl-wheel]`
- [ ] Fit width and Fit page are available from the zoom menu. Fit width is the initial default. `[manual:fit-commands]`
- [ ] Choose Warm and Dark under Page color in the zoom menu. Text, highlights and Find matches stay readable. The other theme keeps its own choice. `[manual:page-color]`

## Selection

- [ ] Select a short phrase. A compact popup offers Highlight, Underline, and Copy above the selection when there is room. `[manual:select-short]`
- [ ] Select across more than one line. The popup stays centered on the selection and inside the viewport. `[manual:select-multiline]`
- [ ] Start a selection, release the pointer outside the page. Selection ends. A second selection works. `[manual:select-outside-release]`
- [ ] Copy selected text with the popup Copy action. `[manual:copy-selected-text]`

## Markup

- [ ] Highlight from the toolbar and from the popup look the same. `[manual:highlight-both-paths]`
- [ ] Underline from the toolbar and from the popup look the same. `[manual:underline-both-paths]`

## Annotations

- [ ] Click a highlight. An anchored comment popup opens on that markup. The right-side annotation list stays a list. `[manual:annotation-click-menu]`
- [ ] Save comment in the popup persists. Cancel or a different selection closes it without recreating the viewer. `[manual:annotation-comment]`
- [ ] Delete annotation in the popup removes the markup. Undo brings it back if History still has the command. `[manual:annotation-delete]`
- [ ] Reload. Deleted markup stays gone. Remaining comments and `[[pdf:id]]` links still resolve. `[manual:annotation-persistence]`
- [ ] Sidebar shows label, page, Jump, Edit/Add comment, Copy link. Jump scrolls to the markup. `[manual:annotation-sidebar]`
- [ ] Existing non-PRKS annotations (links, widgets) render when the engine supports them. They do not get Delete. `[manual:embedded-annotations]`

## Pan

- [ ] Pan mode drags the viewport. Release outside the viewport stops the pan. Pointer mode can select again. `[manual:pan]`

## Wiki links and save

- [ ] Copy `[[pdf:id]]` from the sidebar. Opening that link from notes jumps to the annotation. `[manual:pdf-wiki-link]`
- [ ] After a create, update, or delete, the save indicator finishes. Reloading the work keeps the PDF and metadata in sync. `[manual:save-confirm]`

## Coarse pointer and narrow chrome

- [ ] On a touch or coarse pointer, selection can start and end. The popup appears. Highlight and Underline work. A second selection works. Pan can be entered and left. `[manual:touch-selection]`
- [ ] Select a few words. Drag the end handle a few characters further. The selection and the copied text grow by those characters. Drag the start handle back; the selection grows at the start. `[manual:selection-handles]`
- [ ] Narrow the PDF pane below 750px. Pointer, page, and zoom −/+ stay visible. Highlight, Underline, Undo, and Redo sit behind More tools. Below 520px, zoom −/+ sit in the zoom menu, and Previous and Next page sit behind More tools. The toolbar is not a long horizontal scroller. `[manual:responsive-toolbar]`
