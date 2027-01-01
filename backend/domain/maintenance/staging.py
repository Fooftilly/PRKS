"""R1: stage an archive in ``restore_<run>`` and map its identities (L-B-1 #639; §11.4, §13.3).

Staging writes only into its own schema (and, for objects, adds keys the
data root does not have yet), so nothing it does is visible to the Library:

1. **Tables.** ``restore_<run>.<t>`` is built from the live table with
   ``CREATE TABLE … (LIKE prks.<t> INCLUDING DEFAULTS INCLUDING CONSTRAINTS
   INCLUDING INDEXES INCLUDING GENERATED)``, never by the migration runner,
   whose files name the live schemas. Each CSV member is copied (text
   ``COPY … FROM STDIN``) into an all-text load table and inserted from there
   with a cast of every column into its live type, so the interchange type,
   not the archive's server, decides how a value is read. Generated columns
   (the ``*_key`` identity keys) are recomputed by the insert under this
   instance's rules. Every ``library_id`` becomes the target Library's.
   Identity columns (the ``seq`` tiebreaks of ``roles`` and
   ``processing_item_roles``) are globally unique, so their archived values
   are replaced by fresh values from the live sequences, keeping each
   table's order; another Library's values are never hit, and R4 needs no
   ``setval``. The archive's rows must name exactly the archive's objects,
   with the hashes and sizes the archive carries for them.
2. **Identities.** ``_map_users``: an archive user that exists here maps to
   itself; any other maps to the restoring owner. ``_map_devices``: a device
   is keyed by its user, so an archive device maps to the same ``device_id``
   of the mapped user; that device is reused when it exists here and marked
   new otherwise (R4 inserts it; staging never writes ``prks.devices``).
   Every staged device key must name an archive device, and every user
   column of the staged rows is rewritten through the user map.
3. **Foreign keys.** ``LIKE`` copies no foreign key, so every foreign key of
   every content table is checked with a generated anti-join whose parent is
   where it will be after R4 (:func:`tables.parent_route`): the staged copy of
   a content table, live plus new devices, the live Library and users, or a
   live global table. A staged row whose entity ID is held by *another*
   Library here refuses the restore (entity IDs are global, so that would be
   restoring one Library over another while the original still holds them).
4. **Objects** (unless ``objects=False``, as for a backup's own
   verification). For each archive object, under the per-object lock that
   cleanup's settle also takes, a key another Library names, released or is
   restoring refuses the restore (:func:`lifecycle.held_by_another_library`,
   ``adopt``'s rule); otherwise a ``restore_run_objects`` row is inserted
   and committed; only then is the data root looked at: a missing key is
   written from the archive with exclusive create, a present key with the
   archive's hash is reused, and a present key with another hash aborts the
   restore (a live object is never overwritten). A file that the archive
   left out gets the same lock, checks and row, and its present key is reused
   too; a missing one stays missing, and the commit records it in
   ``prks.left_out_objects``. An object that is present loses its row there
   at once.

:func:`drop_staging` removes the schema; it is idempotent and is what every
abort, and the startup and maintenance cleanup, call. PRKS runs as a role
that cannot create or drop schemas, so both go through the owner's
``prks.create_restore_staging`` and ``prks.drop_restore_staging``
(``850_runtime_privileges.sql``).
"""

from __future__ import annotations

import hashlib
import uuid
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any, LiteralString, Optional, TypeVar

import psycopg
from psycopg import sql

from backend.db.library_isolation import InstanceScope, enter_instance_scope
from backend.domain.maintenance import tables
from backend.domain.maintenance.archive import Archive, ArchiveRefused, Member
from backend.domain.maintenance.format import IO_CHUNK_SIZE, object_references, objects_to_hold
from backend.domain.maintenance.connection import pin_interchange_settings
from backend.domain.objects import left_out, media_files, portraits, remote_images
from backend.domain.objects.ingest import PDF_MAGIC
from backend.domain.objects.left_out import LeftOut
from backend.domain.objects.lifecycle import OBJECT_LOCK_SQL, held_by_another_library
from backend.media.person_image import identify_cached_portrait_subtype
from backend.storage.objects import (
    NAMESPACE_ASSET_OBJECTS,
    NAMESPACE_PORTRAITS,
    NAMESPACE_REMOTE_IMAGES,
    InvalidStorageKey,
    ObjectExists,
    StorageBackend,
    StorageKey,
    StorageObjectError,
    WriteSink,
)

STAGING_PREFIX = "restore_"
_LOAD_PREFIX = "_load_"


def staging_schema(run_id: uuid.UUID) -> str:
    """``restore_<32 hex>``: one schema per run, so a stale one is found by its name."""
    return f"{STAGING_PREFIX}{run_id.hex}"


@dataclass(frozen=True)
class Staged:
    run_id: uuid.UUID
    schema: str
    target_library_id: str
    new_devices: int
    objects_written: int
    objects_reused: int
    absent: frozenset[StorageKey]


class StagingRefused(ArchiveRefused):
    """A restore R1 refuses (an identity collision, a broken key, a conflicting object)."""


# -- helpers ----------------------------------------------------------------------------------


_LIVE_COLUMNS_SQL: LiteralString = """
SELECT a.attname, format_type(a.atttypid, a.atttypmod)
  FROM pg_attribute a
 WHERE a.attrelid = to_regclass(%s) AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
 ORDER BY a.attnum
"""

_PRIMARY_KEY_SQL: LiteralString = """
SELECT a.attname
  FROM pg_index i
  JOIN LATERAL unnest(i.indkey) WITH ORDINALITY u(n, pos) ON true
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.n
 WHERE i.indrelid = to_regclass(%s) AND i.indisprimary
 ORDER BY u.pos
"""


def _copy_member(conn: psycopg.Connection[Any], archive: Archive, member: Member,
                 target: sql.Composable, columns: list[str], renew: Callable[[], None]) -> None:
    statement = sql.SQL("COPY {} ({}) FROM STDIN WITH (FORMAT csv, HEADER MATCH, ENCODING 'UTF8')").format(
        target, sql.SQL(", ").join(sql.Identifier(c) for c in columns))
    with archive.open_member(member) as handle, conn.cursor().copy(statement) as copy:
        while True:
            chunk = handle.read(IO_CHUNK_SIZE)
            if not chunk:
                break
            copy.write(chunk)
            renew()


def _count(conn: psycopg.Connection[Any], query: sql.Composable) -> int:
    row = conn.execute(sql.SQL("SELECT count(*) FROM ({}) q").format(query)).fetchone()
    assert row is not None
    return int(row[0])


# -- 1. tables --------------------------------------------------------------------------------


def _create_tables(conn: psycopg.Connection[Any], run_id: uuid.UUID, schema: str) -> None:
    # The runtime role cannot create schemas: the owner's function makes this one.
    row = conn.execute("SELECT prks.create_restore_staging(%s)", (run_id,)).fetchone()
    if row is None or row[0] != schema:
        raise RuntimeError("restore staging schema name mismatch")
    for table in tables.BACKUP_CONTENT_TABLES:
        live_schema, name = tables.split_name(table)
        conn.execute(sql.SQL(
            "CREATE TABLE {} (LIKE {} INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES "
            "INCLUDING GENERATED)").format(sql.Identifier(schema, name), sql.Identifier(live_schema, name)))


def _load_table(conn: psycopg.Connection[Any], archive: Archive, schema: str, table: str,
                target_library_id: str, renew: Callable[[], None]) -> None:
    _, name = tables.split_name(table)
    columns = [(row[0], row[1]) for row in conn.execute(_LIVE_COLUMNS_SQL, (table,)).fetchall()]
    load = sql.Identifier(schema, _LOAD_PREFIX + name)
    conn.execute(sql.SQL("CREATE TABLE {} ({})").format(
        load, sql.SQL(", ").join(sql.SQL("{} text").format(sql.Identifier(c)) for c, _ in columns)))
    _copy_member(conn, archive, archive.tables[table], load, [c for c, _ in columns], renew)
    loaded = _count(conn, sql.SQL("SELECT 1 FROM {}").format(load))
    if loaded != archive.tables[table].rows:
        raise StagingRefused("row_count", f"The backup's {table} rows do not match its manifest.")  # our name
    selects = []
    for column, pg_type in columns:
        if column == "library_id":
            selects.append(sql.Literal(target_library_id))
        else:
            selects.append(sql.SQL("CAST({} AS {})").format(sql.Identifier(column), sql.SQL(pg_type)))
    conn.execute(sql.SQL("INSERT INTO {} ({}) SELECT {} FROM {}").format(
        sql.Identifier(schema, name), sql.SQL(", ").join(sql.Identifier(c) for c, _ in columns),
        sql.SQL(", ").join(selects), load))
    conn.execute(sql.SQL("DROP TABLE {}").format(load))


_IDENTITY_COLUMNS_SQL: LiteralString = """
SELECT a.attname
  FROM pg_attribute a
 WHERE a.attrelid = to_regclass(%s) AND a.attnum > 0 AND NOT a.attisdropped AND a.attidentity <> ''
 ORDER BY a.attnum
"""


def _renumber_identities(conn: psycopg.Connection[Any], schema: str) -> None:
    """Give staged identity values fresh live-sequence values in their archived order."""
    for table in tables.BACKUP_CONTENT_TABLES:
        live_schema, name = tables.split_name(table)
        staged = sql.Identifier(schema, name)
        for (column,) in conn.execute(_IDENTITY_COLUMNS_SQL, (table,)).fetchall():
            col = sql.Identifier(column)
            # Negate first: the staged copy keeps the unique index, and a fresh
            # value may equal another row's archived one.
            conn.execute(sql.SQL("UPDATE {t} SET {c} = -{c}").format(t=staged, c=col))
            conn.execute(sql.SQL(
                "WITH fresh AS (SELECT v, row_number() OVER (ORDER BY v) AS n FROM ("
                "  SELECT nextval(pg_get_serial_sequence({live}, {name})) AS v"
                "    FROM generate_series(1, (SELECT count(*) FROM {t}))) s), "
                "old AS (SELECT {c} AS was, row_number() OVER (ORDER BY {c} DESC) AS n FROM {t}) "
                "UPDATE {t} SET {c} = fresh.v FROM old JOIN fresh USING (n) WHERE {t}.{c} = old.was"
            ).format(t=staged, c=col, live=sql.Literal(f"{live_schema}.{name}"), name=sql.Literal(column)))


def _check_object_references(conn: psycopg.Connection[Any], archive: Archive, schema: str,
                             target_library_id: str) -> None:
    named: dict[StorageKey, list[tuple[Optional[str], Optional[int]]]] = {}
    for namespace, name, sha256, size in conn.execute(
            object_references(schema), {"library_id": target_library_id}).fetchall():
        try:
            obj_key = StorageKey(namespace, name)
        except InvalidStorageKey:
            raise StagingRefused("object_missing", "The backup's rows name an object by an invalid key.") from None
    # Messages count objects and never name one: keys come from the archive.
        named.setdefault(obj_key, []).append((sha256, size))
    known: dict[StorageKey, Member | LeftOut] = {**archive.objects, **archive.left_out}
    needed = {row[0] for row in conn.execute(objects_to_hold(schema)).fetchall()}
    if any(obj_key.name in needed for obj_key in archive.left_out):
        raise StagingRefused("object_missing", "The backup leaves out a file that is not the recording of a Work.")
    missing = len(named.keys() - known.keys())
    if missing:
        raise StagingRefused("object_missing", f"The backup's rows name {missing} object(s) it does not carry.")
    extra = len(known.keys() - named.keys())
    if extra:
        raise StagingRefused("object_unreferenced", f"The backup carries {extra} object(s) no row names.")
    mismatched = sum(
        1 for obj_key, recorded in named.items()
        if any((sha256 is not None and sha256 != known[obj_key].sha256)
               or (size is not None and size != known[obj_key].size) for sha256, size in recorded))
    if mismatched:
        raise StagingRefused("object_mismatch",
                             f"The backup's rows record other contents for {mismatched} object(s) than it carries.")


_IMAGE_SUFFIXES = {
    NAMESPACE_PORTRAITS: {suffix: subtype for subtype, suffix in portraits.SUFFIXES.items()},
    NAMESPACE_REMOTE_IMAGES: {suffix: subtype for subtype, suffix in remote_images.SUFFIXES.items()},
}
# Long enough for every signature below: WebP's is the longest (bytes 8 to 12).
_HEAD_BYTES = 12


def _declared_type_holds(obj_key: StorageKey, head: bytes) -> bool:
    """Whether ``head`` starts the type the key's namespace and name declare, as PRKS writes it."""
    if obj_key.namespace == NAMESPACE_ASSET_OBJECTS:
        media_format = media_files.format_of_name(obj_key.name)
        if media_format is not None:
            return media_files.holds(media_format, head)
        return obj_key.name.endswith(".pdf") and head.startswith(PDF_MAGIC)
    suffixes = _IMAGE_SUFFIXES[obj_key.namespace]
    subtype = next((subtype for suffix, subtype in suffixes.items() if obj_key.name.endswith(suffix)), None)
    return subtype is not None and identify_cached_portrait_subtype(head) == subtype


def _check_object_types(archive: Archive, renew: Callable[[], None]) -> None:
    """Refuse the restore when any object is not the type its key declares; before any object is written."""
    wrong = 0
    for obj_key, member in archive.objects.items():
        head = b""
        with archive.open_member(member) as handle:
            while len(head) < min(_HEAD_BYTES, member.size):
                head += handle.read(_HEAD_BYTES - len(head))
        if not _declared_type_holds(obj_key, head):
            wrong += 1
        renew()
    if wrong:
        raise StagingRefused("object_type", f"{wrong} object(s) of the backup are not the type their names declare.")


# -- 2. identities ----------------------------------------------------------------------------


def _load_identities(conn: psycopg.Connection[Any], archive: Archive, schema: str, library_id: str,
                     owner_user_id: str, renew: Callable[[], None]) -> int:
    users = sql.Identifier(schema, "_archive_users")
    devices = sql.Identifier(schema, "_archive_devices")
    conn.execute(sql.SQL("CREATE TABLE {} (archive_user_id text PRIMARY KEY, display_name text)").format(users))
    conn.execute(sql.SQL("CREATE TABLE {} (device_id uuid NOT NULL, archive_user_id text NOT NULL, "
                         "label text, first_seen timestamptz NOT NULL, "
                         "PRIMARY KEY (archive_user_id, device_id))").format(devices))
    _copy_member(conn, archive, archive.users, users, ["archive_user_id", "display_name"], renew)
    if _count(conn, sql.SQL("SELECT 1 FROM {}").format(users)) != archive.users.rows:
        raise StagingRefused("row_count", "The backup's users do not match its manifest.")
    _copy_member(conn, archive, archive.devices, devices, ["device_id", "archive_user_id", "label", "first_seen"],
                 renew)
    map_users = sql.Identifier(schema, "_map_users")
    map_devices = sql.Identifier(schema, "_map_devices")
    conn.execute(sql.SQL(
        "CREATE TABLE {map} AS SELECT a.archive_user_id, COALESCE(u.id, {owner}) AS user_id "
        "FROM {users} a LEFT JOIN prks.users u ON u.id = a.archive_user_id").format(
            map=map_users, owner=sql.Literal(owner_user_id), users=users))
    conn.execute(sql.SQL("ALTER TABLE {} ADD PRIMARY KEY (archive_user_id)").format(map_users))
    mapped = _count(conn, sql.SQL("SELECT 1 FROM {devices} d JOIN {users} m USING (archive_user_id)").format(
        devices=devices, users=map_users))
    if mapped != archive.devices.rows:
        raise StagingRefused("identity", "A device in the backup has no user in the backup.")
    # Archive users that map to one user here share its device of the same id.
    conn.execute(sql.SQL(
        "CREATE TABLE {map} AS SELECT DISTINCT ON (m.user_id, d.device_id) m.user_id, d.device_id, d.label, "
        "d.first_seen, (live.id IS NULL) AS is_new "
        "FROM {devices} d JOIN {users} m USING (archive_user_id) "
        "LEFT JOIN prks.devices live ON live.user_id = m.user_id AND live.id = d.device_id "
        "ORDER BY m.user_id, d.device_id, d.first_seen").format(
            map=map_devices, devices=devices, users=map_users))
    conn.execute(sql.SQL("ALTER TABLE {} ADD PRIMARY KEY (user_id, device_id)").format(map_devices))
    found = tables.identity_columns(conn)
    # Checked in archive terms, before the user rewrite below.
    for fk in found["prks.devices"]:
        _, name = tables.split_name(fk.table)
        child = dict(zip(fk.parent_columns, fk.columns))
        unmapped = _count(conn, sql.SQL(
            "SELECT 1 FROM {t} s WHERE s.{c} IS NOT NULL AND NOT EXISTS "
            "(SELECT 1 FROM {d} d WHERE d.archive_user_id = s.{u} AND d.device_id = s.{c})").format(
                t=sql.Identifier(schema, name), c=sql.Identifier(child["id"]), u=sql.Identifier(child["user_id"]),
                d=devices))
        if unmapped:
            raise StagingRefused("identity", f"The backup's {fk.table}.{child['id']} names an identity the "
                                             "backup does not carry.")
    # Archive users that map to one user here may each have a place in one file: the newest stays.
    conn.execute(sql.SQL(
        "DELETE FROM {t} s USING {m} m, {t} newer, {m} n "
        "WHERE m.archive_user_id = s.user_id AND n.archive_user_id = newer.user_id AND n.user_id = m.user_id "
        "AND s.library_id = {library} AND newer.library_id = s.library_id "
        "AND newer.asset_id = s.asset_id AND (newer.read_at, newer.user_id) > (s.read_at, s.user_id)").format(
            t=sql.Identifier(schema, "reading_places"), m=map_users, library=sql.Literal(library_id)))
    # They have one list of pins here: the one changed last.
    conn.execute(sql.SQL(
        "DELETE FROM {t} s USING {m} m, {t} newer, {m} n "
        "WHERE m.archive_user_id = s.user_id AND n.archive_user_id = newer.user_id AND n.user_id = m.user_id "
        "AND s.library_id = {library} AND newer.library_id = s.library_id "
        "AND (newer.changed_at, newer.user_id) > (s.changed_at, s.user_id)").format(
            t=sql.Identifier(schema, "pin_lists"), m=map_users, library=sql.Literal(library_id)))
    for fk in found["prks.users"]:
        _, name = tables.split_name(fk.table)
        (column,) = fk.columns
        staged = sql.Identifier(schema, name)
        unmapped = _count(conn, sql.SQL(
            "SELECT 1 FROM {t} s WHERE s.{c} IS NOT NULL AND NOT EXISTS "
            "(SELECT 1 FROM {m} m WHERE m.archive_user_id = s.{c})").format(
                t=staged, c=sql.Identifier(column), m=map_users))
        if unmapped:
            raise StagingRefused("identity", f"The backup's {fk.table}.{column} names an identity the "
                                             "backup does not carry.")
        conn.execute(sql.SQL("UPDATE {t} s SET {c} = m.user_id FROM {m} m WHERE m.archive_user_id = s.{c}").format(
            t=staged, c=sql.Identifier(column), m=map_users))
    new = _count(conn, sql.SQL("SELECT 1 FROM {} WHERE is_new").format(map_devices))
    return new


# -- 3. keys ----------------------------------------------------------------------------------


def _check_foreign_keys(conn: psycopg.Connection[Any], schema: str) -> None:
    for table in tables.BACKUP_CONTENT_TABLES:
        _, name = tables.split_name(table)
        for fk in tables.foreign_keys(conn, table):
            route = fk.route
            parent_schema, parent_name = fk.parent.split(".", 1)
            if route is tables.ParentRoute.STAGED:
                parent: sql.Composable = sql.Identifier(schema, parent_name)
            elif route is tables.ParentRoute.DEVICES:
                parent = sql.SQL("(SELECT user_id, id FROM prks.devices UNION ALL "
                                 "SELECT user_id, device_id FROM {} WHERE is_new)").format(
                    sql.Identifier(schema, "_map_devices"))
            else:
                parent = sql.Identifier(parent_schema, parent_name)
            not_null = sql.SQL(" AND ").join(
                sql.SQL("c.{} IS NOT NULL").format(sql.Identifier(c)) for c in fk.columns)
            match = sql.SQL(" AND ").join(
                sql.SQL("p.{} = c.{}").format(sql.Identifier(pc), sql.Identifier(cc))
                for cc, pc in zip(fk.columns, fk.parent_columns))
            broken = _count(conn, sql.SQL(
                "SELECT 1 FROM {child} c WHERE {not_null} AND NOT EXISTS (SELECT 1 FROM {parent} p WHERE {match})"
            ).format(child=sql.Identifier(schema, name), not_null=not_null, parent=parent, match=match))
            if broken:
                raise StagingRefused("foreign_key", f"The backup's {table} rows refer to missing "
                                                    f"{fk.parent} rows ({fk.name}).")


# Each table's (child, parent) columns of a hierarchy the domain keeps acyclic.
_HIERARCHIES: tuple[tuple[str, str, str], ...] = (
    ("concept_parents", "child_concept_id", "parent_concept_id"),
    ("research_questions", "id", "parent_question_id"),
)


def _check_hierarchies(conn: psycopg.Connection[Any], schema: str) -> None:
    for name, child, parent in _HIERARCHIES:
        looped = _count(conn, sql.SQL(
            "WITH RECURSIVE up(start, node) AS ("
            " SELECT {child}, {parent} FROM {table} WHERE {parent} IS NOT NULL"
            " UNION SELECT up.start, e.{parent} FROM up JOIN {table} e ON e.{child} = up.node"
            " WHERE e.{parent} IS NOT NULL"
            ") SELECT 1 FROM up WHERE start = node LIMIT 1").format(
                table=sql.Identifier(schema, name), child=sql.Identifier(child), parent=sql.Identifier(parent)))
        if looped:
            raise StagingRefused("hierarchy_cycle", f"The backup's prks.{name} rows form a cycle.")


_GLOBAL_KEYS_SQL: LiteralString = """
SELECT array_agg(a.attname ORDER BY u.pos), i.indnullsnotdistinct, pg_get_expr(i.indpred, i.indrelid)
  FROM pg_index i
  JOIN LATERAL unnest(i.indkey) WITH ORDINALITY u(n, pos) ON true
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.n
 WHERE i.indrelid = to_regclass(%s) AND i.indisunique AND NOT (0 = ANY (i.indkey))
 GROUP BY i.indexrelid, i.indnullsnotdistinct, i.indpred, i.indrelid
HAVING NOT bool_or(a.attname = 'library_id')
"""


def _check_foreign_library_ids(conn: psycopg.Connection[Any], schema: str, target_library_id: str) -> None:
    """Refuse staged rows that another Library holds under a globally unique key.

    Only a unique key without ``library_id`` is global (entity IDs, keys such
    as a role's Work and Person, and partial ones such as a Processing item's
    object locator); a Library-scoped key such as a tag's
    ``(library_id, key)`` is shared by design and never a collision.
    """
    for table in tables.BACKUP_CONTENT_TABLES:
        live_schema, name = tables.split_name(table)
        for columns, nulls_not_distinct, predicate in conn.execute(_GLOBAL_KEYS_SQL, (table,)).fetchall():
            same = sql.SQL(" IS NOT DISTINCT FROM ") if nulls_not_distinct else sql.SQL(" = ")
            match = sql.SQL(" AND ").join(
                sql.SQL("l.{c}{op}s.{c}").format(c=sql.Identifier(c), op=same) for c in columns)
            # A partial index is unique only among the rows its predicate (the
            # catalogue's own text, over unqualified columns) admits.
            where = sql.SQL(" WHERE ({})").format(sql.SQL(predicate)) if predicate else sql.SQL("")
            held = _count(conn, sql.SQL(
                "SELECT 1 FROM (SELECT * FROM {staged}{where}) s JOIN (SELECT * FROM {live}{where}) l ON {match} "
                "WHERE l.library_id <> {lib}").format(
                    staged=sql.Identifier(schema, name), live=sql.Identifier(live_schema, name), where=where,
                    match=match, lib=sql.Literal(target_library_id)))
            if held:
                raise StagingRefused(
                    "ids_in_other_library",
                    "Another library here still holds records of this backup. Restore it over its own library.")


# -- 4. objects -------------------------------------------------------------------------------

_STAGE_OBJECT_SQL: LiteralString = (
    "INSERT INTO prks.restore_run_objects (run_id, namespace, name) VALUES (%s, %s, %s) ON CONFLICT DO NOTHING"
)


@dataclass(frozen=True)
class StagedObjects:
    written: int
    reused: int
    #: What the archive left out and the data root does not have either.
    absent: frozenset[StorageKey]


def stage_objects(conn: psycopg.Connection[Any], archive: Archive, run_id: uuid.UUID, target_library_id: str,
                  storage: StorageBackend, renew: Callable[[], None], keys: Iterable[StorageKey]) -> StagedObjects:
    """Give the data root the archive's objects under ``keys``."""
    written = reused = 0
    absent: set[StorageKey] = set()
    for obj_key in sorted(keys, key=str):
        member = archive.objects.get(obj_key)
        with conn.transaction(), enter_instance_scope(conn, InstanceScope.RESTORE):
            conn.execute(OBJECT_LOCK_SQL, (str(obj_key),))
            # adopt()'s rule: a key another Library names, released or is
            # restoring is never this Library's, even with the same bytes.
            if held_by_another_library(conn.execute, obj_key, target_library_id):
                raise StagingRefused(
                    "object_in_other_library",
                    "Another library here holds a stored object of this backup. Restore it over its own library.")
            _same_as_recorded(conn, target_library_id, obj_key, member or archive.left_out[obj_key])
            conn.execute(_STAGE_OBJECT_SQL, (run_id, obj_key.namespace, obj_key.name))
        # The committed row is a reference cleanup's settle reads under the same
        # lock (lifecycle._STAGED_REFERENCES) while the run is running, so no
        # settle can delete this key from here on; a settle that won the lock
        # first has already deleted it, and it is written fresh below. The
        # row goes only when the run commits (R4's rows then name the key) or
        # fails (recovery claims it), and the lease renewed per chunk stops a
        # run whose recovery has begun.
        wrote = False
        if member is None:
            if storage.stat(obj_key) is None:
                absent.add(obj_key)
            else:
                _reuse(storage, obj_key, archive.left_out[obj_key], renew)
                reused += 1
        else:
            wrote = _place_object(archive, storage, obj_key, member, renew)
            written += wrote
            reused += not wrote
        if obj_key not in absent:
            # Now, not when the run commits: the live records can name the object, and it stays when the run fails.
            # Under the lock: :func:`still_absent` of another run either sees the object, or its row is deleted here.
            with conn.transaction(), enter_instance_scope(conn, InstanceScope.RESTORE):
                conn.execute(OBJECT_LOCK_SQL, (str(obj_key),))
                try:
                    _same_as_recorded(conn, target_library_id, obj_key, member or archive.left_out[obj_key])
                except StagingRefused:
                    if wrote:
                        storage.delete(obj_key)
                    raise
                left_out.forget(conn.execute, target_library_id, [obj_key])
        renew()
    return StagedObjects(written, reused, frozenset(absent))


def _same_as_recorded(conn: psycopg.Connection[Any], library_id: str, obj_key: StorageKey,
                      expected: Member | LeftOut) -> None:
    """Refuse other bytes for a file that the live records name and do not have."""
    recorded = left_out.recorded(conn.execute, library_id, [obj_key]).get(obj_key)
    if recorded is not None and (recorded.size, recorded.sha256) != (expected.size, expected.sha256):
        raise StagingRefused("object_conflict", "The Library names another file under the name of a stored object.")


_T = TypeVar("_T")


class StoredMeanwhile(Exception):
    """Another run of the Library stored a file that was not there."""


def still_absent(execute: Callable[[LiteralString, Any], Any], storage: StorageBackend,
                 files: Iterable[StorageKey]) -> None:
    """Keep the files absent until the transaction that writes their rows ends, or raise :class:`StoredMeanwhile`."""
    for key in sorted(files, key=str):
        execute(OBJECT_LOCK_SQL, (str(key),))
        if storage.stat(key) is not None:
            raise StoredMeanwhile


def with_absent(storage: StorageBackend, files: Mapping[StorageKey, LeftOut], renew: Callable[[], None],
                commit: Callable[[dict[StorageKey, LeftOut]], _T]) -> _T:
    """Run ``commit``, which calls :func:`still_absent`, with the files that are not there.

    One that another run stored is verified here: ``commit`` holds the row of the run, so the lease cannot be
    renewed while it reads a large file.
    """
    absent = dict(files)
    while True:
        for key in sorted(absent, key=str):
            renew()
            if storage.stat(key) is not None:
                _reuse(storage, key, absent.pop(key), renew)
        try:
            return commit(absent)
        except StoredMeanwhile:
            renew()


def _place_object(archive: Archive, storage: StorageBackend, obj_key: StorageKey, member: Member,
                  renew: Callable[[], None]) -> bool:
    """Write a missing object from the archive (True) or reuse a matching one (False)."""
    if storage.stat(obj_key) is not None:
        _reuse(storage, obj_key, member, renew)
        return False

    def write(stream: WriteSink) -> None:
        with archive.open_member(member) as handle:
            while True:
                chunk = handle.read(IO_CHUNK_SIZE)
                if not chunk:
                    break
                stream.write(chunk)
                renew()

    try:
        info = storage.put_new(obj_key, write, hash=True)
    except ObjectExists:
        _reuse(storage, obj_key, member, renew)
        return False
    if info.sha256 != member.sha256 or info.size != member.size:
        raise StagingRefused("object_conflict", "A backup object did not write back intact.")
    return True


def holds(storage: StorageBackend, obj_key: StorageKey, member: Member | LeftOut,
          renew: Callable[[], None] = lambda: None) -> bool:
    """Whether the key holds exactly the bytes of ``member``; hashed in chunks, renewing."""
    digest = hashlib.sha256()
    size = 0
    try:
        with storage.open_read(obj_key) as handle:
            while chunk := handle.read(IO_CHUNK_SIZE):
                digest.update(chunk)
                size += len(chunk)
                renew()
    except (OSError, StorageObjectError):
        size = -1  # unreadable or gone: not provably the archive's copy
    return size == member.size and digest.hexdigest() == member.sha256


def _reuse(storage: StorageBackend, obj_key: StorageKey, member: Member | LeftOut, renew: Callable[[], None]) -> None:
    """Accept a present key only if it holds exactly the archive's bytes."""
    if not holds(storage, obj_key, member, renew):
        raise StagingRefused("object_conflict",
                             "A stored object differs from the backup's copy; it is never overwritten.")


# -- the phase --------------------------------------------------------------------------------


def stage(conn: psycopg.Connection[Any], archive: Archive, *, run_id: uuid.UUID, target_library_id: str,
          owner_user_id: str, storage: Optional[StorageBackend] = None,
          renew: Callable[[], None] = lambda: None) -> Staged:
    """R1 on the run's maintenance connection; see the module docstring.

    The tables, maps and checks are built in one transaction, so a failure
    (``53100`` included) leaves no half-built schema behind; the caller still
    calls :func:`drop_staging` on every abort. With ``storage=None`` objects
    are not staged (a backup's own verification).
    """
    schema = staging_schema(run_id)
    with conn.transaction(), enter_instance_scope(conn, InstanceScope.RESTORE):
        pin_interchange_settings(conn)
        _create_tables(conn, run_id, schema)
        for table in tables.BACKUP_CONTENT_TABLES:
            _load_table(conn, archive, schema, table, target_library_id, renew)
            renew()
        _renumber_identities(conn, schema)
        _check_object_references(conn, archive, schema, target_library_id)
        _check_object_types(archive, renew)
        new_devices = _load_identities(conn, archive, schema, target_library_id, owner_user_id, renew)
        _check_foreign_library_ids(conn, schema, target_library_id)
        _check_foreign_keys(conn, schema)
        _check_hierarchies(conn, schema)
    placed = StagedObjects(0, 0, frozenset())
    if storage is not None:
        placed = stage_objects(conn, archive, run_id, target_library_id, storage, renew,
                               archive.objects.keys() | archive.left_out.keys())
    return Staged(run_id=run_id, schema=schema, target_library_id=target_library_id, new_devices=new_devices,
                  objects_written=placed.written, objects_reused=placed.reused, absent=placed.absent)


def drop_staging(conn: psycopg.Connection[Any], run_id: uuid.UUID) -> None:
    """Drop ``restore_<run>`` if it exists; idempotent."""
    conn.execute("SELECT prks.drop_restore_staging(%s)", (run_id,))
