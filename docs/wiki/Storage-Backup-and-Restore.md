# Storage, Backup, and Restore

PRKS stores canonical research data locally and provides an application-level backup/restore format.

## Storage root

`PRKS_STORAGE` selects the persistent-data root. Without it, normal repository runs use `data/`. `python prks_app.py --storage-root PATH` overrides both for one run.

Each storage root has a `prks-root.json` marker that PRKS creates the first time it opens the root. It identifies the root's files (`storage_root_id`). PRKS will not start on a non-empty directory that is not a PRKS library, which catches a mistyped path or an unmounted disk. Web processes, the `worker` and `migrate` share a storage root. The first web process to open a brand-new root binds it; a second web process started at that same moment stops at startup, so start more once the first is ready. The marker is not included in backups, and restoring into a root keeps that root's marker.

Canonical data is the Library in the PostgreSQL database plus the managed research files in the storage root (PDFs and portraits, stored as immutable objects). Thumbnail caches, PDF text-search rows, research-reference rows, and similar rebuildable data are derived.

For the full path/environment-variable reference, see [Configuration and Operations](Configuration-and-Operations.md).

**Settings → Storage** shows the Library owner how much space PDFs, e-books, texts, videos, sound files, pictures, other files and previews use, and the ten largest files with links to them.

## Backup and restore

Use **Settings → Backup → Download backup**. That is the supported way to preserve a PRKS library. The file is named after the Library and your local time, such as `PRKS Library 2026-12-26 2048.prks-backup`, and restore accepts any file name. The page shows when the last backup was made and by whom. A backup counts from the moment it is made: PRKS cannot see whether your browser saved the file.

PRKS refuses the download of an archive it made 24 hours after it made it. The worker deletes the file at its next maintenance pass after that time: at most once a minute, after the job it runs ends. So the data root does not keep full copies of the Library for longer than that. Download the archive in that time, or make a new backup.

`admin backup --out` refuses a directory inside the data root's `.prks-maintenance` directory, because the worker deletes the files there. Keep operator backups outside the data root.

A verified `.prks-backup` archive (format 2) holds one Library:

- a consistent snapshot of the Library's rows in the database (works, people, roles, tags, folders, playlists, annotations, relationships, research, Files for Processing items, and the Library's settings), one CSV file per table
- every managed object that snapshot names: PDFs, e-books, texts, sound files, videos, pictures, the other files of a source, portraits, and the files queued in Files for Processing
- display names of the Library's users and devices, but no login names, passwords, or sessions

It does **not** include thumbnails, the derived search and research-reference rows, logs, or temporary maintenance files. After a restore those are rebuilt in the background.

**A smaller backup without recordings and videos.** When the Library has sound files or own video files, **Leave out recordings and videos** makes a backup without them. The backup still holds the entries, notes, marks and transcripts, and it names each file that it does not hold. **Verify** and the restore dialog show these entries before you replace anything. After the restore, a recording or video plays only when its file is still on this server. The others are listed in **Settings → Storage** under **Not in the restored backup**. To get such a file back, restore a backup that holds it. Recordings and videos that wait in Files for Processing are always in the backup. Keep at least one full backup: a backup without recordings and videos does not protect them.

`.prks-backup` files hold private research data. Store them as carefully as the live library. The archive is ZIP-based, but restore it through PRKS (**Settings → Backup**) rather than unzipping it into `/data` by hand.

Do not open the archive's CSV files in a spreadsheet program. They keep each value exactly as stored, so a value that starts with `=`, `+`, `-` or `@` can run as a formula there.

Restore uploads the archive, verifies its structure, hashes, and schema compatibility, and stages its rows and objects. It then shows the current Library beside the backup, offers a backup of the current Library, and asks you to type `RESTORE` before replacing it. After the restore a message names the date and the contents of the backup. A malformed or corrupt backup cannot change live data. The replacement is one database transaction: if restore stops before it commits, the previous Library stays as it was.

To get back single entries that were deleted, verify the backup and choose **Look inside**. PRKS lists the files, folders, playlists, people, people groups, concepts, positions, arguments, projects and notes of the backup, with search, and marks the ones that your library does not have. Tick them and choose **Bring back**. A file returns with its PDF, notes, highlights and tags, and in its folder. Entries that it links to and that are missing too, such as an author, return with it. A link in the text of a note brings its concept or argument, but not a file, a person or another note: tick those too. The link works again when its target is back. PRKS adds all the ticked entries or none, and never changes an entry that your library has. The backup must be of the same Library. Other devices show the entries the next time they read the server.

A backup reads one database snapshot and never blocks ordinary edits; objects that snapshot names are kept until the backup has copied them. During a restore the Library is in maintenance: requests to it are answered 503 `MAINTENANCE` until the replacement commits. The commit advances the Library epoch, so a client still holding the old epoch is answered 409 and must reload.

The backup does not include machine-specific deployment settings (`PRKS_STORAGE`, bind host, Docker UID/GID, and similar). A backup made under Docker `/data` can be restored to `./data` or another `PRKS_STORAGE`. Browser `localStorage` (theme, language, force-mobile layout, open workspace tabs/split layout, and other device-only settings) is not part of the server backup.

There is no cloud backup, schedule, or encryption in this release. If you copy a `.prks-backup` off a trusted disk, use filesystem or container encryption, or wait for a later encrypted-backup feature.

### Emergency cold copy

If you cannot use Settings backup, stop PRKS and PostgreSQL first, then copy both the database's data directory and the entire storage root, taken at the same moment, and keep them together. A copy of the storage root alone does not contain the Library.

Docker:

```bash
docker compose stop
# copy the host storage directory (normally ./data) and the database volume
# (pgdata) to a backup location outside the live storage tree
docker compose start
```

The copy destination must be outside the live storage tree. Do not copy into `./data` or into `/data`.

## Schema compatibility

PRKS applies its PostgreSQL schema at startup (or in the `migrate` process) and refuses a database migrated by a newer PRKS rather than attempting a downgrade. Before 1.0 there is no migration from a pre-0.8 SQLite Library. See [Configuration and Operations](Configuration-and-Operations.md#database-migrations).

## What backup does not preserve

Machine-specific deployment configuration is not research data. Bind address, Docker UID/GID, `PRKS_STORAGE`, the database URL, and other deployment settings are not portable library state.

Browser-local workspace state—theme, open tabs, split layout, and similar localStorage state—is also not part of the server backup.
