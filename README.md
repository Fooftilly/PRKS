# PRKS — Personal Research Knowledge System

PRKS is a self-hosted, local-first research library for organizing PDFs, Markdown notes, online video references, bibliographic metadata, people, tags, reading progress, PDF annotations, playlists, and structured research relationships.

**License:** [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). See [Licensing](#licensing) for third-party notices and source-availability details.

It runs as a Python web application with its Library in PostgreSQL 18 and its PDFs and portraits as files in a data directory. Docker Compose runs both for you.

![Folder of public-domain books](docs/screenshots/folders.png)

![Origin of Species open in the PDF reader](docs/screenshots/work.png)

![People in the library](docs/screenshots/people.png)

## Highlights

- Organize research with Works, Folders, Tags, People/Roles, Playlists, progress, and Saved Views.
- Read and annotate managed PDFs inside PRKS.
- Keep file notes alongside source material and connect them to Concepts, Positions, Arguments/Stances, and the Research Graph.
- Work across in-app tabs and split panes without opening a collection of browser tabs.
- Use progressively local-first/offline-capable workflows with durable browser-side operations for supported domains.
- Back up and restore the canonical PRKS library through the application.
- Run with Docker Compose, or from source against your own PostgreSQL 18 server.

## Requirements

- **PostgreSQL 18** holds the Library. Docker Compose (below) runs it for you; to run PRKS from source, use a PostgreSQL 18 server you control.
- **Python 3.14+** and the exact runtime package pins from `requirements.txt`, for a run from source.
- **Node 24** and npm, only to build the frontend of a Git checkout. A release's `prks-<version>.tar.gz` holds the built frontend and needs no Node.

Prefer a project-local virtual environment. On PEP 668 “externally managed” systems, do not use `sudo pip` or `--break-system-packages`.

## Quick start

The quickest way to start is Docker Compose: see [Docker](#docker). It runs the database, the schema step, the web server and the job worker, and needs no Python on the host.

### From source

PostgreSQL is the only Library backend. PRKS uses two roles, neither a superuser nor `BYPASSRLS`: `prks_owner` owns the database and applies the schema, and `prks`, a member of the `NOLOGIN` group `prks_runtime`, is the role the server, the worker and the admin commands connect as. Create them and an empty PostgreSQL 18 database with the builtin locale, as the PostgreSQL superuser (for example `psql -U postgres`):

```sql
CREATE ROLE prks_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '<owner password>';
CREATE ROLE prks_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE prks LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS IN ROLE prks_runtime PASSWORD '<password>';
CREATE DATABASE prks OWNER prks_owner LOCALE_PROVIDER builtin BUILTIN_LOCALE 'PG_UNICODE_FAST' TEMPLATE template0;
REVOKE CONNECT, TEMPORARY ON DATABASE prks FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE prks TO prks;
```

PRKS reports the `VALID UNTIL` time of its role at each start and warns 30 days before it, but does not set one on a database you manage: add `VALID UNTIL '<time>'` to each `CREATE ROLE ... LOGIN` and renew it with each rotation ([Password expiry](docs/wiki/Configuration-and-Operations.md#password-expiry)).

Then unpack the release archive `prks-<version>.tar.gz` ([`docs/releases.md`](docs/releases.md)), install PRKS, apply the schema as `prks_owner`, and start the server as `prks`:

```bash
python3 -m venv .venv
./.venv/bin/python -m pip install -r requirements.txt
PRKS_DATABASE_URL='postgresql://prks_owner:<owner password>@127.0.0.1:5432/prks' \
  ./.venv/bin/python prks_app.py migrate --storage-root data
export PRKS_DATABASE_URL='postgresql://prks:<password>@127.0.0.1:5432/prks'
./.venv/bin/python prks_app.py
```

Run the `migrate` line again after each update that changes the schema: the server refuses to start while a schema file is pending, and it refuses the owner role.

A Git checkout runs only with `--testing`: `serve`, `worker` and `migrate` refuse to start from a directory that holds `.git`, because the PRKS process could read it. The release archive and the Docker image leave out `.git`.

In a Git checkout for development, Git holds the frontend sources, not the built files. `./.venv/bin/python scripts/build_frontend.py` (needs Node 24 and npm) builds them from the lockfiles (about a minute the first time) and checks the result; run it again after a pull. The release archive already holds them.

The venv needs pip for that second command. Some setups have none: `uv venv` and `python -m venv --without-pip` create venvs without it, and Arch Linux does not ship pip for its system Python. With [uv](https://docs.astral.sh/uv/) on `PATH`, use it instead:

```bash
uv venv --python ">=3.14" .venv
uv pip install --python ./.venv/bin/python -r requirements.txt
```

The dependency gate checks which installer the interpreter has (pip, `uv` on `PATH`, or `ensurepip` to bootstrap pip) and prints a command that works.

`prks_app.py` validates the Python environment (minimum version + exact `requirements.txt` pins via `importlib.metadata`) **before** it touches the database, the storage root or the network. A mismatch exits non-zero with platform-aware remediation. It never auto-runs `pip` and never contacts PyPI. It then verifies the database schema, binds the data root (`data/` by default) and, on a first run, **waits for setup**. While it waits it serves only a setup page. In a second terminal, with the same `PRKS_DATABASE_URL`, get a one-time setup token:

```bash
./.venv/bin/python prks_app.py admin bootstrap issue-token --root data
```

Open [http://localhost:8080](http://localhost:8080), enter the token, choose the owner's login and password and the Library's name, and finish. The sign-in page then opens with the owner's one-time code filled in: enter the password again, and the browser creates the owner's passkey. Save the ten recovery codes it shows, then sign in with the password and the passkey. Every account signs in with a passkey, and browsers refuse a passkey on an IP address such as `127.0.0.1`, so open PRKS by a host name ([login security](docs/login-security.md), "Passkeys"). Without a browser, `admin bootstrap complete --root data --login alice` does the setup from the terminal and prints the owner's code ([admin bootstrap](docs/admin-bootstrap.md)).

The process listens on **127.0.0.1:8080** only. Optional port (still loopback):

```bash
python prks_app.py --port 9000
```

To listen on every local interface (LAN or VPN), pass an explicit host and a certificate for the name that browsers use:

```bash
PRKS_TLS_CERT_FILE=/etc/prks/tls/cert.pem \
PRKS_TLS_KEY_FILE=/etc/prks/tls/key.pem \
PRKS_TRUSTED_HOSTS=prks.home.arpa \
python prks_app.py --host 0.0.0.0
```

Plain HTTP works only on a loopback address (`--host 127.0.0.1`, the default, or `--host ::1`). With another host, `localhost` included, PRKS does not start without HTTPS. PRKS can serve HTTPS itself or stand behind a reverse proxy ([HTTPS](docs/https.md)). See [Security and Operations](docs/wiki/Security-and-Operations.md) before changing the bind/publish address.

`PRKS_LIBRARY_BACKEND` is no longer read. A process that finds it set, to any value, refuses to start until you remove it. A data root that still holds a pre-0.8 SQLite Library (`prks_data.db` or `prks_data_testing.db`) is refused too: this version does not read it, so start on a new data root.

### Testing mode

```bash
scripts/dev-postgres            # once: a local PostgreSQL 18 for testing, in Docker
unset PRKS_DATABASE_URL         # if you exported your Library's URL above
python prks_app.py --testing
```

Testing mode is a disposable instance for development and agents. It sets `PRKS_TESTING=1`, uses port **8070** by default (unless you pass `--port`) and, with `PRKS_STORAGE` unset, the `data_testing/` root, so the repository's `data/` is untouched. You may set `PRKS_STORAGE` to an explicit safe testing root. Testing mode refuses `/data` and the repository `data/` directory (and descendants), including via symlinks.

Its database is `PRKS_DATABASE_URL`, or by default the one `scripts/dev-postgres` serves (`postgresql://prks:prks@127.0.0.1:55433/prks_testing`; `scripts/dev-postgres stop` stops it, `reset` deletes it, and after it succeeds delete `data_testing/` too). **Before it writes anything, a testing process proves its database is a testing one**: the database must be marked for testing (`scripts/dev-postgres` and the test harness mark theirs) and hold no non-testing instance, or the process exits with status 2 and leaves it untouched. To use a database you created only for testing, mark it with `COMMENT ON DATABASE <name> IS 'prks-testing'`; never mark one that holds a real Library. It needs the two roles of a deployment (see `docker/postgres/initdb`): an owner of the database, and a runtime role in the `NOLOGIN` group `prks_runtime` that owns nothing. Set `PRKS_DATABASE_URL` to the runtime role and `PRKS_TESTING_OWNER_DATABASE_URL` to the owner, so the first start applies the schema. When `prks_app.py migrate` applied the schema already, the runtime URL alone starts it; `--reset-db` always needs the owner URL. The owner defaults to `prks_owner` of `scripts/dev-postgres` only when `PRKS_DATABASE_URL` is unset or is exactly the URL that script prints. On a fresh testing database the first start creates its owner and Library itself and every request acts as that owner (`PRKS_AUTH=loopback-owner`, loopback only); set `PRKS_AUTH=session` to sign in with a password instead.

**Start over on an empty testing instance** with `python prks_app.py --testing --reset-db`, for example when a schema file changed under the testing database ("Schema file … changed after this database applied it"). It shows the database and data root it would delete, says the deletion cannot be undone, and continues only when you type `RESET` at a terminal (never from a pipe). It then drops every schema in the testing database except `public` (the prompt lists them; the database, its testing mark and its owner stay) and deletes every file in the data root, and the start that follows sets the instance up as on a first start. It refuses, deleting nothing: a database that is not marked for testing; a data root that is not paired with that database (even `data_testing/`: after `scripts/dev-postgres reset` delete that folder yourself); a root holding a pre-0.8 SQLite Library, a link or a mount point; a root a running PRKS process holds; and a database that changed while the prompt was open. There is no way to keep the old testing data across a schema change: a backup restores only into the PRKS version that made it.

## Docker

To run a published release image instead of a local build, follow [`docs/releases.md`](docs/releases.md).

`docker-compose.yml` runs PRKS as the PostgreSQL design lays it out ([`docs/postgresql-architecture.md`](docs/postgresql-architecture.md) §12.3). Four services:

| Service | What it does |
| ------- | ------------ |
| `db` | PostgreSQL 18; named volume `pgdata` at `/var/lib/postgresql` (the PostgreSQL 18 location, never `/var/lib/postgresql/data`); no host port |
| `migrate` | One-shot: applies the schema as `prks_owner`, then, once setup is complete, runs the start check (below) and exits. `web` and `worker` start only after it succeeded |
| `web` | `prks_app.py serve` with password sign-in (`PRKS_AUTH=session`); healthcheck on `/readyz` |
| `worker` | `prks_app.py worker`: background jobs, beside `web` |

`migrate` is the only schema runner. It reads the schema owner's URL from the `prks_owner_database_url` Compose secret; `web` and `worker` read the runtime role's URL from `prks_database_url` (both through `PRKS_DATABASE_URL_FILE`) and only verify the schema. Only the services that list a secret can read it. The data directory (`./data` by default, `PRKS_DATA_DIR`) is mounted at `/data`, and the containers run as **`${UID:-1000}:${GID:-1000}`** so files on the bind mount match your user. Without Compose, the image itself runs as the unprivileged `prks` user (UID/GID 1000), never root: a host directory you mount at `/data` must be writable by that UID, or pass `--user` with your own.

Docker images build the classic frontend into two ordered JavaScript bundles (rather than 84 separate requests); the raw Python source checkout remains unbundled. To rebuild the previous frontend without bundles, use `docker compose build --build-arg PRKS_CLASSIC_BUNDLES=0` followed by `docker compose up -d`. This affects packaged static assets only, not library files or the database. Build details, cache versioning and validation: [Classic-script distribution](docs/classic-script-distribution.md).

The `web` container binds **0.0.0.0:8080** so Docker port forwarding can reach it. Compose then publishes that port on the **host loopback** only (`127.0.0.1:8080`). Inside the container PRKS cannot tell that the host publishes it on loopback only, so **Compose always serves HTTPS**: by default PRKS's own TLS from a certificate in `secrets/tls/`, or an HTTPS reverse proxy you set up instead ([HTTPS](docs/https.md)). Without either, `web` refuses to start and says what to set.

**1. Secrets and data directory.** Create them once, owner-only, outside version control (`secrets/` and `.env` are ignored by Git and by Docker builds):

```bash
install -d -m 700 secrets data
umask 077
# Refuse an existing file: PostgreSQL reads the password only when it creates the database.
( set -C; openssl rand -hex 32 > secrets/db_admin_password ) || exit 1
( set -C; openssl rand -hex 32 > secrets/db_owner_password ) || exit 1
( set -C; openssl rand -hex 32 > secrets/db_password ) || exit 1
printf 'postgresql://prks_owner:%s@db:5432/prks\n' "$(cat secrets/db_owner_password)" > secrets/owner_database_url
printf 'postgresql://prks:%s@db:5432/prks\n' "$(cat secrets/db_password)" > secrets/database_url
cp .env.example .env   # then set UID/GID to `id -u`/`id -g`
```

**TLS certificate.** Put a certificate and its unencrypted key in `secrets/tls/` as `cert.pem` and `key.pem`, readable by `UID`. For use on this computer only, [`mkcert`](https://github.com/FiloSottile/mkcert) makes one your browser trusts:

```bash
install -d -m 700 secrets/tls
mkcert -install
mkcert -ecdsa -cert-file secrets/tls/cert.pem -key-file secrets/tls/key.pem localhost 127.0.0.1
```

For other machines on your network, issue the certificate for the name they use. Behind an HTTPS reverse proxy instead, follow [HTTPS](docs/https.md) "Behind Caddy" and leave `secrets/tls/` empty.

**Do not regenerate `secrets/db_password` or `secrets/db_owner_password` on an initialized volume:** changing a file does not change the role's password. Rotate a password with `scripts/rotate-db-password` ([Configuration and Operations](docs/wiki/Configuration-and-Operations.md#rotating-secrets)): it changes the role and both files together.

`secrets/db_admin_password` belongs to `postgres`, the database superuser, for your own maintenance only. On a new volume the `db` service creates two login roles without `SUPERUSER` or `BYPASSRLS`. `prks_owner` owns the `prks` database and its schema; only `migrate` connects as it. `prks` is a member of the `prks_runtime` group: it can read and write Library rows but owns nothing, so it cannot turn off row-level security, change policies or create objects outside the temporary schema of a restore run. `web` and `worker` connect as `prks` and refuse to start as a role that owns the database or the schema. The passwords of `prks` and `prks_owner` expire `PRKS_DB_ROLE_VALID_DAYS` days (default 365) after the volume is created, and each rotation renews them; `postgres` never expires. The services warn 30 days before ([Password expiry](docs/wiki/Configuration-and-Operations.md#password-expiry)). The role split below gives both passwords the same lifetime. A volume split before expiry existed has roles without one, and the services report it: the next rotation of each role sets one. Row-level security keeps each Library's rows apart only for such roles, so every service refuses a superuser. A volume created by a Compose file without `secrets/db_admin_password` has `prks` as its superuser, which PostgreSQL cannot demote: make a Library backup, then start on a new volume and a new data directory, set up, and restore the backup there ([Storage, Backup, and Restore](docs/wiki/Storage-Backup-and-Restore.md)).

**Volumes created before the role split** have `prks` as the owner of the database and the schema. The new `migrate` refuses such a database, and the new `web` and `worker` refuse to connect as an owner. Split the roles once, as the superuser, before you start the new image. Create `secrets/db_owner_password` and `secrets/owner_database_url` as in step 1 first. The split runs in one transaction: if it stops, nothing changed, and you can run it again after you fix the cause.

```bash
docker compose stop web worker migrate
docker compose up --detach --wait db
docker compose exec -T db psql --no-psqlrc -v ON_ERROR_STOP=1 -U postgres -d prks \
  --set=owner_password="$(cat secrets/db_owner_password)" \
  --set=days="$(docker compose exec -T db printenv PRKS_DB_ROLE_VALID_DAYS)" <<'SQL'
BEGIN;
SELECT (pg_catalog.now() + pg_catalog.make_interval(days => :days))::text AS valid_until \gset
CREATE ROLE prks_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'owner_password' VALID UNTIL :'valid_until';
CREATE ROLE prks_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
ALTER ROLE prks VALID UNTIL :'valid_until';
REASSIGN OWNED BY prks TO prks_owner;
GRANT prks_runtime TO prks;
REVOKE CONNECT, TEMPORARY ON DATABASE prks FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE prks TO prks;
COMMIT;
SQL
```

Then start the new image as usual: step 2 below, or step 4 of a release upgrade (`docs/releases.md`), which keeps `compose.release.yml` and its pinned digest. `migrate` then applies the schema file that grants `prks_runtime` its data access.

**2. Start and set up.**

```bash
./docker-build.sh
docker compose up -d
```

On a new, empty data directory `web` binds it as a PRKS data root (`prks-root.json`) and then **waits for setup**: it serves only the setup page, and `/readyz` answers 503 (the container is unhealthy) until you create the owner and the Library. `worker` waits too. Get a setup token in the waiting `web` container, then open [https://localhost:8080](https://localhost:8080) and finish setup in the browser ([admin bootstrap](docs/admin-bootstrap.md) has the terminal-only and unattended ways):

```bash
docker compose exec web python /app/prks_app.py admin bootstrap issue-token --root /data
```

`web` then starts serving at [https://localhost:8080](https://localhost:8080) and turns healthy. Loopback is the default publish address. To reach PRKS from other machines, either publish the port (`PRKS_PUBLISH_HOST`) with a certificate for the name they use, or put an HTTPS reverse proxy such as Caddy in front, with `PRKS_PUBLIC_ORIGIN` and `PRKS_TRUSTED_PROXIES` set and the two TLS variables set to empty in `.env` (recommended for the internet). Behind a proxy, `web` answers plain HTTP only from the trusted proxy address. [HTTPS](docs/https.md) has a Compose example of each. `PRKS_TRUSTED_PROXIES` must name only the proxy, as `web` sees it, and the web port must then be reachable only by that proxy: drop the published port and put the proxy on the Compose network with an address of its own. A proxy on the host reaches `web` through Docker's bridge gateway, not from `127.0.0.1`, so `PRKS_TRUSTED_PROXIES=127.0.0.1` does not match it ([HTTPS](docs/https.md) has the Compose example). Anyone who reaches the port from a trusted address can set `X-Forwarded-For` and spread their sign-in attempts over invented addresses.

**Health and stopping.** `GET /healthz` answers 200 while the process runs. `GET /readyz` answers 200 only when the database is reachable, its schema is exactly this image's, setup is complete and the data root is still paired with this database; otherwise 503. Neither shows any detail. On `docker compose stop` (SIGTERM) `web` stops accepting connections and exits, and `worker` claims nothing more and finishes its running job or hands it back, within `stop_grace_period` (30 s).

**Start generation.** The database and the data root's `prks-root.json` both record a *start generation*. Every start of `migrate`, `web` or `worker` checks that the two match and moves both forward by one, database first. A database behind its data root, or one that ran elsewhere, is refused. If a start stops between its two writes, `web` stays not ready until the next start of any service finishes it (`docker compose run --rm migrate` does). **The start generation counts starts, not writes**, so it cannot catch every stale copy of the database (below).

**Upgrades.** Build the new image, then `docker compose up -d`: `migrate` runs first, while the previous `web` and `worker` may still hold the data root, and the new `web` and `worker` refuse a schema other than their own. Before upgrading PostgreSQL itself or moving its volume, read the next two paragraphs.

**One database per data root.** At most one database ever runs against a data root. **Two databases running against one data root at the same time can permanently delete files, and PRKS cannot detect it**: each database's cleanup removes files that only the other one still references. A copy of the database (a volume snapshot, `pg_dump`, an upgraded or moved cluster) looks like the original to PRKS:

- A database copy taken while PRKS is serving is never started against this data root. Start it only against its own copy of the data root, taken at the same moment (whole-instance disaster recovery).
- Once a copy (for example an upgraded cluster) has started against the data root, retire the database it came from: move the old cluster's data directory out of the volume, or delete it. It must never start here again.
- **Reverting the image tag is not a rollback.** Prepare a rollback before upgrading. Either keep the old database's data directory together with a copy of the data root, both taken offline at the same moment, and restore them together. Or restore a format-2 Library backup into a fresh instance with its own new data root, never into the old database on this root.

**Database volume capacity.** PRKS cannot see the free space on the PostgreSQL volume. Monitor it, and keep free at least twice the database's size plus `max_wal_size` (1 GB by default): a Library restore stages a copy of the Library's rows before the old ones are vacuumed. If the volume fills up, free space, restart `db` if it stopped, and let PRKS clean up the failed restore on its next start. A recreated (empty) database volume does not take over a used data root: setup refuses it, and its files stay untouched.

**Lifecycle.** `docker compose down` stops every service and keeps the database volume. **`down -v` deletes the database volume.** The CI acceptance run of this file is `scripts/ci/test_postgres_compose.sh`.

## Configuration and data layout

Every setting, its scope and default is in the [configuration reference](docs/configuration-reference.md). `python prks_app.py config check` validates the configuration as a start would (the data root's path and placement, read-only; not its filesystem or contents) and shows the effective values, secrets hidden; an invalid or retired setting stops every role with exit status 2.

| Variable | Purpose |
| -------- | ------- |
| `PRKS_DATABASE_URL` | The PostgreSQL 18 database of the Library (`PRKS_DATABASE_URL_FILE`: a file holding it). Required by every role, except that `--testing` defaults to the `scripts/dev-postgres` database. |
| `PRKS_AUTH` | `session` (the default): password sign-in. `loopback-owner` (the default of `--testing`): every request acts as the owner; testing mode on a loopback address only. |
| `PRKS_STORAGE` | If set, the data root: the root marker, managed PDFs and portraits, thumbnails and logs. |
| `PRKS_TESTING` | When on (`1`, `true`, `yes` or `on`), uses testing paths and stricter checks (see [Testing mode](#testing-mode) above). `0`, `false`, `no`, `off`, empty and unset select production. Any other value stops the start. |
| `PRKS_THUMB_LOSSLESS` | When on (`1`, `true`, `yes` or `on`), PDF card thumbnails use lossless WebP/PNG cache encoding (debugging). Default is card-optimized lossy WebP; cache filenames use rev `_v2`. |
| `PRKS_HTTP_THREADS` | Requests that run PRKS work at the same time under Uvicorn, from 1 to 256. Default `16`. Each keyed write that runs also holds one PostgreSQL connection outside the pool, so PostgreSQL `max_connections` MUST cover `PRKS_DB_POOL_MAX` plus this value. Up to 8 more requests per thread wait for a free one; past that the server answers 503 with `Retry-After`. A search, PDF read (a thumbnail, page labels, a PDF write), image fetch or metadata lookup is also bounded per session and per web process: one session runs at most half the threads (two to six) of image fetches and of PDF reads, and two searches and two lookups at a time; the others wait without a thread. With 4 or more threads, one session's image fetches leave a place in the outbound share for its lookup; other sessions' fetches can still fill it. When one session holds every place of the server (threads plus waiting requests) but a reserve for other sessions (a quarter, at least two) with these requests, the next one gets 429 `too_many_requests` with `Retry-After`. Idle keep-alive connections and clients still sending their headers hold no thread; a request whose body is being read (an upload) holds its thread until the body has arrived or the route's idle timeout ends it. The request head (request line and headers) may be up to 64 KiB, however it arrives. A larger one is refused: with 431 from PRKS, or with 400 when a head well past the limit (over 128 KiB) is still arriving and the HTTP parser stops it first. |
| `PRKS_TLS_CERT_FILE`, `PRKS_TLS_KEY_FILE` | PEM certificate chain and unencrypted private key; set both to serve HTTPS directly. A missing, unreadable or mismatched pair, or only one of the two, refuses to start. With TLS on, cookies are `Secure`, every response sends HSTS with `includeSubDomains`, so browsers refuse plain HTTP to the PRKS host and every name below it for a year: give PRKS a host name of its own ([Host name and HSTS](docs/https.md#host-name-and-hsts)) and the cross-site check expects `https`. The certificate is read at start only: restart after renewing it. For internet exposure prefer a reverse proxy such as Caddy ([HTTPS](docs/https.md)). |
| `PRKS_LOG_LEVEL` | Process log (stderr) level of every command. Default `INFO`. Changes volume, not what kinds of data may be logged. |
| `PRKS_LOG_FILE_LEVEL` | Persistent file log level. Default `ERROR`. |
| `PRKS_LOG_RETENTION_DAYS` | Rotated persistent log copies to keep. Default `7`. |
| `PRKS_LOG_FILE` | Override path for the rotating error log. Default `$PRKS_STORAGE/prks-errors.log`. |
| `PRKS_PERF_SLOW_MS` | API request duration in milliseconds counted as slow. Default `250`. A value outside 10–60000 stops PRKS at start. Does not timeout requests. |
| `PRKS_PERF_LOG_SLOW` | When on (`1`, `true`, `yes` or `on`), emit a privacy-safe `slow_request` INFO log for slow API requests. Default off. |
| `PRKS_MAX_PDF_BYTES`, `PRKS_MAX_SOUND_BYTES`, `PRKS_MAX_VIDEO_BYTES`, `PRKS_MAX_PICTURE_BYTES`, `PRKS_MAX_EBOOK_BYTES`, `PRKS_MAX_TEXT_BYTES`, `PRKS_MAX_OTHER_FILE_BYTES` | Largest PDF, sound file, video, picture, e-book, Markdown or text file, and other file of a source that one upload may bring, in bytes. Default 2 GiB each, and 50 MiB for a text. |
| `PRKS_BACKUP_MAX_UPLOAD_BYTES` | Maximum size of an uploaded `.prks-backup` restore archive. Default 64 GiB. A valid `Content-Length` is required. |
| `PRKS_CONFIG_FILE` | Override path of the bootstrap configuration file (default: `~/.config/prks/config.json` on Linux, `~/Library/Application Support/PRKS/config.json` on macOS, `%LOCALAPPDATA%\PRKS\config.json` on Windows). Ignored in testing mode. |

If `PRKS_STORAGE` is **unset**, non-testing runs use the folder recorded in the bootstrap configuration (see below) when one is recorded, and otherwise the project’s **`data/`** directory: managed PDFs and portraits (portraits are lossy WebP, max 512px edge), and `data/thumbs/`.

The storage root is chosen by the first of these that is set, and a set but invalid choice is a startup error rather than a fall-through: `python prks_app.py --storage-root PATH` (this run only), `PRKS_STORAGE`, `storage.local_root` in the bootstrap configuration file (written only before setup claims a root, by `python prks_app.py storage choose PATH` with PRKS stopped or by the setup page's folder choice; it applies at the next start), then the default above. Testing mode never reads the bootstrap file. A relative or `~` path is made absolute once at startup.

Every storage root carries a small `prks-root.json` marker with a stable `storage_root_id`. PRKS writes it the first time it opens a root: a new empty directory, or an existing library (one that has `prks_data.db` or `pdfs/`). PRKS refuses to open a non-empty directory that does not look like a PRKS library, a root whose marker is unreadable or from a newer PRKS, a root a storage move left retired or unfinished, and a root selected by the bootstrap file that is missing or empty (for example an unmounted disk). It also refuses links inside the root (the root itself may be a link), components on another filesystem, and roots on NFS/SMB and other network filesystems. The marker is not part of backups; a restore keeps the target root's marker.

PRKS web processes and the `migrate` and `worker` roles share a storage root: each holds `.prks-maintenance/root.lock` shared. One web process is the default. The first web process to open a brand-new root binds it, and a second one started at that same moment is refused, so start more once the first is ready. One database runs against one data root (see [Docker](#docker), "One database per data root").

Person profile images (`GET /api/persons/{id}/profile-image`) are optional. `image_url` must be a direct public HTTPS URL on port 443, at most 2048 bytes, with no credentials or fragment, that itself returns HTTP 200. PRKS refuses `http://`. PRKS does not follow redirects, and private/local/link-local targets are refused. Only static JPEG/PNG/WebP/GIF rasters are accepted. The download is size- and time-bounded; the image is decoded and transcoded (max 512px edge, usually WebP) before anything is cached. Original remote bytes are not kept. Local portrait upload is not part of this feature. Updating a valid `image_url` clears that person’s cached portraits.

## Database migrations

Only `python prks_app.py migrate` applies the PostgreSQL schema (`backend/db/schema/`). It MUST connect as the schema owner, the role that owns the database. `serve` and `worker` connect as a runtime role (a member of `prks_runtime` that owns nothing) and only verify the schema: they refuse to start while a file is pending. `--testing` applies the schema itself with the fixed local owner account `prks_owner` of the `scripts/dev-postgres` database (`PRKS_TESTING_OWNER_DATABASE_URL` names another). Each schema file is applied once, in order, inside a transaction, and its checksum is recorded. A process refuses a database whose applied files differ from its own or that a newer PRKS migrated, rather than downgrading it. Download a verified backup before installing a PRKS revision that announces a schema change.

Before 1.0 there is no migration from a pre-0.8 SQLite Library: start PostgreSQL PRKS on a new data root.

## Documentation

Exact startup, configuration, and safety contracts stay in this README (host/port, Docker publish, env vars, schema version, auth warning). Detailed current feature and user behavior lives in the version-controlled [Wiki source](docs/wiki/Home.md), which is published to the [GitHub Wiki](https://github.com/Fooftilly/PRKS/wiki).

| Topic | Documentation |
| --- | --- |
| Install and run | [Getting Started](docs/wiki/Getting-Started.md) |
| Everyday workflows | [User Guide](docs/wiki/User-Guide.md) |
| Tabs and split view | [Workspace Tabs and Split View](docs/wiki/Workspace-Tabs-and-Split-View.md) |
| PDFs and annotations | [PDFs and Annotations](docs/wiki/PDFs-and-Annotations.md) |
| Research graph/model | [Research Network](docs/wiki/Research-Network.md) |
| Offline/local-first | [Offline and Sync](docs/wiki/Offline-and-Sync.md) |
| Storage and backups | [Storage, Backup, and Restore](docs/wiki/Storage-Backup-and-Restore.md) |
| Configuration/logging/performance | [Configuration and Operations](docs/wiki/Configuration-and-Operations.md) |
| Troubleshooting | [Troubleshooting](docs/wiki/Troubleshooting.md) |
| Architecture | [Architecture](docs/wiki/Architecture.md) |
| Contributor commands | [Developer Reference](docs/wiki/Developer-Reference.md) |
| Dependencies/vendoring | [Dependencies and Vendoring](docs/wiki/Dependencies-and-Vendoring.md) |
| Security | [Security and Operations](docs/wiki/Security-and-Operations.md) |
| Accessibility goals, tested areas, known barriers and reporting | [ACCESSIBILITY.md](ACCESSIBILITY.md) |

Implementation/design authorities that intentionally remain outside the Wiki:

- [AGENTS.md](AGENTS.md) — contributor/agent architecture and testing rules.
- [DESIGN.md](DESIGN.md) and `docs/ui/` — authoritative visual/interaction contract.
- [SECURITY.md](SECURITY.md) — vulnerability reporting.
- [docs/local-first-sync.md](docs/local-first-sync.md) — detailed sync design.
- [docs/local-first-rollout-status.md](docs/local-first-rollout-status.md) — current local-first coverage.

## Data and backups

Normal runs use `data/` unless `PRKS_STORAGE` selects another storage root. The canonical library is the PostgreSQL database together with the managed files under the data root; several indexes and caches are derived and rebuildable.

Use **Settings → Backup → Download backup** for supported backups. A `.prks-backup` contains private research data and should be protected like the live library.

See [Storage, Backup, and Restore](docs/wiki/Storage-Backup-and-Restore.md) before manual recovery, moving storage, or restoring a library.

## Features (summary)

- **Command palette** — Ctrl/Cmd+K for navigation, search, and common creates. Details: [User Guide](docs/wiki/User-Guide.md#command-palette).
- **Workspace tabs / split view** — in-app tabs, Main + Secondary panes, resize, and local layout memory. Details: [Workspace Tabs and Split View](docs/wiki/Workspace-Tabs-and-Split-View.md).
- **Research Graph** — read-only map of Concepts, Positions, Arguments/Stances, and note references. Details: [Research Network](docs/wiki/Research-Network.md#research-graph).
- **Saved Views** — store search definitions, not result snapshots. Details: [User Guide](docs/wiki/User-Guide.md#saved-views).

## Development

Install runtime pins plus development/test tooling (includes `openapi-core` for the unit-contract preflight that `python run_tests.py` always runs):

```bash
python3 -m venv .venv
./.venv/bin/python -m pip install -r requirements.txt -r requirements-dev.txt
# without pip in the venv: uv pip install --python ./.venv/bin/python -r requirements.txt -r requirements-dev.txt
```

Build the frontend once, and again after a pull or a frontend change (Node 24 and npm):

```bash
./.venv/bin/python scripts/build_frontend.py
```

Fast test suite (no Chromium):

```bash
./.venv/bin/python run_tests.py
```

Full browser E2E gate (Playwright; Chromium installs into `.playwright-browsers/` if missing):

Every E2E server runs the PostgreSQL-backed sign-in on its own disposable database, so E2E needs `PRKS_TEST_DATABASE_URL` set to the `postgres` maintenance database of a disposable PostgreSQL 18 server (the same variable `scripts/test-postgres` uses). Without it, each E2E server refuses to start.

```bash
./.venv/bin/python run_tests.py --e2e
```

A runtime-only install (`requirements.txt` alone) is enough to run `prks_app.py`, but not enough for `run_tests.py`: the unit suite preflights `openapi-core` from `requirements-dev.txt`.

Use [Developer Reference](docs/wiki/Developer-Reference.md) for targeted E2E modes, UX tours, browser fixtures, Sonar tooling, project layout, and the local post-commit archive. Contributor/agent rules are authoritative in [AGENTS.md](AGENTS.md).

## Licensing

Copyright © 2026 Nikola Perović and other PRKS contributors. Each contributor retains
copyright in their own contributions. This notice does not claim ownership of
vendored, third-party or user-supplied material.

PRKS's original application code and documentation are made available under the
[GNU Affero General Public License version 3 only](LICENSE)
(`SPDX-License-Identifier: AGPL-3.0-only`), subject to the rights of
individual authors and separately licensed materials. You may use, modify, and
redistribute covered code under that license; **no warranty** is provided.

This license does **not** relicense third-party dependencies, vendored scripts,
fonts, PDF viewer components, or user-supplied research files. The
[third-party notices](THIRD_PARTY_NOTICES.md) list bundled components and their
original license files. Contributors should read [CONTRIBUTING.md](CONTRIBUTING.md).

**Source for network users:** The unmodified upstream source is at
[Fooftilly/PRKS](https://github.com/Fooftilly/PRKS). The application also exposes
a source and license link under **Settings → Diagnostics → About PRKS**.
If you distribute or operate a *modified* PRKS, you are responsible for making
the Corresponding Source for **your actual deployed version** available under
the applicable AGPL terms. An upstream link alone is not sufficient for
your own modifications; update the in-app source link or supply an equally
prominent link to the exact matching source, including build instructions and
required corresponding material. The application's original data (PDFs, notes,
research libraries, and backups) is not licensed by this project.

## Security

Every PRKS account signs in with a password (`PRKS_AUTH=session`); testing mode alone may act as its owner without one, on loopback. Loopback is still the safe default. Network exposure, trusted host behavior, browser-origin protections, Markdown sanitization, privacy-safe logging, and remote portrait constraints are documented in [Security and Operations](docs/wiki/Security-and-Operations.md).

For vulnerability reporting, see [SECURITY.md](SECURITY.md).
