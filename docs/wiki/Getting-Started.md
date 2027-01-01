# Getting Started

PRKS is designed to run locally. It needs Python and a PostgreSQL 18 server; Docker Compose can run both for you.

![PRKS public-domain demo library](https://raw.githubusercontent.com/Fooftilly/PRKS/master/docs/screenshots/folders.png)


## Requirements

PRKS currently requires Python 3.14 or newer, the exact Python package versions pinned in `requirements.txt`, and a PostgreSQL 18 database (`PRKS_DATABASE_URL`). The application validates the Python environment before it touches the database, the storage root, or the network.

Use a project-local virtual environment. On distributions that enforce PEP 668, do not bypass the package manager with `sudo pip` or `--break-system-packages`.

The database needs two roles: `prks_owner` owns it and applies the schema, and `prks`, a member of `prks_runtime`, runs the server. The README's [From source](https://github.com/Fooftilly/PRKS/blob/master/README.md#from-source) section has the SQL that creates them and the database. Then, in the unpacked release archive (a Git checkout runs only with `--testing`):

```bash
python3 -m venv .venv
./.venv/bin/python -m pip install -r requirements.txt
PRKS_DATABASE_URL='postgresql://prks_owner:<owner password>@127.0.0.1:5432/prks' \
  ./.venv/bin/python prks_app.py migrate --storage-root data
export PRKS_DATABASE_URL='postgresql://prks:<password>@127.0.0.1:5432/prks'
./.venv/bin/python prks_app.py
```

If the venv has no pip (for example one made by `uv venv`, or on Arch Linux), install with [uv](https://docs.astral.sh/uv/) instead: `uv pip install --python ./.venv/bin/python -r requirements.txt`. The dependency gate prints the right command for your interpreter.

On a first run the server verifies the schema and waits for setup, serving only a setup page. Get a one-time setup token with `./.venv/bin/python prks_app.py admin bootstrap issue-token --root data` (the server prints the exact command), open `http://localhost:8080`, enter the token and create the owner account and the Library. Then let the browser create a passkey, save the recovery codes, and sign in with the password and the passkey. Use a host name such as `localhost`: browsers refuse a passkey on an IP address. To keep the Library's files somewhere other than `data/`, choose the folder before setup: on the setup page (*Use a different folder for the Library's files*) while PRKS runs, or with `prks_app.py storage choose PATH` while PRKS is stopped (the command refuses while the server holds the current folder). Then start PRKS again. [admin bootstrap](https://github.com/Fooftilly/PRKS/blob/master/docs/admin-bootstrap.md) also covers terminal-only and unattended setup.

A different loopback port can be selected with `--port`. To make PRKS reachable on another interface, pass an explicit host such as `--host 0.0.0.0` and set up HTTPS: `PRKS_TLS_CERT_FILE` and `PRKS_TLS_KEY_FILE`, or an HTTPS reverse proxy with `PRKS_PUBLIC_ORIGIN` and `PRKS_TRUSTED_PROXIES`. Without HTTPS PRKS does not start on such a host. See [HTTPS](https://github.com/Fooftilly/PRKS/blob/master/docs/https.md) and [Security and Operations](Security-and-Operations.md).

## Testing mode

```bash
scripts/dev-postgres            # once: a local PostgreSQL 18 for testing, in Docker
unset PRKS_DATABASE_URL         # if you exported your Library's URL above
./.venv/bin/python prks_app.py --testing
```

Testing mode listens on `127.0.0.1:8070` by default and uses the `scripts/dev-postgres` database unless `PRKS_DATABASE_URL` (or `PRKS_DATABASE_URL_FILE`) is set; it refuses a database that is not marked for testing, so a shell that still exports your regular Library's URL will not start it. Unset that variable first, or export the testing URL that `scripts/dev-postgres` prints: with that exact URL, testing mode also uses the server's local owner account `prks_owner` to apply the schema and for `--reset-db`. Another testing database needs its owner too: set `PRKS_TESTING_OWNER_DATABASE_URL` to the URL of the role that owns the database, and give `PRKS_DATABASE_URL` a runtime role in `prks_runtime` that owns nothing. A database whose schema `prks_app.py migrate` already applied starts with the runtime URL alone, but `--reset-db` still needs the owner URL. On a fresh testing database every request acts as the owner (loopback only). Open `http://127.0.0.1:8070` in a browser. When `PRKS_STORAGE` is not set, it isolates data under `data_testing/`. It contains safety checks intended to prevent tests from binding to the normal repository `data/` tree.

Use testing mode for browser automation, demo data, screenshots, and destructive experiments.

To start over on an empty testing instance, for example after a schema change makes testing mode refuse to start, run `./.venv/bin/python prks_app.py --testing --reset-db`. It lists the testing database and data root it would delete and asks you to type `RESET` to confirm. The deletion cannot be undone. PRKS then starts on a new, empty testing database and data root. It only ever deletes a database marked for testing and the data root paired with it, and refuses while another PRKS process uses the root. After `scripts/dev-postgres reset` succeeds, `data_testing/` belongs to a database that no longer exists: delete that folder yourself. If the reset fails, it names the step that failed and exits with status 1. Keep `data_testing/`, fix the cause and run the reset again.

## Docker

Build with the repository helper:

```bash
./docker-build.sh
```

Then start the Compose deployment:

```bash
docker compose up -d
```

Compose publishes PRKS on host loopback by default and mounts `./data` into the container as `/data`. The container binds internally to `0.0.0.0:8080`; that does not by itself expose the host on every network interface.

For the exact current Docker, UID/GID, storage, and publish-host behavior, use the [README](https://github.com/Fooftilly/PRKS/blob/master/README.md).

## Storage location

Set `PRKS_STORAGE` to choose the persistent-data root. When it is unset in a normal run, PRKS uses the folder recorded in the bootstrap configuration (written by `prks_app.py storage choose` or the setup page's folder choice), and the repository's `data/` directory when none is recorded.

Canonical data is the PostgreSQL Library database plus the managed files in the data root. Thumbnail/search/research indexes are derived and may be rebuilt. See [Storage, Backup, and Restore](Storage-Backup-and-Restore.md).

## Next steps

After the server is running:

1. Create or import Works and organize them into Folders.
2. Add People, Roles, Tags, and Playlists as needed.
3. Use the Work view for PDFs, notes, metadata, annotations, and related research.
4. Use the command palette (Ctrl+K, or Cmd+K on macOS) for fast navigation and creation.
5. Read [Workspace Tabs and Split View](Workspace-Tabs-and-Split-View.md) if you want several research surfaces open together.
6. Read [Offline and Sync](Offline-and-Sync.md) before relying on offline editing; coverage evolves and the rollout-status document is the definitive current score.
