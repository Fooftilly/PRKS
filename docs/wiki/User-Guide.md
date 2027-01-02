# User Guide

PRKS organizes research around Works and the entities connected to them. The interface is deliberately closer to a research workspace than to a file manager: a PDF or video can carry bibliographic metadata, file notes, people/roles, tags, progress, annotations, and links into the research network.

![PRKS Work detail with managed PDF](https://raw.githubusercontent.com/Fooftilly/PRKS/master/docs/screenshots/work.png)

The screenshots in this guide use the public-domain demo library maintained by the repository.


## Works

A Work is the central research item. A Work may represent a managed PDF, an online/video source, or another supported research item.

Common Work tasks include:

- editing title and bibliographic metadata;
- tracking reading/viewing progress;
- assigning a Folder and Tags;
- linking People with explicit Roles/credits;
- adding file notes and private/reminder-style notes;
- viewing or annotating a managed PDF;
- opening related Concepts, Positions, Arguments/Stances, and graph context.

In a wide window, **Edit metadata** opens as a wide form beside the PDF, so you can copy from the first page while you type.

**Look up DOI** and **Look up ISBN** sit under the DOI and ISBN fields of the metadata editor and of a Processing card. A click asks Crossref (a DOI) or Open Library (an ISBN) once, through the PRKS server. PRKS lists the fields that differ from the form, with empty fields chosen. A Year or Published Date that disagrees with the other is not chosen, and Copy waits until the two agree. Nothing changes until you choose **Copy**, and nothing is saved until you save the form. Settings > Export names both services.

**Add something new.** Open **New File** and drop a PDF on it, choose one, or paste the address of a video, a DOI or an ISBN. PRKS sees what it is and shows the right fields. For any other address choose **Only the entry with the link**; the file then has **Open the web page**. You can also drop PDFs on Folders, a folder page, Recent or Files for Processing. One PDF opens New File, and several wait in Files for Processing. On a folder page that folder is filled in.

**Add a book, a film or a recording from the Internet Archive.** Paste the address of an item of [archive.org](https://archive.org) in **New File**. PRKS shows what it is, its rights and its size, and asks what to keep. **Save the PDF in PRKS** gives a normal PDF, with highlights, search and offline reading; the download can take some minutes. **Read it** or **Play it at archive.org, inside PRKS** stores nothing and needs a connection. When an item has several recordings, choose one or all of them. **Only the entry** is for citing. A book that the archive only lends cannot be saved. If the download fails, press **Create File** again; nothing is saved twice.

**Add a preprint from arXiv.** Paste its address or its identifier, such as `arXiv:2301.00001`, in **New File**. PRKS shows the version, the licence and the size. It takes the version that you name, else the newest one, and keeps that version. arXiv permits one request every three seconds, so this takes some seconds. The rules of arXiv permit a copy for your own use and for research; look at the licence before you share a Library with others.

**Add a book, a manuscript or a newspaper from Gallica.** Paste the address of a document of [gallica.bnf.fr](https://gallica.bnf.fr), or its ARK such as `ark:/12148/bpt6k70861t`, in **New File**. PRKS fills in the record. Gallica lets no program download a PDF, so you do it: choose **Save a PDF that you download yourself**, open the page, download the PDF there, and choose it or drop it in the same form. PRKS offers this only when Gallica says that the document is in the public domain. For a newspaper or a journal, use the address of one issue and not that of the whole title. PRKS cannot check that the PDF is the one from that page.

**Add a volume from HathiTrust.** Paste the address of a volume of [babel.hathitrust.org](https://babel.hathitrust.org), or its permanent link, in **New File**. PRKS fills in the record and says whether you can read the volume there or only search in it. HathiTrust lets no program download a PDF. Everybody can download the whole PDF of a volume that Google did not digitize; the other whole PDFs are for members of its libraries. Download the PDF yourself and give it to PRKS with **Save a PDF that you download yourself**. A volume that you can only search in gives only an entry. The address of a catalog record with several volumes gives only an entry: open one volume to save it.

**Save the PDF later.** A file that you kept as an entry or with the player has **Save a copy in PRKS** on its page. It shows the rights and the size, then saves the PDF into the same file: your notes and the link stay. **Details** then says where the PDF came from. Some sites let a person download a PDF, but no program. For those, PRKS links to the page and takes the PDF that you downloaded.

**Add a file by its DOI or ISBN.** Type or paste a DOI, an ISBN, or a web address with a DOI into **Search or jump** and choose **Look up this DOI**. PRKS shows the title, the people, the year and the journal. **Add** creates the file in the open Folder, or in Uncategorized, without a PDF. The next row adds it and opens Edit metadata. People you already have are linked. When a name fits several people, PRKS keeps the authors as text. A file you already have is offered to open instead. New File takes the number too, and there you can change the fields before you create the file. If the number is unknown or there is no connection, fill in the fields by hand.

**A book on paper.** Choose **Book on paper** under **New** (or in New File). **Scan the barcode** reads the ISBN with the camera and looks the book up; without a camera, type the number. A book without a number can be filled in by hand. **Where is it?** and **Borrowed until** are optional. The camera picture stays on the device, and the browser gives the camera only to a PRKS address that starts with `https` (or to `localhost`). **Edit metadata** has the same fields for every file, so a PDF can have a paper copy too. In Search, choose **Advanced** and **On paper** to list these files, or type a place to list one shelf. A Saved View keeps this search. The BibTeX export writes the place as `library`.

To merge a duplicate file, open it and choose **More → Merge into…**. Pick the file to keep. The preview shows what moves: Versions and PDFs, tags, people and citations. Answer each difference, such as which Folder or which notes to keep, then choose **Merge**. Links to the merged file open the file you kept. **Swap** keeps the other file instead. A merge needs a connection to PRKS. When an upload on the Processing page has the same bytes as files already in the Library, it names them. Once you import it, **Merge into…** next to each named file opens the same dialog with that file picked as the one to keep.

New File and Files for Processing also tell you before you add a file: the same PDF is named under the chosen file, and the same or a similar title under Title. **Open it** shows the file in a new browser tab. You can always add the file anyway; its page then offers **Merge into…**.

The three buttons beside **Split** choose what stands beside an open file: **Read** shows only the file, **Read + notes** adds its notes, and **Everything** adds the Details panel too. F8 goes to the next layout and Shift+F8 to the one before. PRKS remembers the layout for all files on this device. In a small window a file opens alone; on a phone the layouts are in the **More tabs** menu. The **Details panel** button at the top right closes and opens the Details panel on every page that has one. If you never used these buttons, PRKS closes Details by itself where the notes then fit beside the file.

A video plays at the top of its page, with your file notes beside or under it. Videos on YouTube, Vimeo, Dailymotion, TED and the Internet Archive can be played. PRKS loads nothing from the site until you press **Play**; the site can then see your address and that you watch. Choose **Always play … here** to skip that step for a site in this browser, or switch **Load a player only after I press Play** off in **Settings → Players** for every site.

**Play videos of another site.** The Owner can add a site in **Settings → Players**: paste the address of one video, press **Check**, see if it plays, then **Allow**. This works for PeerTube servers and for many sites that offer a player for other pages. Each video of that site then plays in PRKS, also one that is already in the library. Remove the site, or switch it off, and its videos are links again; nothing is deleted. An address of any other site can always be kept as an entry with a link.

**Open on …** beside the title opens the video in a new browser tab, for example when your network blocks the player. Without a connection your notes still work.

PRKS keeps source identity separate from descriptive metadata. Video identity in particular is handled as an aggregate rather than as unrelated editable columns; see the [Work source identity design report](https://github.com/Fooftilly/PRKS/blob/master/docs/work-source-identity.md).

## Folders and browse views

**Cards** shows covers and **List** lines up file details for comparison. Switching views preserves the selection and filters. A file without a picture has a cover that PRKS draws: its colour shows the document type, its pattern belongs to the title, and an entry without a file has a dashed frame. The layout is shared with linked files on a person’s profile.

On desktop, use **Collapse navigation** beside the search box to give the library more room. Use **Expand navigation** or **More** to bring back the full sidebar.

Choose **New subfolder** in the folder header to start a folder with that parent already filled in. The trash button at the end of the header deletes the folder. It works only when the folder has no files or subfolders; otherwise PRKS says what to move first.

Inside a folder or on **Recently added**, search by title, author, editor, year, publisher, file type or progress. Inside a folder, the number beside **Files** shows how many files match. Use **Select** next to Cards and List to choose files. Clearing the search restores the full list and keeps your selection.

On a phone, use the bottom buttons for Library, Search, New, Projects and More. On a tablet, the same destinations sit on the left. More opens the full navigation drawer. Search in Settings jumps to a category or control without changing its value.

Folders provide the main hierarchical organization for the library. Browse surfaces also include Progress, File Types, Recent, Recently added, search results, and Saved Views.

Every list page has the name of its link in the sidebar. The count, the search and the button that creates a new entry stand in the same places on each of them.

In **Recent**, a clock marks the local date and time you last opened each file. In **Recently added**, a calendar with a plus sign marks the date the file joined the library.

In **Progress**, select a status above the files to switch lists. Each shortcut shows the number of files in that status. On phones, the shortcuts use the same icons and order as the sidebar. The heading names the selected status.

**File Types** sorts your files in two ways. **What it is made of** counts PDFs, videos, sound files, pictures, e-books, texts, and entries without a file. **What kind of publication it is** counts books, articles, films, lectures and the other document types. Select a card or a row to see those files. **Refine in Search** opens the same files in Search, where you can add words and save the search as a Saved View. The cover of each card names its format, with the size of a PDF or the length of a recording. In those results, Recent and Progress, use **Cards** or **List** to change the layout and **Select** beside them to start a bulk action.

On a Folder detail page at a normal desktop width, a persistent **hierarchy tree** sits beside the current Folder’s contents so you can jump elsewhere in the library without leaving the page. On a narrow pane, tile, or small viewport, that tree yields to a compact **folder navigation** band (Library path crumbs, nearby Folders, and **Browse hierarchy**). Choosing a Folder uses the same Folder routes as the Folder library (including the current workspace tab or split pane).

Supported work-list pages provide bulk selection for operations such as progress changes, folder moves, and tag changes. Bulk mutations are transactional: an invalid target should not leave only part of the selection changed.

## Tags

Tags are reusable vocabulary. They can be attached to Works and Folders. Tag creation/deletion/merge and several tag-assignment paths are part of the local-first system; use the rollout-status document for the exact current coverage.

In **Tags**, filter by name or alias. File and folder icons show how often each tag is used. Select the name to open matching files, or press **Enter** when the filter finds one tag. **Escape** clears the directory filter.

Use the pencil to edit alternate names. To combine tags, choose the merge icon on the tag you want to retire, then find the tag to keep by name or alias. When one target matches, **Enter** opens the review step. Check both names before choosing **Merge**. **Back** keeps your search. The retired name becomes an alias of the tag you kept.

## Publishers

Open **Publishers** and type part of a name or an alias in the filter. If an alias matches, you can see it under the publisher’s name. Select the name to see its files, or press **Enter** in the filter when only one publisher matches. **Escape** clears the filter.

To create a group, choose **New publisher**, enter the name and choose **Add**. Use the pencil beside a publisher to add or remove alternate spellings. Grouping spellings leaves the metadata on your files unchanged. The trash button at the top of the same window deletes the publisher. It works only when no file uses the publisher or one of its aliases; the window says how many files do.

## People, roles, and groups

In **People**, search by name, alias, biography, role or group. If an alias matches, it appears below the name. Select a group under a person to open that group directly.

In **Groups**, the people icon counts members and the folders icon counts subgroups. Use the arrow beside a group to expand it, or the arrow beside search to expand or collapse the whole tree. Searching opens matching branches and shows their parents and children for context. Only names that match count toward the result total.

In either list, press **Enter** to open a single match or **Escape** to clear the search. Clearing a group search restores the branches you had open.

Use **Link file** on a person’s profile to choose a file and role for that person. Use **Edit relationships** to remove a link.

On the page of a group, and at the linked records of a project, choose **Timeline** to see the people as bars from birth to death and their files as marks at their year. Rest the pointer on a mark for its title and the age of the person, and click it to open the file. The plus shows fewer years. **Show as table** gives the same facts as text. PRKS names the dates that it cannot read as a year below the timeline.

People are first-class records rather than free-text author strings. A Work can link to People through Roles/credits. Person Groups organize related people separately from Work Folders.

Remote profile images are optional and deliberately constrained: PRKS accepts direct public image URLs only, refuses private/local targets and redirects, bounds the download, decodes the result, and stores a transcoded cache rather than the original remote bytes.

## Playlists

Open **Playlists** to see the number of items in each list. Search by title. Press **Enter** to open a single match or **Escape** to clear the search. The **+** button creates a playlist.

The page shows the description and the original address of the playlist under its name. Choose **Edit** in the header to change them. Use **Save** for the title, description and original URL. **Done** closes the editor and asks before discarding unsaved changes.

Video changes apply separately. Use the arrows to move a video, the pencil to rename the Work throughout your library, and the list with a minus sign to remove it from this playlist. Removing a video leaves the Work in your library. On phones the controls sit below each title.

## Pinned places

Choose the pin beside the title of a folder, Project, Saved View, person, playlist or file. The place then stands under **Pinned** at the top of the sidebar, and on a phone at the top of **More**. Drag a place to change the order, or use **Move up** and **Move down** in its “…” menu. A folder or Project with its own color and symbol shows them here too. Pins are yours: they are the same on all your devices, other members do not see them, and a backup holds them.

## Saved workspaces

Open **Workspaces** from the tab strip. Enter a name and press **Enter** or use the save icon beside the field. Select a saved name to reopen its tabs and panes. The highlighted row shows the current workspace. Its changes are saved while it is open; **Back to the saved layout** undoes them, and **Lock** keeps a workspace as it is.

The icons beside each name update the saved layout, rename it, duplicate it, archive it or delete it. On a phone they sit below the name in the same order. Expand **Archived** to restore a workspace.

## Command palette

Open the command palette with Ctrl+K (Cmd+K on macOS), or use **Search or jump**.

Before you type, **Continue** shows the files and Projects that you opened last, with the page where you stopped. Press Ctrl+K and Enter to go back to the last file. **Last searches** repeats a search; **Clear** removes them on all your devices. Other members see neither. **Pinned** shows the places that you pinned. To keep no searches, turn off **Settings > General > Keep my last searches**. A backup does not hold these two lists.

Type a query and choose **All fields**, **Keywords**, **People** or **Publishers** to search the library. Use the backspace icon inside the field to clear the query and keep typing. Choose **Close** (×) or press Escape to return to where you started. Use the up and down arrows to move through results and Enter to open one. On the Search page, **All fields** also finds a journal or book title, place, year, DOI, ISBN and tag with its aliases, and each result names the field that matched. Put words in quotation marks to find only this phrase, for example “fundamental theory”. A file that was found by its PDF text, its transcript or its file notes opens at the first match, with the words already in Find. In a PDF, **Next** and **Previous** go through the matches, and **Back to page** takes you to the page you had read to. A transcript lists only the parts that match; choose one to hear it.

Type `!` to search in one place only. A list opens; choose with the arrow keys and press Tab. A limit applies to the words after it, up to the next one, and several can be combined, on the Search page too:

| Limit | Searches in | Example |
| --- | --- | --- |
| `!a` `!author` | Author and other people | `!a nagel` |
| `!y` `!year` | Year or span | `!y 1970-1980` |
| `!j` `!journal` | Journal or book title | `!j mind` |
| `!t` `!tag` | Tag and its aliases | `!t qualia` |
| `!n` `!notes` | Notes and file notes | `!n explanatory gap` |
| `!h` `!highlights` | Highlights and their comments | `!h explanatory gap` |
| `!pdf` | Text of the PDF | `!pdf "what it is like"` |
| `!s` `!status` | Progress | `!s planned` |
| `!format` | What the file is made of: `pdf`, `video`, `sound`, `pictures`, `ebook`, `text`, `paper` or `none` | `!format video` |
| `!type` | Document type | `!type book` |

Text before the first limit is a normal search: `consciousness !a dennett !y 1991`. A file must match every limit. Two years, two statuses, two formats or two types are alternatives: `!s planned !s paused` finds both.

It can navigate to major entities and sections, search the library, create common records, and open Settings/actions. Type part of a Research Project title to open that Project. This also works offline for Projects that this device listed in Projects or made. Alt+Enter can route supported destinations into split view. The highlighted result also offers **Split** on wide screens or **New tab** on narrow ones when eligible.

On the search page, the tab **Highlights** shows the sentences you marked, your comments and your saved Passages that contain the words. Press one to open the PDF at that place. The menu above the list shows only one meaning, such as Evidence. The tab **Notes** shows your Notes and the file notes with the words, and opens each at the first match. `!h` and `!n` open these tabs at once. A limit such as `!a nagel` keeps only highlights and notes of files that match it. There are no tabs in a search with an author, a publisher or **On paper**.

**Open in split view** (from the workspace Split control or pane menu) opens the same palette in a restricted mode: only tile-capable detail pages appear (Works, People, Playlists, Concepts, Positions, Arguments, Folders, Notes). Library index destinations such as the Folder library, Recent, Saved Views, and Progress stay main-only; the empty state explains that when a query matches one of them.

## Searching research lists

In Projects, Concepts, Positions and Arguments & Stances, search within the open list. Press **Enter** to open the only match or **Escape** to clear the query. The **+** button creates a record. Arguments and Stances have separate creation buttons. Use the tabs to narrow the list by kind.

When a result matches a concept alias, a project purpose, or an argument’s source or target, the row shows what matched. Long position descriptions show an excerpt near the search term. Clearing the search restores the usual list. Alternate spellings such as **Straße** and **Strasse** match across these lists.

## Notes and research context

**Notes** in the sidebar are texts of their own, for thoughts that belong to no single file. Choose **+** there, or **New Note** in the Create menu, and type a title and the text. A Note without a title is called by its first line. A Note has the same editor, the same links and the same offline use as the notes of a file. **Mentioned here** under the text lists the records that it links to. The search in the list finds words in the whole text when PRKS has a connection, and in the titles and the start of each text when it has none. A Project can hold Notes too.

**File notes** live with a Work and use durable local-first operations. An image in Markdown (`![caption](https://…)`) and a video's thumbnail are shown from a copy PRKS saves the first time an editor views them, so the other site never sees who reads the note and the image survives if the site goes away. Only static JPEG, PNG, WebP or GIF images are saved (an animated GIF or an SVG is not), up to 1600 pixels on the longer edge. PRKS also supports structured research entities—Concepts, Positions, Arguments and Stances—described in [Research Network](Research-Network.md).

An empty note offers templates: **Close reading**, **Chapter by chapter** (the chapters of the PDF, each with a link to its page), **Short summary** and **Archive document**. Click one, or just type. In a note with text, the template button above the text inserts one at the cursor. To make your own, write a note and choose **Save this note as a template** there, or open **Settings > Reading & layout > Note templates**. PRKS replaces `{{title}}`, `{{author}}`, `{{year}}` and `{{date}}` when you insert a template. Other members do not see your templates in PRKS, but a backup of the Library holds them. You can use them without a connection, but you need one to change them.

Type `[[` in a note to link a file, a person or a Note. The list shows the files you opened last first; type a part of the title to search. The link keeps working when the title changes.

Rest the pointer on such a link in the preview to see a small card: for a file its cover, authors, year, status and number of highlights; for a person the dates, the profile and the number of files; for a Concept its definition; for an Argument its text and what it responds to. **Open** goes there, **Open beside** keeps the note open next to it. With the keyboard, move to the link and press Space; on a touch screen, press the link for a moment. Escape closes the card. A link that leads nowhere says so and offers similar names. Offline, the card shows what is stored on this device.

**Insert place** (the pin in the toolbar, Alt+Shift+Enter, or Ctrl+Cmd+Enter on macOS) puts a link to the page that the PDF shows, or to the present time of the video, at the caret. When another file stands beside the note, a menu lets you choose the file. A click on the link in the preview goes to the page or plays the video from there; the file opens beside the note when it is not on the screen. You can type such a link too: `[[work:W-…#page=12|page 12]]`, `[[work:W-…#t=12:34|12:34]]`, or a span with `#t=18:40,21:05`. The number after `page=` counts the pages of the PDF from 1. The time comes from the YouTube player, so play the video first. Vimeo, Dailymotion and TED do not tell PRKS their time; type the link for them yourself. TED starts each video from the beginning, so PRKS tells you the time to go to. **Save as a document** cites these links with the page or the time.

Text that you paste from a web page, an e-mail or a document keeps its headings, bold and italic words, links, lists, quotes, code and simple tables. Select words and paste a web address to make them a link. Press Ctrl+Shift+V (Cmd+Shift+V on macOS) to paste only the text.

You can also paste a picture, for example a screenshot. PRKS saves it in your Library and puts it into the note, so it is part of your backups. A very large picture is made smaller. This needs a connection to PRKS. Click a picture in the preview to see it large. A picture that you remove from all notes is deleted about 30 days later.

Press Ctrl+F (Cmd+F on macOS) while you write in a note to search in it; press it again for the search of the browser. Ctrl+H (Option+Cmd+F on macOS) opens **Replace** too. It changes only what is written exactly as you typed it, unless you tick **Also with other capitals and accents**. One Undo takes back **All**. **List of headings** above a note shows its sections and how many words it has; choose one to go there, also from the preview.

A note can hold more than plain Markdown. The preview shows these forms:

| You type | The preview shows |
| --- | --- |
| `- [ ] Task` and `- [x] Task` | A task with a box. Click the box to change the note. Enter starts the next task, and Enter on an empty task ends the list. |
| `[^1]` in the text and `[^1]: Note` on its own line | A footnote. Its number goes to the note at the end, and the arrow goes back. |
| `$x^2$` or `$$x^2$$` | A formula in the line, or on its own line. A price such as `$5 and $10` stays text. |
| `==word==` | A marked word. |

Paragraphs in Arabic, Hebrew and other scripts that are written from right to left begin at the right in the preview. The editor turns to the right when most letters of the note are from such a script.

Use the two level buttons above the note, or Alt+Shift+→ and Alt+Shift+← (⌃⌘→ and ⌃⌘← on a Mac), to move a list item or a quote one level deeper or back.

PRKS loads the program for formulas with the first formula. Open a note with a formula once while you are online. After that, formulas also work offline.

The other way round, **Mentioned in notes** on the page of a file, a person or a Note lists the notes that link to it, with the text around each link. Click one to open the note at that place. When you delete a file, a person or a Note, PRKS says how many notes link to it.

The **Aa** button above a note sets the font, the size and the line width of the preview, for all notes on this device.

**Save as a document** above a note makes a file for Word (.docx), LibreOffice (.odt) or another Markdown app (.md). Headings, lists, quotes, tables, pictures and footnotes are real ones in Word and LibreOffice. A Markdown file holds the pictures that you pasted. A link to a file or to a highlight becomes a citation in the style that you choose, with the printed page of the highlight, and the bibliography stands at the end. Links to people, Concepts, Arguments and Positions become plain text. PRKS first tells you which cited files have no author, year or title. A formula stays as its TeX text. A note that cites files needs a connection to PRKS.

**Save as a document** at the top of a Research Project puts the whole Project into one file. Each question is a heading. Its files, quotes and answers stand below it, and a linked Note follows with its whole text. One bibliography at the end holds all files that the Project and its Notes cite.

Print a page with your browser's Print. Paper gets only the content: a file prints its title, its source and its whole notes, without the PDF. A Note prints its title and its whole text. To print the PDF, download it first.

## Pictures

PRKS takes photos and scans as sources: JPEG, PNG, WebP, AVIF, GIF, BMP, TIFF and HEIC (the format of many phones). Choose or drop several pictures on **New File** at once, and they become one source with a page for each. PRKS orders them by name; change the order before you press **Create**.

Zoom with the wheel, with two fingers, or with plus and minus. **0** shows the whole picture, **1** the full size, the arrow keys move it, and Page Up and Page Down change the page. Drag a page in the row below to move it. The "…" menu moves, downloads or deletes the page. **Turn left** and **Turn right** change how PRKS shows the page, not the file.

**Mark a region** marks a part of the page: drag a rectangle over it, or choose **Free shape** and draw around it. Each region has a number, a color and a comment. The link button beside a region puts a link to it into the notes, and a click on that link shows the part again. **Transcribe** opens a field beside the picture for the text of the page. Search finds that text and opens the page. It also finds the comments of regions.

**Maps.** On a map, choose **Add a place** and click on the place, or use the arrow keys and Enter. Give it a name and a note. A place can also be a rectangle or a free shape. **Places on this map** beside the picture lists them all. Choose a place, then **Link a record** connects it with a file, a person, a concept or a project. The page of that record then has **On maps**, and a click there opens the map at the place. **Same place on another map** says that two places are one: they then have one list of links. Pins that stand close together become one pin; a click on it zooms in. Search finds places by name and note. The backup contains them.

**Download the original** gives you the file as you added it, byte for byte. A photo can hold the place where it was taken, and the original keeps it. The "…" menu then says so, and **Download without the place** gives you a JPEG to share: it has the full size and none of the data of the camera.

**Cite a letter or another archive document.** In **Edit metadata**, choose the document type **Archive document**. Fill in the date, the archive, the collection, the box and the folder. Link the sender as **Author** and the person who got the letter as **Recipient**. A number or a code alone in Box and Folder is cited as "Box 4, Folder B12"; write "Carton 4" when the archive uses another word. Harvard and IEEE have no place for an archive and leave it out. APA cites a letter with no archive only in the text. In BibTeX the entry is `@misc` with `type = {Letter}`, and the archive is in `howpublished`. Search finds the archive and the collection.

**Open a manuscript, a map or an old book from a library.** Many libraries show their scans with IIIF: look for the IIIF sign beside the pages, or for "IIIF manifest". Copy that address and paste it in **New File**. PRKS fills in the title, the date, the library and the shelfmark, and opens all pages with the same zoom, regions, places and transcription as your own pictures. The pictures stay at the library, so looking at them needs a connection; your notes, regions and transcriptions are in PRKS and can always be read. The line above the picture names the library and its terms. When the terms allow it, **Save this page in PRKS** in the "…" menu stores one page, and it then also comes with the backup. **Search in the text of the library** beside the picture finds words when the library has read the pages; the library sees the words that you type. An entry that has no file yet can get the pages with **Pages from a library** on its page.

**Lead somebody through the pages.** Open the panel beside the picture and choose **New tour**, write its name and save it. Move and zoom the picture to what you want to show, then choose **Add this view as a step** and write a title and a note. **Start** shows the steps one after another; the arrow keys left and right go from step to step, and Escape ends the tour. **Insert in notes** puts a link into your notes that starts the tour. A Reader can start a tour, too. Search does not look in tours.

**Compare two pictures.** Choose **Compare with another picture** in the "…" menu, and then a file with pictures or another page of the same file. **Slider** shows one picture on each side of a line that you drag; **Side by side** shows both. They move and zoom together. When they do not fit, choose **Align**, click the same two points in both, for example two towers on two maps, and choose **Align** again. PRKS moves, turns and scales the second picture until the points agree. It does not keep the alignment after you end the comparison.

PRKS shows the first picture of a TIFF with several. Pictures need a connection to the server.

## Recordings

PRKS takes sound files as sources: MP3, M4A, Ogg, FLAC and WAV. Drop one on **New File**, on a folder or on **Files for Processing**. The page of a recording has its sound shape, the marks and the player. Click the shape to jump there, or use the arrow keys (5 seconds) and Page Up and Page Down (1 minute). **Add mark** names a moment. **Insert time** puts a link to the moment into the notes, and a click on such a link plays the recording from there. The sound goes on while you write or look at another page: then a line at the top of the page has Pause and the way back to the file. The first person who opens a recording draws its shape in their browser. A file over 200 MB waits for **Draw the sound shape**.

**Cite an interview.** In **Edit metadata**, choose the document type **Interview** and fill in the date and the place of the recording. Link the people with the roles **Interviewee** and **Interviewer**. When no Author is linked, PRKS cites the file under the person interviewed, and the cards show that name. APA and Chicago keep an unpublished interview out of the bibliography: PRKS then shows and copies the citation for the text. In BibTeX the entry is `@misc` with `type = {Interview}`, because BibLaTeX has no type of its own for interviews.

**Transcript.** **Add transcript** takes an SRT or VTT file, or a plain text saved as UTF-8. In a plain text, a time at the start of a paragraph, such as `12:34` or `[01:02:03]`, gives that paragraph its time. Click a part to play from there. The list follows the recording, and **Find in transcript** shows only the parts with your words. A recording can have several transcripts, for example one for each language: name the files `talk.sr.vtt` and `talk.en.vtt`, and a screen reader uses the right voice. **Search** finds the words of every transcript a moment after you add it, and opens the recording at them.

**May I quote this?** takes a short answer in your own words, such as "Only without the name". It stands above the player and in Details. PRKS does not write it into a citation or a BibTeX entry.

**No sound after a restore.** A backup can be made without recordings and videos. When you restore one, the page of a recording or a video says that its file was left out. The marks, the transcripts and the notes are still there. See [Backup and restore](Storage-Backup-and-Restore.md#backup-and-restore).

## Video files

PRKS takes your own videos as sources: MP4, WebM, MOV and MKV. A new one has the document type **Film**. Choose **Lecture**, **Interview** or another type in **Edit metadata**; the citation follows. This works for a video of a site too, which starts as **Online**. Drop one on **New File**, on a folder or on **Files for Processing**. PRKS keeps the file as it is and does not convert it. An MP4 with H.264 plays in every browser. Some browsers, such as Safari, do not play a MOV or MKV, and PRKS warns you when you add one. For AVI, WMV and other formats, make an MP4 first, for example with the free program [HandBrake](https://handbrake.fr).

The page of a video remembers where you stopped. Space plays and pauses, the arrow keys go 5 seconds, F shows the video on the full screen, and C turns the subtitles on or off. These keys work when the video or one of its controls has the focus. **Insert time** puts a link to the moment into the notes. **Insert picture** puts the picture that you see there too, with its time. **Use as cover** makes that picture the cover on the cards; before that, the cover is a picture from the first seconds.

**Subtitles.** **Add subtitles** takes an SRT or VTT file. The words show in the video and in a list under it. Click a line to play from there, or use **Find in subtitles**. **Search** finds the words too. A text file with times also works. Subtitles inside the video file are not read.

## E-books

PRKS reads EPUB, the format of most e-books that are not protected. Drop one on **New File**, on a folder or on **Files for Processing**. PRKS takes the title, the people, the year, the publisher, the ISBN and the cover from the book. **Search** finds its words.

The book opens beside your notes. **Contents** lists its chapters, and **Find in the book** (Ctrl+F) finds words. **Letters and page** changes the letter size, the letters, the length of the line and the page color, and chooses scrolling or pages. PRKS remembers where you stopped, also when you change the letters. A book that you opened once also opens without a connection.

Mark words to highlight them, to comment on them or to save a **Passage**, as in a PDF. Many books carry the page numbers of the printed edition. Then PRKS cites them ("Kos 2019, p. 7"), and you can go to a printed page in **Contents**. A book without them says so, and PRKS cites the chapter.

**What PRKS cannot open.** A book that its shop protects (DRM) opens only in the app of the shop. PRKS keeps the file, but it does not remove the protection. For Kindle books and other formats, save them as EPUB first, for example with the free program [calibre](https://calibre-ebook.com). A book whose pages are laid out like pictures, such as a comic, shows only its text and single pictures.

## Markdown and text files

PRKS opens Markdown (`.md`) and plain text (`.txt`), for example notes from another program or an old transcription. Add them as you add a PDF. Before you save, **Start of the text** shows the first lines. PRKS also reads older files in Windows-1250, Windows-1251, Windows-1252 and UTF-16. If the letters look wrong there, save the file as UTF-8 in another program and add it again.

The text opens beside your notes in the reader of e-books, so highlights, comments, Passages, **Find in the text** and **Letters and page** work the same. Markdown shows its headings, lists, tables and links; **Contents** lists the headings, and a Passage names its heading. Pictures that a Markdown file names are not shown. A plain text keeps its lines and has line numbers, and a Passage names its line. **Line numbers** in **Letters and page** takes the numbers away.

PRKS does not change the file, and **Download the file** gives you the original. To go on writing, use **Copy into a note**: it makes a new note with the whole text.

## More files

A source often comes with more than one file: a supplement, slides, a data table, a better scan. Add them in **Details → More files**, or drop them on that card. They belong to the source. They are not entries of their own, and PRKS does not cite them. A small number with a paperclip on the card of the source says how many there are.

Click a file to open it beside your notes. PDFs, e-books, sound files, videos, pictures, CSV and TSV tables, and Markdown and text files open in PRKS. A further e-book or text can be read, but not marked. A table can be sorted by a click on a column name and filtered with **Filter rows**, and it is read only. Any other file is only for download. The button with the title of the source goes back to its main file.

**Use as main file**, in the "…" menu of a file, puts for example a better scan in the place of the present PDF. The old file stays under More files. Highlights and Passages stay with the file on which you made them, and PRKS does not move them to the new one. You can change the two back at any time. A source of pictures and a video of a site cannot change places.

**Insert place** in the notes links to the file that is open. When you delete the source, its further files are deleted too.

## Processing queue

Use **Upload files** (the up arrow on a phone) or drop PDFs, e-books, Markdown and text files, sound files, videos and pictures anywhere on the page. Several pictures dropped here become one item each. Choose a filename to review it. The eye opens or closes the preview. The disk saves your draft and the trash button removes the queued file. Moving between drafts keeps your edits. **Save draft** leaves a file in the queue. **Save and import** saves edits first and stops if saving fails or you make another edit while it saves. Select one or more files to show **Import selected**. Save each edited draft before importing a batch.

A large file, such as a long recording, shows how much of it is on the server, about how long the rest takes, and how much space the server has after it. You can open other pages meanwhile, but keep PRKS open in the browser. After a lost connection the upload goes on by itself. If you closed the browser, choose the same file again within a day: PRKS sends only the rest. **Stop** ends the upload, and PRKS removes what is on the server; what it cannot remove at once goes by itself after a day. When all of the file is there, **Stop** goes, because PRKS then saves the file. PRKS refuses a file that does not fit on the server before it sends anything.

The Processing Files surface is for files that still need to be imported/organized. It also imports a BibTeX (`.bib`) or RIS (`.ris`) file saved as UTF-8 text. **Import .bib or .ris** shows every entry first, with any entry PRKS cannot read and any entry that matches a Work by DOI or ISBN. An entry with the same title, year and first author as a Work, or as an earlier entry, is marked as probably known and starts unticked; tick it to import it anyway. LaTeX letters, accents, dashes and quotation marks become normal text, and an entry with LaTeX code PRKS does not know names that code. You choose the entries, and **Import** creates them as Works without a PDF. **Add to** puts them all in one folder, an existing or a new one; without a choice they go to Uncategorized. **Keywords become tags** adds the keywords of each entry as tags and reuses the tags you have. **Link known authors** links authors who are already in People; it never creates a person, and an author PRKS is not sure about stays text. Each entry says what it gets. Nothing is created if any chosen entry is refused. If PRKS does not confirm an import, for example because the connection dropped, use **Try the import again**: PRKS creates each entry only once. It is operational UI rather than a normal research document surface, so not every workspace behavior necessarily applies to it.

## Offline expectations

Do not infer offline support from the presence of a page or control. PRKS separates disposable read caches from durable user intent. The exact supported mutation families are tracked in [docs/local-first-rollout-status.md](https://github.com/Fooftilly/PRKS/blob/master/docs/local-first-rollout-status.md).

See [Offline and Sync](Offline-and-Sync.md) for the model.


## Bulk organization

After selecting files you can reach **Status**, **Folder**, **Tags** and **Cite** directly, including on a phone. Check the file count and change before applying.

In **Folder**, search by folder name or parent path. Choose **No folder** to unfile the selection. Searching again clears a destination that no longer matches.

In **Tags**, choose **Add tags** or **Remove tags**. Search for each tag in turn. Checked tags stay selected across searches. Use **Show selected** to review them together before applying the change. Cached choices can be searched offline. Applying a bulk change requires a connection.

On supported work-list pages (folder, recent, search, file type, progress, and Saved View results), choose **Select**, pick files, and use the bulk toolbar to change progress, move or clear folders, or add and remove tags.

With a mouse you can also drag a file card to a folder in the tree beside the files. Rest on a closed folder to open it. If the card is selected, all selected files move. **Undo** in the message takes the move back.

A bulk action is one request and one database transaction. If any selected file or target is invalid, none of the selected files are changed.

## Undo a change

To change the status of an open file, click the status in Details and choose a symbol; it is saved at once. You can also type “set status” in the palette.

After you change a status, folder, tag, playlist, person link or group member, a message at the bottom left says what changed. Choose **Undo** in it, or press Ctrl+Z (Cmd+Z on macOS) while you are not typing. Undo takes back the last change only, and each file gets its own earlier value. It works offline too: PRKS sends it when the connection returns. A file that somebody changed later stays as it is, and the message says so.

## Saved Views

Run a search and choose **Save View**. Saved Views remember the search definition, not the current result list. Opening a Saved View always shows the files that match now.

Choose a view’s name or search summary to open its results. **Open as Search** lets you try different filters without changing the saved view. To update the view itself, choose the pencil, edit the name or filters, then choose **Save changes** or press Enter in a text field.

Saved Views are stored in the main PRKS database and included in backups. They are also searchable/openable from Ctrl/Cmd+K.

A Saved View is not a snapshot of matching work IDs. If files, tags, authors, publishers, or PDF text change, the next time you open the view it re-runs the current search engine.

## Reading a shared Library

The Library owner gives each member a role in Settings > Members. A Reader can open, search and cite everything, and cannot change the Library. PRKS shows **Reader** at the top of the window and leaves out the controls that would change something. Notes open in preview. Files that a Reader opens are listed in **Recent** on that device only.

If your role changes to Reader while a change still waits to be sent, PRKS does not send it. The button **changes on hold** at the top lists what waits; copy the text that you want to keep, or discard it. If you can edit again later, PRKS asks before it sends these changes. Text that you typed in notes and that was not saved stays on the page with **Copy text**. A form in which you typed stays open too, so that you can copy the text.

## Account

Settings > Account > Change password changes your password. Enter the current password and the new one twice. A new password needs at least 15 characters; a long passphrase works well, and any characters are allowed. PRKS refuses passwords from a list of breached passwords and passwords built mostly from your login, your name, the Library's name or the word PRKS. After a change every other browser and device is signed out; the browser you changed it in stays signed in. If you forget your password, ask the Library owner (Settings > Members > Reset password) or whoever runs PRKS (`admin reset-password`) for a one-time code. On the sign-in page, choose **Set up with a code**, then enter the code and your new password ([login security](https://github.com/Fooftilly/PRKS/blob/master/docs/login-security.md), "Changing and resetting a password").

Every sign-in needs your password and a passkey. A new account gets its passkey with its first one-time code: on the sign-in page choose **Set up with a code**, enter the code and a password, and your browser or phone creates the passkey. PRKS then shows ten recovery codes once. Keep them somewhere safe: each one signs you in once, after your password, when you do not have your passkey. If you lose every passkey and every recovery code, ask whoever runs PRKS (`admin reset-passkeys`) for a new code ([login security](https://github.com/Fooftilly/PRKS/blob/master/docs/login-security.md), "Passkeys").

Settings > Account > Passkeys lists your passkeys. Add a passkey on each device or security key you sign in with, rename one, or remove one you lost. You cannot remove your last passkey: add another first. Settings > Account > Recovery codes makes ten new codes and shows them once; every earlier code stops working. If Settings says that PRKS did not confirm the new codes, make new codes again: the earlier ones may have stopped working. Adding or removing a passkey, new recovery codes, member changes and a restore ask for your passkey first, unless you used it in the last five minutes. A backup download asks unless you used it in the last minute, because the backup can take a few minutes to prepare. If you lost every passkey, sign out, sign in with a recovery code, and add a new passkey within five minutes.

At sign-in, **Trusted device** is off by default. Leave it off on a shared or public computer. On a shared device the Library opens only while PRKS answers, and signing out removes this account's offline copy, cached PDFs, saved layouts and recovery copies of unsaved text from the browser. Turn it on only on your own device: the browser then opens the offline copy without a connection while you are signed in, and keeps it after you sign out. Settings > Account says which kind of device the browser is; to change it, sign out and sign in again. **Sign out and remove this account's data** removes the data on a trusted device too. If changes were not sent to the server yet, or recovery copies of unsaved text are kept, Settings lists them first: review them in Diagnostics to copy or download each one, or confirm to delete them. Settings also counts your saved workspaces: PRKS has no copy of them on the server, so signing out with removal deletes them. When a session on a shared device ends without a sign-out, the next start of PRKS in that browser removes the cached data and the open tabs; unsent changes, recovery copies and saved workspaces stay until you sign in again.

Settings > Account > Signed-in sessions lists where you are signed in: the browser and system, for example "Chrome on Linux", whether it is a trusted or a shared device, and when it was used. **This browser** marks the one you are using. Use the pencil button to give a device your own name; only you see that name. Sign out a device that you do not know, then change your password. When PRKS knows only the system, it shows the system. When it knows neither, it shows "Unknown device".

## Language

In **Settings > General**, choose a theme or language with one click. A new theme applies at once and keeps what you have open. Search for a language name to jump to the current choice without changing it. The language setting applies to this device. **System default** follows the browser's languages. Dates and numbers use the browser's region for the chosen language, if the browser lists one. With **System default** and no translation for the browser's languages, the text is English and dates and numbers follow the browser's first language. A chosen language always sets the formats itself: English on a French browser formats in English. PRKS never translates library content: titles, notes, names and tags stay as you typed them. English is the only complete translation; a message that a language lacks is shown in English.

## Reading and export settings

Tap anywhere in a switch row to change it, or focus the row and press Space. In **Settings > Reading & layout**, choose whether to reopen each PDF at its last page, use mobile navigation or show notes beside a PDF in narrow stacked views. These choices apply to this device. The last page itself belongs to your account: another browser or device where you are signed in opens the PDF at the same page. A page that you read offline is sent when PRKS is connected again, and the page that you read last wins. PRKS does not show it to other members. A backup of the library contains the last pages of all members, so an owner can find them there.

In **Settings > Export**, tap a field name to include it in or omit it from copied BibTeX. **Journal** also controls the book or proceedings title (`booktitle`) of a chapter or paper, and **Publisher** also controls the `institution` of a thesis or report. The count above the fields updates as you go. These choices apply across the library and leave the saved metadata intact.

## Command palette reference

Press Ctrl+K (Cmd+K on macOS), or choose **Search or jump**. The shortcut also works while you type in a text field or in notes.

Use it to:

- open files, folders, people, groups, playlists, Saved Views, Concepts, Positions, and Arguments/Stances
- search the library
- navigate to sections/progress views
- create files/folders/people/groups
- open any page of Settings, change the theme, download a backup, import citations or sign out. Other words find them too, for example `dark`, `password` or `export`

People, Progress, and Research sidebar shortcuts are collapsible. Active child routes stay visible without overwriting the collapsed preference.
