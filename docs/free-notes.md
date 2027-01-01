# Notes

A Note is a text that belongs to no file. It has a title, which can be empty,
and Markdown text. The text a Work owns is not a Note: the
interface calls it **File notes**, and the code and the API Research Note.

Schema: `backend/db/schema/210_notes.sql`. Domain: `backend/domain/notes/`.
Reads: `backend/api/notes.py`. Writes: `backend/sync/handlers/note.py`.
Queue: `frontend/js/note-state.js`. Pages: `frontend-app/src/features/notes/`.
The page of a Note uses the notes editor of a Work: `prksNoteAsWork` gives it
the Note in the shape of a Work, and the text saves through the same path.

## Links

A Note uses the link syntax of Research Notes
(`backend/domain/research/research_markup.py`), and `[[note:N-…]]` links to a
Note from both kinds of notes. Saving a Note creates the Concepts that its
text names and that do not exist, as saving a Research Note does.

`GET /api/works/{id}/note-mentions`, `GET /api/persons/{id}/note-mentions` and
`GET /api/notes/{id}/note-mentions` answer the notes that link to the record:
Research Notes in `mentions`, Notes in `notes`. The detail reads of a Concept
and an Argument answer Notes in `notes`.

## Templates

A template is a named Markdown text that a user puts into a note. It belongs
to one user in one Library; no other member reads it. Schema:
`backend/db/schema/220_note_templates.sql`. Domain:
`backend/domain/notes/templates.py`. Routes: `/api/note-templates`. Interface:
`frontend-app/src/features/note-templates/`.

No route shows a template to another member. A backup of the Library holds the
templates of all members, and a restore gives those of an unknown account to the
owner.

The browser keeps the list for offline use, but a template is made, changed
and deleted only with a connection. The templates of PRKS are messages of the
interface, not rows. The browser fills `{{title}}`, `{{author}}`, `{{year}}`
and `{{date}}` when it inserts a template. It escapes these values and the
titles of a PDF outline, so that they make no link, no Concept and no HTML.

## Projects

A Project link of type `note` puts a Note into a Research Project
(`docs/research-projects.md`). The link holds no copy of the Note. When the
Note is deleted, the link is deleted.

## Search

`GET /api/notes` lists the Notes, the one changed last first. With `q`, it
answers the Notes that hold each word of the query, title matches first.
`derived.free_notes` holds the folded text that this read uses.

`GET /api/search/notes` answers free Notes and file notes together for a search
with bangs (`backend/domain/search/found_notes.py`). A bang other than `!n` is
about files, so it leaves the free Notes out. `limit` (50, at most 200) and
`offset` read one part: the line to show is looked for only in its notes.

## Concurrency and offline

Each field has its own revision, so two devices that change the title and the
text of one Note do not conflict. Two changes of one field from the same
revision do: the second is refused as `revision_conflict`
(`docs/local-first-sync.md`, "Notes").
