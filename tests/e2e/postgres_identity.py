"""A disposable PostgreSQL Library for each E2E server (#629 L-F-1, PR 1/3).

Every E2E ``AppServer`` runs the PostgreSQL-backed authenticated runtime:
``PRKS_AUTH=loopback-owner`` against its own database, created from the
migrated template of :mod:`tests.pg.harness` (``PRKS_TEST_DATABASE_URL``,
which ``scripts/test-postgres`` documents). There is no SQLite fallback: a
missing server fails the run instead of skipping it.

Order matters. Bootstrap claims the storage root only while the root holds no
objects (``docs/postgresql-architecture.md`` §9.2), so the empty root is
marked and paired first and the seed is copied in afterwards.

The server serves its Library from this database (PG-C2 #641): the seed
writes through the PostgreSQL facade as the owner (:func:`seed_postgres_library`),
and the embedded worker runs the jobs the seed queued.
"""

from __future__ import annotations

import base64
import functools
import json
import os
import tempfile
import threading
from contextlib import contextmanager
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, LiteralString, Optional

# The planner imports this module without the runtime dependencies.
if TYPE_CHECKING:
    from backend.domain.identity.request_context import RequestContext
    from backend.domain.search.text import Extracted
    from backend.library import PostgresLibrary
    from backend.media.pdf_thumbnail import Thumbnail
    from tests.software_authenticator import SoftwareAuthenticator


AUTH_MODE = "loopback-owner"
SESSION_MODE = "session"
OWNER_LOGIN = "owner"
OWNER_DISPLAY_NAME = "E2E Owner"
LIBRARY_NAME = "E2E Library"
# Every E2E account's password. Loopback-owner never signs in; session-mode
# tests sign in with it and the account's passkey (:func:`sign_in`).
PASSWORD = "e2e account passphrase"
# A session-mode server is opened at http://localhost: browsers refuse an IP
# address as a WebAuthn relying party.
SESSION_HOST = "localhost"

_hash_lock = threading.Lock()
_owner_hash: Optional[str] = None


class PostgresUnavailable(RuntimeError):
    """The E2E run has no disposable PostgreSQL server."""


@dataclass(frozen=True)
class E2ELibrary:
    """One server's database and the identity bootstrap gave it."""

    database: str
    conninfo: str
    instance_id: str
    user_id: str
    library_id: str
    auth: str = AUTH_MODE
    # Login name -> user id: the owner and every member added with it.
    accounts: Mapping[str, str] = field(default_factory=dict)
    # Login name -> the passkey of that account (session mode only).
    passkeys: Mapping[str, SoftwareAuthenticator] = field(default_factory=dict, compare=False, repr=False)

    def server_env(self) -> dict[str, str]:
        """Environment for ``prks_app.py --testing`` on this database.

        The embedded worker runs, so the seed's text and research jobs
        complete.
        """
        return {"PRKS_AUTH": self.auth, "PRKS_DATABASE_URL": self.conninfo}

    @property
    def fixture_conninfo(self) -> str:
        """As :attr:`conninfo`, in instance scope: test setup and inspection, never the server."""
        from psycopg.conninfo import make_conninfo

        return make_conninfo(self.conninfo, options="-c prks.scope=instance")

    def drop(self) -> None:
        from tests.pg.harness import get_harness

        get_harness().drop_database(self.database)


@contextmanager
def owner_library(library: E2ELibrary, storage_root: str):
    """The :class:`~backend.library.PostgresLibrary` of ``library``, and its owner's context.

    The context is a fresh session of the bootstrap owner at the Library's
    current epoch, passed to each domain call (or bound with
    ``acting_as(context)`` for the seeds). The database pool closes when the
    block ends.
    """
    from backend.db.config import DatabaseConfig
    from backend.db.database import Database
    from backend.domain.identity import sessions
    from backend.domain.identity.request_context import RequestContext
    from backend.domain.search.text import Extracted
    from backend.library import PostgresLibrary
    from backend.storage.config import StorageConfig

    db = Database(DatabaseConfig(conninfo=library.conninfo, role="test", pool_min=0, pool_max=2))
    try:
        def owner_session(tx):
            epoch = tx.execute(
                "SELECT epoch FROM prks.libraries WHERE id = %s", (library.library_id,)
            ).fetchone()["epoch"]
            return sessions.create_session(tx, user_id=library.user_id, library_id=library.library_id), epoch

        new, epoch = db.command(owner_session)
        valid = sessions.resolve_session(db, new.token.reveal())
        if valid is None:  # pragma: no cover - the session was just created
            raise RuntimeError("the E2E owner session does not resolve")
        handle = PostgresLibrary(db, storage=StorageConfig.for_testing(os.path.realpath(storage_root)))
        yield handle, RequestContext.for_session(valid, epoch=epoch)
    finally:
        db.close()


def seed_postgres_library(seed_fn, storage_root: str, library: E2ELibrary) -> dict:
    """Run ``seed_fn(storage_root)`` against ``library``'s PostgreSQL Library, as its owner.

    The seed functions (``tests/e2e/fixtures.py``) call the domain commands
    with the bound :class:`~backend.library.PostgresLibrary`'s database and
    :func:`tests.acting_context.current_context`, a session of the bootstrap
    owner. Managed PDFs are copied into the root first and adopted by the
    create, and their text and thumbnails are already derived when the server
    starts.
    """
    from tests.acting_context import acting_as
    from tests.e2e.fixtures import seeding_into

    with owner_library(library, storage_root) as (handle, ctx):
        with acting_as(ctx), seeding_into(handle):
            ids = seed_fn(storage_root) or {}
        derive_seeded_pdfs(handle, ctx)
        return ids


@functools.lru_cache(maxsize=32)
def _pdf_text(pdf: bytes) -> Optional[Extracted]:
    from backend.domain.search import text
    from backend.pdf.pdf_text import PDFTextExtractionError

    with tempfile.NamedTemporaryFile(suffix=".pdf") as copy:
        copy.write(pdf)
        copy.flush()
        try:
            return text.extract_pdf(copy.name)
        except PDFTextExtractionError:
            return None


@functools.lru_cache(maxsize=32)
def _pdf_thumbnail(pdf: bytes, page: int) -> Thumbnail:
    from backend.media import pdf_thumbnail

    with tempfile.NamedTemporaryFile(suffix=".pdf") as copy:
        copy.write(pdf)
        copy.flush()
        return pdf_thumbnail.render_bounded(copy.name, page)


_SEEDED_PDFS: LiteralString = """
SELECT id, work_id, storage_locator, content_sha256, coalesce(thumb_page, 1) AS page
FROM prks.assets
WHERE library_id = %(library_id)s AND kind = 'managed_file' AND content_sha256 IS NOT NULL
"""


def derive_seeded_pdfs(library: PostgresLibrary, ctx: RequestContext) -> None:
    """Store the text and thumbnails of the seeded PDFs, each read once per test process.

    Otherwise every server starts one child process per PDF for its text and
    one per thumbnail, for the same few fixture files. A PDF that cannot be
    read is left to the server, and so is every PDF where no confined child
    can run (macOS, or none is free).
    """
    from backend.domain.identity.authorization import Capability
    from backend.domain.identity.library_scope import library_command
    from backend.domain.search import text
    from backend.media.derived_cache_publish import publish_derived_cache_bytes
    from backend.media.derived_caches import prks_thumb_cache_stem
    from backend.runtime.restricted_process import ChildBusy, ProcessingUnavailable

    storage = library.storage
    assert storage is not None

    def derive(scope) -> None:
        for asset in scope.execute(_SEEDED_PDFS, {}).fetchall():
            name = asset["storage_locator"]
            with open(os.path.join(storage.pdfs_dir, name), "rb") as stored:
                pdf = stored.read()
            try:
                found, thumbnail = _pdf_text(pdf), _pdf_thumbnail(pdf, asset["page"])
            except (ProcessingUnavailable, ChildBusy):
                continue
            if found is None:
                continue
            body, truncated, pages = found
            if body.strip():
                text.write_text(scope, asset["id"], asset["content_sha256"], "indexed", body, truncated, pages)
            else:
                text.write_text(scope, asset["id"], asset["content_sha256"], "empty", "", truncated, pages)
            if thumbnail.status == "ok" and thumbnail.page_count >= asset["page"]:
                stem = prks_thumb_cache_stem(asset["work_id"], asset["page"], asset["id"], source=name)
                publish_derived_cache_bytes(storage.thumbs_dir, f"{stem}.{thumbnail.subtype}", thumbnail.image)

    library_command(library.database, ctx, Capability.EDIT_LIBRARY, derive)


def require_server() -> None:
    # Imported here: tests.pg.harness needs psycopg, which E2E planning and
    # the unit tests of this harness do not install.
    from tests.pg.harness import ENV_TEST_DATABASE_URL, admin_conninfo_from_env

    if admin_conninfo_from_env() is None:
        raise PostgresUnavailable(
            f"E2E needs a disposable PostgreSQL 18 server: set {ENV_TEST_DATABASE_URL} "
            "to its 'postgres' maintenance database (see scripts/test-postgres)"
        )


def _password_hash() -> str:
    """One Argon2id hash per process; hashing is deliberately slow."""
    global _owner_hash
    with _hash_lock:
        if _owner_hash is None:
            from backend.domain.identity import passwords

            _owner_hash = passwords.hash_password(PASSWORD)
        return _owner_hash


def provision_library(
    storage_root: str, *, auth: str = AUTH_MODE, members: Sequence[str] = ()
) -> E2ELibrary:
    """A new database, bootstrapped with one owner and paired with ``storage_root``.

    ``storage_root`` must be the empty directory the server will use. With
    ``auth="session"`` the server signs accounts in by password
    (:data:`PASSWORD`); ``members`` adds one editor of the Library per login
    name, so a test can sign two accounts into one browser.
    """
    if auth not in (AUTH_MODE, SESSION_MODE):
        raise ValueError(f"unknown E2E auth mode {auth!r}")
    if members and auth != SESSION_MODE:
        raise ValueError("members need auth='session': loopback-owner acts only as the owner")
    require_server()
    from backend.db.config import DatabaseConfig
    from backend.db.database import Database
    from backend.domain.identity import bootstrap_tokens, root_pairing
    from backend.runtime import security_events
    from backend.storage.config import StorageConfig
    from backend.storage.root_binding import acquire_shared_root_lease, open_storage_root
    from tests.pg.harness import get_harness

    root = os.path.realpath(storage_root)
    # Mark the new root the way the first start would, then let go of it.
    open_storage_root(StorageConfig.for_testing(root), register=False).release()
    harness = get_harness()
    name = harness.create_database("e2e")
    try:
        conninfo = harness.conninfo(name)
        db = Database(DatabaseConfig(conninfo=conninfo, role="test", pool_min=0, pool_max=2))
        try:
            owner = root_pairing.OwnerSpec(
                login_name=OWNER_LOGIN,
                display_name=OWNER_DISPLAY_NAME,
                library_name=LIBRARY_NAME,
                password_hash=_password_hash(),
            )
            lease = acquire_shared_root_lease(root)
            try:
                result = root_pairing.bootstrap(
                    db,
                    owner,
                    token=bootstrap_tokens.issue_token(db).token,
                    root=root,
                    lease=lease,
                    testing=True,
                )
            finally:
                lease.release()
            accounts = {OWNER_LOGIN: result.user_id}
            for login in members:
                accounts[login] = _add_member(db, result.library_id, login)
            passkeys = (
                {login: _add_passkey(db, user_id) for login, user_id in accounts.items()}
                if auth == SESSION_MODE else {}
            )
        finally:
            db.close()
            # bootstrap() attached this root's log. Left attached, it takes the next Library's
            # events and can return to a root that is being deleted.
            security_events.detach()
    except BaseException:
        harness.drop_database(name)
        raise
    return E2ELibrary(
        database=name,
        conninfo=conninfo,
        instance_id=result.instance_id,
        user_id=result.user_id,
        library_id=result.library_id,
        auth=auth,
        accounts=accounts,
        passkeys=passkeys,
    )


def provision_unconfigured(storage_root: str) -> E2ELibrary:
    """A new migrated database with no instance, for a server that starts in first-run setup (#612).

    Nothing is bootstrapped and ``storage_root`` is left alone: the server
    binds the empty root itself and serves the setup page until a browser
    finishes setup with a token from :func:`issue_setup_token`. The ids are
    empty until then. The server signs accounts in by password.
    """
    require_server()
    from tests.pg.harness import get_harness

    harness = get_harness()
    name = harness.create_database("e2e")
    return E2ELibrary(
        database=name,
        conninfo=harness.conninfo(name),
        instance_id="",
        user_id="",
        library_id="",
        auth=SESSION_MODE,
    )


def issue_setup_token(library: E2ELibrary) -> str:
    """A setup token for ``library``'s database, as ``prks_app.py admin bootstrap issue-token`` prints it."""
    from backend.db.config import DatabaseConfig
    from backend.db.database import Database
    from backend.domain.identity import bootstrap_tokens

    db = Database(DatabaseConfig(conninfo=library.conninfo, role="test", pool_min=0, pool_max=1))
    try:
        return bootstrap_tokens.issue_token(db).token.reveal()
    finally:
        db.close()


def _add_member(db, library_id: str, login: str) -> str:
    """One more editor of the Library, signing in with :data:`PASSWORD`."""
    from backend.domain import entity_ids
    from tests.pg.harness import instance_scope

    user_id = entity_ids.generate("U")

    def add(tx) -> None:
        instance_scope(tx)
        tx.execute(
            "INSERT INTO prks.users (id, login_name, display_name, password_hash) VALUES (%s, %s, %s, %s)",
            (user_id, login, login, _password_hash()),
        )
        tx.execute(
            "INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, 'editor')",
            (library_id, user_id),
        )

    db.command(add)
    return user_id


def _add_passkey(db, user_id: str) -> SoftwareAuthenticator:
    from tests.pg.harness import instance_scope
    from tests.software_authenticator import SoftwareAuthenticator

    authenticator = SoftwareAuthenticator(f"http://{SESSION_HOST}", user_handle=user_id.encode("ascii"))

    def add(tx) -> None:
        instance_scope(tx)
        tx.execute(
            "INSERT INTO prks.passkeys (user_id, credential_id, public_key, name) VALUES (%s, %s, %s, 'E2E')",
            (user_id, authenticator.credential_id, authenticator.cose_key),
        )

    db.command(add)
    return authenticator


def sign_in(request, origin: str, library: Optional[E2ELibrary], login: str, password: str = PASSWORD):
    """Both sign-in steps through a Playwright ``APIRequestContext``: the password, then the account's passkey.

    Returns the last answer: the password step's when it did not ask for the
    passkey.
    """
    headers = {"Content-Type": "application/json", "Origin": origin}
    first = request.post(origin + "/api/login", data=json.dumps({"login": login, "password": password}),
                         headers=headers)
    if first.status != 200 or first.json().get("signed_in") is not False:
        return first
    assert library is not None, "the server has no provisioned Library"
    credential = library.passkeys[login].get(first.json()["passkey"], origin=origin)
    return request.post(origin + "/api/login/passkey", data=json.dumps({"credential": credential}),
                        headers=headers)


def add_virtual_authenticator(page, *credentials: SoftwareAuthenticator | dict[str, Any]) -> dict[str, Any]:
    """A Chromium virtual platform authenticator for ``page``, holding ``credentials``.

    The authenticator verifies the user and answers without a prompt. A
    credential is a :class:`SoftwareAuthenticator`, or a CDP credential that
    :func:`virtual_credentials` read from another page. A software credential
    gets the next signature counter of its Python copy, so the browser must be
    the only one to use it afterwards. Returns the CDP session and
    authenticator id for :func:`virtual_credentials`.
    """
    from tests.software_authenticator import SoftwareAuthenticator

    cdp = page.context.new_cdp_session(page)
    cdp.send("WebAuthn.enable", {"enableUI": False})
    authenticator_id = cdp.send("WebAuthn.addVirtualAuthenticator", {"options": {
        "protocol": "ctap2", "transport": "internal", "hasResidentKey": True,
        "hasUserVerification": True, "isUserVerified": True, "automaticPresenceSimulation": True,
    }})["authenticatorId"]
    for credential in credentials:
        if isinstance(credential, SoftwareAuthenticator):
            credential = {
                "credentialId": base64.b64encode(credential.credential_id).decode("ascii"),
                "isResidentCredential": False,
                "rpId": SESSION_HOST,
                "privateKey": credential.private_key_pkcs8,
                "signCount": credential.counter + 1,
            }
        cdp.send("WebAuthn.addCredential", {"authenticatorId": authenticator_id, "credential": credential})
    return {"cdp": cdp, "authenticatorId": authenticator_id}


def virtual_credentials(authenticator: dict[str, Any]) -> list[dict[str, Any]]:
    """The credentials a virtual authenticator holds now (CDP ``WebAuthn.getCredentials``)."""
    return authenticator["cdp"].send(
        "WebAuthn.getCredentials", {"authenticatorId": authenticator["authenticatorId"]})["credentials"]
