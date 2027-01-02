# Configuration and Operations

This page is the detailed operational reference for PRKS runtime configuration, storage-path selection, schema migration behavior, logging, and performance diagnostics.

For a first run, start with [Getting Started](Getting-Started.md). For backup/recovery semantics, see [Storage, Backup, and Restore](Storage-Backup-and-Restore.md).

Every setting, with its scope (deployment, Compose, Library), default and whether it is a secret, is listed in the [configuration reference](https://github.com/Fooftilly/PRKS/blob/master/docs/configuration-reference.md), generated from `backend/runtime/config_reference.py`. Deployment settings are read once at start and only the operator changes them; Library settings are edited in Settings.

**Check before you start.** `python prks_app.py config check` validates every setting exactly as a start would, without connecting to the database or opening the data root (it checks the root's path and placement; a start can still refuse a root for its filesystem or contents), and prints the effective values and where each comes from (environment or default). Secrets show only that they are set. It exits 0 when a start would accept the configuration, 2 otherwise; add `--testing`, `--host` or `--storage-root` to check as that run would. Every role refuses an invalid or retired setting the same way at start, with exit status 2: no value falls back to a default.

## Where settings live

Each setting has one home, and Settings labels it:

| Scope | Where it is stored | Who changes it | In a Library backup |
| ----- | ------------------ | -------------- | ------------------- |
| Whole installation (deployment) | The host's environment, Compose `.env` or a secret file | Whoever runs PRKS, then a restart. **Settings → Deployment** shows the effective values read-only to the Library owner; secrets and host paths show only that they are set. | No |
| Library-wide | PostgreSQL, with the Library | The Library owner, in Settings; applies at once | Yes |
| Account | PostgreSQL (login, password hash, sessions) | Created at setup; signing in and out changes sessions only | Display names only, never logins, passwords or sessions |
| This device | The browser's local storage | Anyone using that browser | No |

[configuration-reference.md](https://github.com/Fooftilly/PRKS/blob/master/docs/configuration-reference.md) lists every key with its scope, default and roles.

## Configuration and data layout

On/off settings take `1`, `true`, `yes` or `on` for true and `0`, `false`, `no` or `off` for false; anything else stops the start. `PRKS_EMBEDDED_WORKER` takes only `0` or `1`.

| Variable | Purpose |
| -------- | ------- |
| `PRKS_STORAGE` | If set, the data root: managed PDFs in `$PRKS_STORAGE/pdfs/`, portraits in `people/`, thumbnails in `thumbs/`, plus the `prks-root.json` marker and `.prks-maintenance/`. The Library database is PostgreSQL (`PRKS_DATABASE_URL`), never a file in the root. |
| `PRKS_TESTING` | When on (`1`, `true`, `yes` or `on`), uses testing paths and stricter checks. Empty and unset select production, and any other value than the on/off words stops the start. Port **8070**, `data_testing/` when `PRKS_STORAGE` is unset, and refusal of `/data` and the repository `data/` tree are described in [Testing mode](Getting-Started.md#testing-mode). |
| `PRKS_THUMB_LOSSLESS` | When true, PDF card thumbnails use lossless WebP/PNG cache encoding (debugging). Default is card-optimized lossy WebP; cache filenames use rev `_v2`. |
| `PRKS_HTTP_THREADS` | Requests that run PRKS work at the same time under Uvicorn, from 1 to 256. Default `16`. Up to 8 more requests per thread wait for a free one; past that the server answers 503 with `Retry-After`. A search, PDF read (a thumbnail, page labels, a PDF write), image fetch, metadata lookup or pasted picture is also bounded per session and per web process: one session runs at most half the threads (two to six) of image fetches and of PDF reads, and two searches, two lookups and two pasted pictures at a time; the others wait without a thread. With 4 or more threads, one session's image fetches leave a place in the outbound share for its lookup; other sessions' fetches can still fill it. When one session holds every place of the server (threads plus waiting requests) but a reserve for other sessions (a quarter, at least two) with these requests, the next one gets 429 `too_many_requests` with `Retry-After`. Idle keep-alive connections and clients still sending their headers hold no thread; a request whose body is being read (an upload) holds its thread until the body has arrived or the route's idle timeout ends it. The request head (request line and headers) may be up to 64 KiB, however it arrives. A larger one is refused: with 431 from PRKS, or with 400 when a head well past the limit (over 128 KiB) is still arriving and the HTTP parser stops it first. |
| `PRKS_TLS_CERT_FILE`, `PRKS_TLS_KEY_FILE` | PEM certificate chain and unencrypted private key; set both to serve HTTPS directly. A missing, unreadable or mismatched pair, or only one of the two, refuses to start. With TLS on, cookies are `Secure`, every response sends HSTS with `includeSubDomains`, so browsers refuse plain HTTP to the PRKS host and every name below it for a year: give PRKS a host name of its own ([Host name and HSTS](https://github.com/Fooftilly/PRKS/blob/master/docs/https.md#host-name-and-hsts)) and the cross-site check expects `https`. The certificate is read at start only: restart after renewing it. For internet exposure prefer a reverse proxy such as Caddy ([HTTPS](https://github.com/Fooftilly/PRKS/blob/master/docs/https.md)). |
| `PRKS_LOG_LEVEL` | Process log (stderr) level of every command: `DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL` or `NOTSET` (`WARN` and `FATAL` are accepted aliases). Default `INFO`. Changes volume, not what kinds of data may be logged. |
| `PRKS_LOG_FILE_LEVEL` | Persistent file log level, same values. Default `ERROR`. |
| `PRKS_LOG_RETENTION_DAYS` | Rotated persistent log copies to keep, 1 to 3650. Default `7`. |
| `PRKS_LOG_FILE` | Override path for the rotating error log. Default `$PRKS_STORAGE/prks-errors.log`. |
| `PRKS_PERF_SLOW_MS` | API request duration in milliseconds counted as slow. Default `250`. From 10 to 60000. Does not timeout requests. |
| `PRKS_PERF_LOG_SLOW` | When true, emit a privacy-safe `slow_request` INFO log for slow API requests. Default off. |
| `PRKS_MAX_PDF_BYTES`, `PRKS_MAX_SOUND_BYTES`, `PRKS_MAX_VIDEO_BYTES`, `PRKS_MAX_PICTURE_BYTES`, `PRKS_MAX_EBOOK_BYTES`, `PRKS_MAX_TEXT_BYTES`, `PRKS_MAX_OTHER_FILE_BYTES` | Largest PDF, sound file, video, picture, e-book, Markdown or text file, and other file of a source that one upload may bring, in bytes. Default 2 GiB each, and 50 MiB for a text. |
| `PRKS_BACKUP_MAX_UPLOAD_BYTES` | Maximum size of an uploaded `.prks-backup` restore archive. A whole number of bytes, at least 1. Default 64 GiB. A valid `Content-Length` is required. |
| `PRKS_CONFIG_FILE` | Override path of the bootstrap configuration file (default: `~/.config/prks/config.json` on Linux, `~/Library/Application Support/PRKS/config.json` on macOS, `%LOCALAPPDATA%\PRKS\config.json` on Windows). Ignored in testing mode. |
| `PRKS_TRUSTED_HOSTS` | Extra `Host` header names the server accepts, comma-separated, beyond `localhost`, IP literals and the bind host. Hostnames only: no port, scheme, path or wildcard. An invalid entry stops startup. |
| `PRKS_PDF_LINEARIZE` | True or false turns PDF linearization on or off. Unset, it runs when `qpdf` is installed. |

If `PRKS_STORAGE` is **unset**, non-testing runs use the project’s **`data/`** directory: managed PDFs and portraits (portraits are lossy WebP, max 512px edge), and `data/thumbs/`.

Person profile images (`GET /api/persons/{id}/profile-image`) are optional. `image_url` must be a direct public `https` URL of at most 2048 bytes that itself returns HTTP 200. PRKS refuses `http` URLs. PRKS percent-encodes non-ASCII characters for the request and does not request a URL that is then longer than 2048 bytes. PRKS does not follow redirects, and private/local/link-local targets are refused. Only static JPEG/PNG/WebP/GIF rasters are accepted. The download is size- and time-bounded; the image is decoded and transcoded (max 512px edge, usually WebP) before anything is cached. Original remote bytes are not kept. A member can also upload a portrait (`PUT /api/persons/{id}/portrait`): a static JPEG, PNG, WebP or GIF of at most 8 MB, 25 megapixels and 12,000 pixels on a side. PRKS stores only its own re-encoded copy, without metadata. Another `image_url` replaces the portrait.

## PostgreSQL settings

These settings configure every PRKS process: PostgreSQL is the only Library backend (README, "Docker" and "Quick start"; `docs/postgresql-architecture.md` §4.3, §9.3, §11.1, §12.3). `serve`, `migrate`, `worker` and `admin` all need the database URL (`--testing` defaults it to the `scripts/dev-postgres` server). A setting that is set but unusable stops the process with exit status 2. PRKS never falls back to a default.

### Process roles

`python prks_app.py <role>` picks what a process does. With no role, it runs `serve`.

| Role | What it does |
| ---- | ------------ |
| `serve` | The web server. It keeps the Library, accounts, sessions, the root pairing and jobs in PostgreSQL, and every request is signed in (`PRKS_AUTH`). |
| `migrate` | One-shot: applies the schema. Once setup is complete, it also runs the start check and moves the start generation forward, then exits. |
| `worker` | Runs background jobs beside `serve`. |
| `admin` | Admin commands such as `admin bootstrap` ([admin bootstrap](https://github.com/Fooftilly/PRKS/blob/master/docs/admin-bootstrap.md)), `admin backup --library ID --out DIR` (a verified format-2 backup of one Library; `--without-recordings` leaves out the sound files and videos and names them) and `admin restore --library ID --archive FILE --owner LOGIN` (restores it in place of the Library's contents; the Library's replaced files are kept, not deleted). `admin check-consistency [--library ID]` reports rows that break a consistency rule and, without `--library`, missing stored files of every Library; it reads only, repairs nothing, and exits 1 when it confirms a finding. Each command takes its own `--root`. |

Every `serve`, `migrate` and `worker` start checks that the database and the data root's `prks-root.json` record the same start generation, then moves both forward by one, database first (§11.1). The start generation counts starts, not writes.

### Process environment

| Variable | Read by | Purpose |
| -------- | ------- | ------- |
| `PRKS_AUTH` | `serve` | Turns on PostgreSQL sign-in. `session` uses passwords and `prks_session` cookies. `loopback-owner` acts as the bootstrap owner on every request: it works only for a testing instance (`--testing`) bound to a loopback address, and it is never a default outside `--testing`. Unset is `session` (with `--testing`, `loopback-owner`). |
| `PRKS_DATABASE_URL` | all roles | PostgreSQL connection string. `migrate` MUST connect as the schema owner; `serve`, `worker` and the admin commands MUST connect as a runtime role, a member of `prks_runtime` that owns nothing. It is a secret: it never appears in errors or logs. Set this or `PRKS_DATABASE_URL_FILE`, never both. |
| `PRKS_DATABASE_URL_FILE` | all roles | Path of a file holding the connection string (a Compose secret, `/run/secrets/prks_database_url`). Preferred over `PRKS_DATABASE_URL`. |
| `PRKS_DB_POOL_MAX` | `serve`, `migrate` | Largest connection pool of the web process (and of `migrate`, which opens the same pool), at least 1. Default `10`. The worker's pool stays at `4`. |
| `PRKS_TESTING_OWNER_DATABASE_URL` | `serve`, `migrate` with `--testing` | Schema owner connection of a testing database. With `--testing`, `serve` applies the schema with it and `migrate` connects with it. Default: the local `prks_owner` account of `scripts/dev-postgres` when the testing database is that one. |
| `PRKS_EMBEDDED_WORKER` | `serve` | `1` (default) runs a job worker inside the web process. `0` runs none, for a separate `worker`. Compose sets `0`. |
| `PRKS_LIBRARY_BACKEND` | every role | Retired (PG-C2 #641): PostgreSQL is the only Library backend. A process that finds it set, to any value, refuses to start with exit status 2; remove it. `PRKS_FOR_PROCESSING_DIR` is retired the same way. |
| `PRKS_PUBLIC_ORIGIN` | `serve` | The origin browsers use behind an HTTPS reverse proxy, such as `https://prks.example.org`: scheme, host and optional port only. Sign-in checks `Origin` against it, and its host is accepted as a `Host`. Unset, the expected origin is the request's own (`https` with PRKS's own TLS, `http` otherwise). |
| `PRKS_TRUSTED_PROXIES` | `serve` | Comma-separated proxy addresses or networks whose `X-Forwarded-For` is believed for sign-in rate limiting. Name only your proxy, by the address PRKS sees its connections come from (in Compose, its address on a Compose network; a proxy on the host appears as the Docker bridge gateway, not `127.0.0.1`), and make the web port reachable only by it. Anyone who reaches the port from a trusted address can spread sign-in attempts over invented addresses. |
| `PRKS_SESSION_IDLE_MINUTES` | `serve` | Minutes a session stays valid without use, 1 to 60. Default `60`. |
| `PRKS_SESSION_MAX_HOURS` | `serve` | Hours a session stays valid after sign-in, however often it is used, 1 to 24. Then the user signs in again. Default `24`. |
| `PRKS_LOGIN_WINDOW_SECONDS` | `serve` | Length of the sign-in rate-limit window, 1 second to 1 day. Default `900` (15 minutes). |
| `PRKS_LOGIN_ACCOUNT_LIMIT` | `serve` | Sign-in attempts allowed per account per window from a browser that is not a known sign-in device for it, 1 to 10000. Default `5`. |
| `PRKS_LOGIN_ADDRESS_LIMIT` | `serve` | Sign-in attempts allowed per client address per window, 1 to 10000. Default `20`. It counts the same attempts as the account limit; attempts from a known sign-in device count only against the device limit. |
| `PRKS_LOGIN_DEVICE_LIMIT` | `serve` | Sign-in attempts allowed per known sign-in device per window, 1 to 10000. Default `5`. |

`PRKS_STORAGE` selects the data root, as above. In Compose it is `/data`.

### A database on another host

PRKS passes the database URL to libpq, so its `sslmode` decides how the connection is protected. The default, `prefer`, uses TLS only if the server offers it and falls back to plain text. `require` encrypts but does not check the server. A database that is not on the same host or the private Compose network MUST use `sslmode=verify-full` with `sslrootcert` naming the CA file that signed the server certificate. Then libpq refuses the connection unless the certificate chains to that CA and names the host in the URL. Every role checks this at start: a URL whose host is not `db`, a loopback address, `localhost` or a Unix socket, and that does not set `sslmode=verify-full`, is refused before PRKS connects. The check also reads the `PGHOST`, `PGHOSTADDR` and `PGSSLMODE` variables, which libpq uses for a part the URL leaves out. A URL that names a connection service (`service=`, `PGSERVICE`) is refused, because the service file can change the host after the check. For such a host PRKS also sets `gssencmode=disable`: libpq prefers GSSAPI encryption over TLS whatever `sslmode` says, and that path skips the certificate check. A URL or `PGGSSENCMODE` that requires GSSAPI encryption is refused:

```text
postgresql://prks:<password>@db.example.internal:5432/prks?sslmode=verify-full&sslrootcert=/run/secrets/prks_db_ca.pem
```

Set the same parameters in both URLs, the owner's for `migrate` and the runtime role's for `serve` and `worker`. The Compose acceptance test (`scripts/ci/test_postgres_compose.sh`) checks this on a disposable TLS server: the runtime role connects over TLS with `verify-full`, and a wrong CA or a wrong host name is refused.

### Compose variables (`.env`)

`docker-compose.postgres.yml` reads these from `.env`. `.env.example` lists them with their defaults. Never put a password or a database URL in `.env`.

| Variable | Default | Purpose |
| -------- | ------- | ------- |
| `UID`, `GID` | `1000` | Host user and group the PRKS containers run as, so files in the data directory belong to you. |
| `PRKS_DATA_DIR` | `./data` | Host directory mounted at `/data` as the data root. Create it before the first `up`. |
| `PRKS_DB_ADMIN_PASSWORD_FILE` | `./secrets/db_admin_password` | Owner-only file with the password of `postgres`, the database superuser, for your own maintenance. Only `db` gets it. PRKS never connects with it. |
| `PRKS_DB_OWNER_PASSWORD_FILE` | `./secrets/db_owner_password` | Owner-only file with the password of `prks_owner`, the role that owns the database and the schema. Only `db` gets it. |
| `PRKS_DB_PASSWORD_FILE` | `./secrets/db_password` | Owner-only file with the password of `prks`, the runtime role `web` and `worker` connect as. It is a member of `prks_runtime` and owns nothing, so it cannot turn off row-level security. Neither role has `SUPERUSER` or `BYPASSRLS`; PRKS refuses to start as a role that has either. Only `db` gets it. PostgreSQL reads the password files only when it creates the database. |
| `PRKS_DB_OWNER_URL_FILE` | `./secrets/owner_database_url` | Owner-only file with the database URL of `prks_owner`. It becomes the `prks_owner_database_url` secret that only `migrate` reads. |
| `PRKS_DB_URL_FILE` | `./secrets/database_url` | Owner-only file with the database URL of `prks`. It becomes the `prks_database_url` secret that `web` and `worker` read through `PRKS_DATABASE_URL_FILE`. |
| `PRKS_PUBLISH_HOST` | `127.0.0.1` | Host address the web port is published on. Leave it on loopback unless PRKS serves HTTPS itself (`PRKS_TLS_CERT_FILE`, `PRKS_TLS_KEY_FILE`). Behind a reverse proxy, publish no port and let the proxy reach `web` on the Compose network ([HTTPS](https://github.com/Fooftilly/PRKS/blob/master/docs/https.md)). |
| `PRKS_PUBLISH_PORT` | `8080` | Host port the web port is published on. |
| `PRKS_PUBLIC_ORIGIN`, `PRKS_TRUSTED_PROXIES`, `PRKS_TRUSTED_HOSTS`, `PRKS_HTTP_THREADS` | empty | Passed to `web` (above). |
| `PRKS_TLS_CERT_FILE`, `PRKS_TLS_KEY_FILE` | empty | Passed to `web` (above): paths inside the container. Mount the files with an override file ([HTTPS](https://github.com/Fooftilly/PRKS/blob/master/docs/https.md)); the `web` health check then probes over `https`. |

### Secrets

PRKS reads every backend secret from a file whose path a setting names. It never reads a secret from the network, and it needs no secrets manager. A file can come from Compose secrets, from systemd credentials, or from an external secrets manager that writes the file. This is exception E17 (ASVS 13.3.1, `docs/asvs-verification.md` §4.1).

| Secret | Setting | Read by | Made by |
| ------ | ------- | ------- | ------- |
| Runtime database URL (password of `prks`) | `PRKS_DATABASE_URL_FILE` | `serve`, `worker`, `admin` | `scripts/rotate-db-password prks`, or you |
| Schema owner database URL (password of `prks_owner`) | `PRKS_DATABASE_URL_FILE` of `migrate` | `migrate` | `scripts/rotate-db-password prks_owner`, or you |
| Role passwords and the `postgres` password (Compose) | `PRKS_DB_*_PASSWORD_FILE` | `db` only | `scripts/rotate-db-password`, or you |
| TLS private key | `PRKS_TLS_KEY_FILE` | `serve` | You, with each certificate |
| Bootstrap token you choose | `PRKS_BOOTSTRAP_TOKEN_FILE` | `admin bootstrap` | You, once |

`PRKS_DATABASE_URL` also accepts the URL as a value. Use the file: a value in the environment shows in `docker inspect`, in `/proc/<pid>/environ` to the same user, and in every child of a shell that exports it.

How to handle each secret:

- **Create.** Use a random generator, never a chosen word: `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`. `scripts/rotate-db-password` makes its own passwords. Never reuse a secret for two roles or two instances.
- **Store.** One regular file per secret, mode `0600`, owned by the user that reads it. Use `0400` only for a file that nothing rewrites in place: `scripts/rotate-db-password` opens the password and URL files for writing and refuses a file it cannot write. Keep it outside the data root and outside the PRKS checkout. The `secrets/` directory and `.env` are in `.gitignore` and `.dockerignore`, so Git and a Docker build context leave them out. Never put a password or a URL in `.env`, a command argument, a shell profile or a backup of the data root. PRKS refuses a bootstrap token file that a group or other users can read.
- **Distribute.** Give each secret only to the service that uses it. Compose does this with `secrets:` (row 13.3.2). On a host with systemd, use credentials (below): each service gets its own copy that no other user can read.
- **Rotate.** On the schedule in [Rotating secrets](#rotating-secrets).
- **Revoke.** A database password stops working when the rotation commits: rotate at once after a leak. For a leaked TLS key, ask your CA to revoke the certificate, then replace the key and the certificate. A bootstrap token works once. To end sessions, run `admin end-sessions --all --root <data root>` (Compose: [Rotating secrets](#rotating-secrets), row Sessions).
- **Destroy.** `scripts/rotate-db-password` writes the new file over the old one and deletes its staged files. Delete any other copy yourself: an old file, a copy in a backup, a line in shell history. Overwriting a file does not erase it from an SSD or a copy-on-write file system, so keep secrets on an encrypted disk.

PRKS never writes a secret to a log, to an error message, to Settings or to a backup. `tests/test_secret_exposure.py` checks the start errors, the Settings deployment view, Git and the image build. `tests/pg/test_systemd_credentials.py` checks the credential files.

#### Secrets managers

PRKS reads a secret file once, at start. After the file changes, restart the service. A manager that writes the file works without a PRKS change. PRKS has no code for any manager and depends on none.

**systemd credentials** (tested in CI): systemd gives the service a private copy of the file in `$CREDENTIALS_DIRECTORY`, readable only by the service user. `LoadCredentialEncrypted=` keeps the file encrypted on disk with the host key or a TPM:

```bash
sudo systemd-creds encrypt --name=prks-database-url /root/prks-database-url /etc/prks/database-url.cred \
  && sudo shred -u /root/prks-database-url
```

```ini
[Service]
User=prks
LoadCredentialEncrypted=prks-database-url:/etc/prks/database-url.cred
LoadCredential=prks-tls-key:/etc/prks/tls/key.pem
Environment=PRKS_DATABASE_URL_FILE=%d/prks-database-url
Environment=PRKS_TLS_CERT_FILE=/etc/prks/tls/cert.pem
Environment=PRKS_TLS_KEY_FILE=%d/prks-tls-key
ExecStart=/opt/prks/venv/bin/python /opt/prks/prks_app.py serve
```

`%d` is the credentials directory. The certificate is not secret, so it stays a plain file; PRKS needs both TLS settings or neither. Give `migrate` its own unit with the schema owner's URL, so `serve` never holds it. The test runs `migrate` with a plain and an encrypted credential, and checks that the service user can read the file, that no other user or group can (from the mode bits and the access ACL; systemd grants the service user access through an ACL where the file system supports one), and that no one has write permission, that neither the password nor the URL is in the process environment, and that a missing credential stops the start.

**Vault Agent or OpenBao Agent**: let the agent write the file. On a direct installation it also restarts PRKS when the file changes:

```hcl
template {
  contents    = "{{ with secret \"kv/data/prks\" }}{{ .Data.data.database_url }}{{ end }}"
  destination = "/run/prks/database-url"
  perms       = "0600"
  backup      = false
  # Direct installation only: Compose has no prks unit, and a failed command fails the render.
  command     = "systemctl restart prks"
}
```

Choose the destination by deployment:

- Direct installation: `/run/prks/database-url` on a memory file system, owned by the PRKS user, with `PRKS_DATABASE_URL_FILE=/run/prks/database-url`.
- Compose: the URL file that `PRKS_DB_URL_FILE` names, on persistent, encrypted, owner-only storage, for example `/var/lib/prks/secrets/database-url`. `scripts/rotate-db-password` stages `<file>.new` beside it, and `--finish` needs that stage after a reboot. A memory file system loses it. Leave out `command`. `web` and `worker` read the URL; a container keeps the file it mounted, so after the agent renders a change outside the rotation below, recreate both: `docker compose up -d --force-recreate --no-deps web worker`.

`backup = false` stops the agent from keeping the old file beside the new one. Revoke a secret in the manager and rotate it in PostgreSQL: the manager alone does not change the role password.

When a manager writes the URL file, keep one writer at a time. To rotate a database password:

1. Stop the agent, so it does not render the old URL during the rotation.
2. Change the password and the URL file:
   - Compose with the `db` service: run `scripts/rotate-db-password prks`. It changes the password in PostgreSQL, writes the URL file and recreates `web` and `worker`.
   - A server you manage yourself (a direct installation, or Compose with an outside database): the script does not apply. Make a new password (see Create above). Connect to the server as an administrator with `psql`. Run `SET password_encryption = 'scram-sha-256';` first: `\password` makes its verifier with the session's setting, and an MD5 verifier fails a SCRAM-only rule. Then run `\password prks`: `psql` sends only the verifier, so the password reaches no server log. Check the result with `SELECT left(rolpassword, 14) FROM pg_authid WHERE rolname = 'prks';`, which MUST show `SCRAM-SHA-256$`. Then set a new expiry, for example `ALTER ROLE prks VALID UNTIL '2027-12-31'` (see [Password expiry](#password-expiry)). Write the new URL into the URL file (mode `0600`), then restart `serve` and `worker`.
3. Write the new URL from that file into the manager, for example `vault kv patch kv/prks database_url=@/run/prks/database-url` (Compose: the persistent file).
4. Start the agent again. It renders the same URL, so nothing restarts.

If the agent renders before step 3, for example after a reboot, it writes the old URL over the new one. Then:

- PostgreSQL holds the verifier of the new password.
- The URL file holds the old password, so PRKS cannot open new database connections. Do not copy the file into the manager.
- With Compose, the password file that `PRKS_DB_PASSWORD_FILE` names still holds the new password: the script writes it, and the agent does not. It is a live copy of the current password. Keep it under the same protection as the URL file.

Recover:

1. Stop the agent.
2. Do step 2 again. The script accepts a URL whose password PostgreSQL shows to be out of date, so it sets another new password. On a server you manage yourself, change the password again by hand.
3. Do steps 3 and 4.

### Rotating secrets

Rotate each secret on this schedule, and at once when it may have leaked or when someone who knew it no longer needs it. Shorten the intervals if your own threat model asks for it.

| Secret | Rotate | How |
| ------ | ------ | --- |
| Runtime role password (`prks`) | Before it expires: `PRKS_DB_ROLE_VALID_DAYS` days, 365 by default | `scripts/rotate-db-password prks` (below). It recreates `web` and `worker`. |
| Schema owner password (`prks_owner`) | Before it expires: `PRKS_DB_ROLE_VALID_DAYS` days, 365 by default | `scripts/rotate-db-password prks_owner`. Only `migrate` uses it: the next `docker compose up -d` starts it with the new URL. |
| Superuser password (`postgres`) | At least once a year | `scripts/rotate-db-password postgres`. PRKS never connects with it. |
| TLS key (`PRKS_TLS_KEY_FILE`) | With every certificate renewal | Make a new key with each new certificate, replace both files, then `docker compose restart web` ([HTTPS](https://github.com/Fooftilly/PRKS/blob/master/docs/https.md)). |
| clamd CA file (`PRKS_CLAMD_CA_FILE`) | When the clamd server's CA changes | Replace the file, then restart `web` and `worker`. |
| Setup and bootstrap tokens | Never reused | Each is single use and expires. |
| Sessions | Expire by themselves | After a suspected leak, end them with `docker compose exec web python /app/prks_app.py admin end-sessions --all --root /data`. |

Run the script from the directory that holds `docker-compose.yml`, with the `docker compose` options you use (for example `--file compose.release.yml`) after the role:

```bash
scripts/rotate-db-password prks
```

The script:

- reads the secret files that Compose actually mounts (`docker compose config`), so a `PRKS_DB_*_FILE` override is followed;
- refuses, before any change, a service that does not read its URL from the rotated secret alone: its `PRKS_DATABASE_URL_FILE` must name that secret's target, it must not set `PRKS_DATABASE_URL`, no volume or tmpfs of the service may cover the secret's target (Compose then skips the secret), and inside the service the file it reads must hold the URL being rotated. After it installs the new files, it checks each service again before it recreates it;
- refuses, before any change, a `db` service that does not read the password from the rotated secret alone: the `prks` and `prks_owner` passwords at `/run/secrets/<secret>`, the `postgres` password at the target that `POSTGRES_PASSWORD_FILE` names, with no `POSTGRES_PASSWORD`, and no volume or tmpfs over the target. A new data volume then starts with the rotated password;
- refuses, before any change, a secret file that is not a regular file with one name (a symlink too: the lock and the staged files sit beside the file, so every spelling of its path shares one lock), a file that two database secrets share (the same path or a hard link), a staged `.new` file or lock that is the file of a database secret, and a secret file the operator cannot open for writing. It writes the secret files in place, so each one MUST be its own file. A failed run removes only the staged files it created;
- hashes and compares passwords in a container of the PRKS image with no network, mount, secret or service environment, so the owner and superuser passwords never enter the `web` or `worker` container. That container also builds the new URL: it runs with no logging driver, while a service container keeps the service's driver, so no service container prints a password;
- keeps the new password out of every process argument: it goes through files and standard input, and PostgreSQL receives only its SCRAM verifier, made with the server's `scram_iterations` (1 to 10 000 000);
- changes the password through psql inside the `db` container, connected to the server that runs there (its `postmaster.pid` gives the port and socket), with no `PG*` variable of that service;
- rotates only the Compose `db` service: a URL file that names another server, also through a `PGHOSTADDR` or `PGSERVICE` variable of the service that uses it, is refused, and nothing changes. For a database on another host, change the password on that server and update the files by hand;
- keeps every connection parameter of the URL file (`sslmode`, `sslrootcert`, client certificate) and changes only the password, with libpq's own parser in the PRKS image;
- checks each URL in every service that uses it (`web` and `worker` for `prks`, `migrate` for `prks_owner`), with that service's mounts and environment: the current URL before the change, the new one before it is installed;
- locks the role with a `<password file>.lock` directory, so a second rotation of the same role refuses to start;
- checks that the current URL signs in as the role. When the server refuses it, the script goes on only if PostgreSQL shows the reason: the URL's password is not the stored one, or the role has expired. A password with characters outside printable ASCII cannot be compared (PostgreSQL prepares it with SASLprep first): the script refuses unless you pass `--current-password-unknown` (below). Any other refusal (a connection limit, a bad option) stops it before anything changes, since a new password would not help;
- stages `<file>.new` beside each secret file and flushes them to disk, changes the password in one transaction that commits durably (it raises `synchronous_commit` to `local` when the server has it `off`), checks that PostgreSQL holds the staged password and that the staged URL signs in, writes the staged files over the secret files and flushes them, recreates the services, and only then deletes the staged files. The flush uses GNU `sync` with file arguments; elsewhere it falls back to a whole-system `sync`.

If it stops before it sends the password change, nothing changed. From the change on, it keeps the staged files and prints one command: `scripts/rotate-db-password <role> --finish` with your `docker compose` options. `--finish` installs the staged files only if PostgreSQL holds the staged password, and, in every service, the staged URL still names the Compose `db` service, carries the staged password (compared by parameter, so URI and keyword notation both work) and signs in. It then flushes them, recreates the services and deletes the staged files. You can run it again after any failure, a failed recreation included. Delete the `.new` files only when it reports that PostgreSQL does not hold the staged password: then the change was not applied, and you rotate again. When it cannot read or compare the stored password, that proves nothing: keep the staged files and run `--finish` again. If an interruption removed only some staged files at the end, `--finish` removes the rest once each one left equals its installed file and PostgreSQL holds the installed password; it changes nothing else. A leftover `<file>.new` makes a new rotation refuse and name `--finish`.

When the current password has characters outside printable ASCII, the script cannot compare it with the stored one (PostgreSQL prepares it with SASLprep first) and refuses. If the refusal is the password, run the rotation again with `--current-password-unknown`: it then goes on as if PostgreSQL had shown that the password is out of date, with every other step unchanged (lock, flushed staged files, durable transaction, `--finish`). The new password is always printable ASCII. There is no manual procedure: a password set outside the script skips these steps.

Each secret reaches only the services that use it (`docker-compose.yml` secrets). Connections already open keep working, but new ones need the new password, so the script recreates `web` and `worker` at once. The password files matter again only if the database volume is created anew. The Compose acceptance test (`scripts/ci/test_postgres_compose.sh`) rotates the runtime role over a `verify-full` URL with a non-default `scram_iterations` and `synchronous_commit = off`, refuses a URL that fails after a right password, checks that a new volume gives `prks` and `prks_owner` 365 days and `postgres` none, refuses to start `web` with an expired runtime role and renews it, warns 10 days before the owner password expires, and rotates the schema owner over a URL whose CA only `migrate` mounts. It checks that the URLs keep their TLS settings and that the old password is refused.

#### Password expiry

In Docker Compose, the passwords of `prks` and `prks_owner` expire. The `db` service gives each role a `VALID UNTIL` time `PRKS_DB_ROLE_VALID_DAYS` days (1 to 3650, default 365) after it creates the database volume. After that time, PostgreSQL refuses the password, so a missed rotation stops PRKS instead of keeping an old password in use. `postgres` is the recovery role: it never expires, and the script refuses `--valid-until` for it. Rotate it on the schedule above.

Each rotation sets a new time in the same transaction as the new password: `PRKS_DB_ROLE_VALID_DAYS` days from the rotation, as the `db` service reads it. `--valid-until` names another time: `scripts/rotate-db-password prks --valid-until 2028-12-31`. The script prints the new time.

PRKS reports the expiry of its own role:

- `serve` and `worker` print it at start, `worker` also while it waits for the schema or the data root, and `migrate` prints the expiry of `prks_owner` after it applies the schema. More than 30 days before the time, the line is information: `The password of database role prks expires on 2027-12-16 09:30 UTC, in 365 days.` Within 30 days, it is a warning that names this procedure. After the time, the warning says that the password expired and must be renewed now.
- `serve` and `worker` also report the login role that owns the database (`prks_owner` under Compose), because `migrate` signs in only at a deployment. They read it from `pg_roles` and never need its password.
- A role name other than `prks` or `prks_owner` is not printed: the line says "the database role PRKS signs in as" or "the login role that owns the PRKS database".
- While they run, `serve` and `worker` check once a day and log `credential_expiry` as a warning within 30 days. A `worker` that waits to start logs the possible causes of a refused login once, when its wait changes to that state.
- A role without `VALID UNTIL`, for example on a database you manage yourself, gets the information line `The password of database role prks has no expiry (VALID UNTIL).` PRKS never changes the role or the server configuration.
- `PRKS_TLS_CERT_FILE` and `PRKS_CLAMD_CA_FILE` get the same warnings 30 days before the earliest certificate expires, and after it expired. For `PRKS_TLS_CERT_FILE`, that is the chain the HTTPS listener of `web` loaded (after first-run setup, the listener that serves the Library), because a new file takes effect only after a restart. The clamd CA file is read again at each check, as each scan reads it, and every certificate the TLS loader takes from it counts, `TRUSTED CERTIFICATE` blocks included. Commented lines (`# -----BEGIN ...`) are not certificates. When PRKS cannot match the blocks it reads with the certificates the TLS loader holds, or finds no certificate in the chain the listener loaded, it warns that it cannot tell the expiry. The line names the setting, not the path.

When the time passed, PostgreSQL answers as for a wrong password, and gives no other reason. `serve`, `worker` and `migrate` then cannot sign in. They print `PostgreSQL closed the connection after it got the password.` with the possible causes: a wrong password, an expired role, a role that may not use the database, or no free connection. When the connection string names more than one address, PostgreSQL's client keeps the answer of the last address only, so they print `No database address in the connection string accepted the connection.` with the same causes and an unreachable server. They stop, and Compose starts `web` and `worker` again, so a cause that clears by itself, such as a full connection limit, needs no action. If the role expired, run `scripts/rotate-db-password <role>`: an expired role refuses every password, so the script does not compare the current password, and sets the new password and a new time together.

If the time passes after the password changed and before `--finish` ends, no service can sign in with the new password. `--finish` then refuses and keeps the staged files. Run `scripts/rotate-db-password <role> --finish --valid-until <time>` with your `docker compose` options: once PostgreSQL is shown to hold the staged password, it sets the new time in its own durable transaction and finishes the rotation.

For a database you manage yourself, set `VALID UNTIL` on the PRKS roles with your own rotation, for example `ALTER ROLE prks VALID UNTIL '2027-12-31'`. PRKS reports the time, or that it is missing, but does not enforce one.

### Health endpoints

`GET /healthz` answers 200 while the process runs, with no I/O. `GET /readyz` answers 200 only when the database is reachable, its schema is exactly the code's, setup is complete and the data root is still paired with this database. Otherwise it answers 503, with no detail. On a first run, `serve` serves only the setup page and `/api/setup` while it waits for setup, so `/readyz` answers 503 until setup is complete. Without `PRKS_AUTH`, `/readyz` always answers 503.

## Database migrations

Only `python prks_app.py migrate` applies the PostgreSQL schema (`backend/db/schema/`), connected as the schema owner. `serve` and `worker` only verify it and refuse to start while a file is pending. With `--testing`, `serve` applies the schema itself with the testing owner connection (`PRKS_TESTING_OWNER_DATABASE_URL`). Each schema file is applied once, in order, inside a transaction, and its checksum is recorded.

A database whose applied files differ from the code's, or that a newer PRKS migrated, is refused rather than downgraded. Download a verified backup before installing a PRKS revision that announces a schema change. Before 1.0 there is no migration from a pre-0.8 SQLite Library: start PostgreSQL PRKS on a new data root.

## Logging and privacy

Persistent log: `<storage>/prks-errors.log`. Default persistent threshold is **ERROR**. Rotation is daily at midnight. Retention is **7 days**.

Times are UTC (`2026-12-14T08:30:01Z`).

`serve`, `worker` and `migrate` log `prks_starting` with their role and the PRKS version at each start.

Security events (sign-in, sign-out, password and session changes, account and membership changes, refused access and requests, backups and restores, control failures, operator commands, setup) from the server, the worker and admin commands are JSON lines in `<storage>/prks-security.log` and on stderr. The file is owner-only, rotates at midnight UTC and keeps `PRKS_SECURITY_LOG_RETENTION_DAYS` days (default 90) within `PRKS_SECURITY_LOG_MAX_BYTES` (default 1 GiB, an equal share per day; a full day continues on stderr only). Identical events beyond 20 a minute become one line with a count in the file. Log levels do not filter them. To keep a copy on a separate log server, add the Compose block in the "Forwarding" section of the security events document (syslog over TLS; set `PRKS_LOG_FORWARD_ADDRESS` and `PRKS_LOG_FORWARD_CA_FILE`). Fields, events, collection and forwarding: [security events](https://github.com/Fooftilly/PRKS/blob/master/docs/security-events.md).

PRKS logs describe operations and failures, not the contents of the research library. Increasing `PRKS_LOG_LEVEL` or `PRKS_LOG_FILE_LEVEL` (including `DEBUG`) changes volume, not privacy policy.

Logs may include:

- event names
- request IDs
- safe endpoint templates (`/api/search`, `/api/assets/:id/content`, `/api/works/:id`)
- HTTP status
- internal opaque IDs (`work_id`, `processing_file_id`)
- counts, page numbers, byte ranges, file sizes
- exception class names
- repository-relative traceback locations

PRKS deliberately does not log:

- research titles, notes, abstracts, annotations, or selected PDF text
- person, tag, folder, publisher, Concept, Position, or Argument names
- Concept aliases, definitions, Argument main text, verdict labels, or backlink snippets
- search terms
- PDF filenames or absolute filesystem paths
- source, portrait, or image URLs
- request bodies, query strings, or headers (`Host`, `Origin`, `User-Agent`, …)
- client/LAN IP addresses
- browser messages, stacks, routes, or hash state
- raw exception messages
- qpdf stderr

Docker captures process stderr. Console output follows the same privacy rules as the persistent file.

There is no remote telemetry. `POST /api/client-errors` is same-application metadata for correlating browser failures with server request IDs.

## Performance diagnostics

Use **Settings → Performance diagnostics** to see what is slow in this PRKS process.

Only the Library owner can see, copy and reset the report, including the client request coordinator counters. An editor or a reader sees only the message "Only the Library owner can see the server's performance measurements."

Measurements live only in memory. They reset when PRKS restarts or when you click **Reset**. They are not written to disk, not included in backups, and contain aggregate operational metadata only: safe route templates, HTTP method/status, durations, counts, and response sizes. They never include search terms, query strings, request bodies, titles, notes, filenames, paths, SQL, or person names. The same Settings page also shows Client request coordinator counters (in-flight occupancy, retries, dedupe joins, burst-cache hits). Those are memory-only too and never include URLs, query strings, bodies, or entity ids. A copied report is safe to paste into a bug report.

The table lists API routes with:

- **Calls** — how often the route ran in this measurement window (frequency, not just latency)
- **Avg / P50 / P95 / Max** — duration in milliseconds. P50 and P95 are nearest-rank percentiles of the recent bounded sample (last 128 durations for that route), not a permanent historical distribution. Tiny samples are not statistically strong.
- **DB** — measured DB share: time spent in PostgreSQL statements run through `backend/db/database.py` divided by request time. This is directional, not profiler-grade SQL accounting.

Subsystem lines (JSON encode, gzip, thumbnail render, PDF text search, text-index phases, and similar) use the same timing rules with fixed span names only.

Optional:

```bash
PRKS_PERF_SLOW_MS=150
PRKS_PERF_LOG_SLOW=1
```

Slow logs stay privacy-safe (`method`, templated `route`, status, durations, call counts, request id). They do not stop or timeout requests.

Do not add indexes, caching, threading, or database tuning solely because an endpoint looks expensive on paper. Measure first.

## See also

- [Security and Operations](Security-and-Operations.md)
- [Storage, Backup, and Restore](Storage-Backup-and-Restore.md)
- [Troubleshooting](Troubleshooting.md)
