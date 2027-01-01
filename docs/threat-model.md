# Application threat model

This document is the PRKS application threat model. It names the assets,
the trust boundaries, the data flows, the threats (STRIDE) and abuse cases,
the mitigations that exist in code, and the risk that remains. The ASVS 5.0.0
verification matrix, the proposed exceptions and the ranked remaining work
are in [`asvs-verification.md`](asvs-verification.md). The rules for writing
code are in [`secure-coding.md`](secure-coding.md). This document does not
repeat either of them.

- Assessed commit: `c52979e3d9692fdd8525cc6cb019be13829a90b6` (master,
  2026-12-10); Level 3 additions at `1c92d569` (2026-12-14).
- Method: [OWASP Threat Modeling Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Threat_Modeling_Cheat_Sheet.html),
  STRIDE per trust boundary, and abuse cases.
- Each threat has an id (`T-<AREA>-<n>`). The ASVS matrix and issues use
  these ids.

## 1. How to keep this document current

- A PR that adds or changes a trust boundary, an entry point, an outbound
  destination, a parser, a secret, a cryptographic primitive or a browser
  store MUST update the matching rows here and in the ASVS matrix. Its
  **Security impact** section names the threat ids.
- A new feature from §3.2 moves from "planned" to "current" in the PR that
  ships it. That PR adds its mitigations and tests here.
- Keep one fact in one place. Detailed design stays in the architecture
  documents that this file links to.

## 2. Scope and deployment models

In scope: the PRKS server process roles (`serve`, `worker`, `migrate`,
`admin`), the PostgreSQL schema and roles, the data root, the browser
application and its offline stores, the build and release pipeline.

| Id | Deployment | Network exposure | TLS | Auth mode |
| --- | --- | --- | --- | --- |
| D1 | Testing instance (`--testing`) | Loopback only | No | `loopback-owner` |
| D2 | Direct run, default | Loopback bind, no proxy | Optional (`PRKS_TLS_*`); plain HTTP only here (E1) | `session` |
| D3 | Docker Compose, default | Published on host loopback; `db` on the Compose network | Required: PRKS's own TLS from `PRKS_TLS_DIR`, or D4 | `session` |
| D4 | D2 or D3 behind an HTTPS reverse proxy | Network or Internet | At the proxy (`PRKS_PUBLIC_ORIGIN`, `PRKS_TRUSTED_PROXIES`) | `session` |
| D5 | D2 or D3 with PRKS's own TLS | Network | PRKS (`docs/https.md`) | `session` |

Password sign-in serves plain HTTP only in D1 and D2 (exception E1,
accepted). The server refuses to start any other plain-HTTP shape, and
refuses a plain-HTTP request from a non-loopback peer, or one with a
forwarded header, unless it comes from a trusted proxy behind an https
public origin (D4).

Out of scope: native apps (#617, #52), the browser extension and share
target (#59), the Windows installer (#46), S3 storage (#649), local AI (#53).
They come after 1.0 (#616). §3.2 still lists MCP (#47) because the 1.0
architecture must not block a safe design.

## 3. System description

### 3.1 Current components

```mermaid
flowchart LR
  subgraph Browser["Browser origin (TB1, TB6)"]
    UI["Vue + legacy UI"]
    SW["Service worker"]
    IDB[("IndexedDB / CacheStorage\noffline Library copy,\npending operations, drafts")]
  end
  subgraph Host["Server host"]
    WEB["serve: Uvicorn + dispatch\n(admission, routes)"]
    WRK["worker: job runner"]
    CHILD["restricted children (TB10):\nMuPDF text, page labels, thumbnails, repair,\nPillow images, qpdf, e-books"]
    ADM["admin / migrate CLI"]
    FWD["admin-events (optional):\nreads the security log read-only"]
    ROOT[("data root:\nmanaged PDFs, derived caches,\nbackups, logs")]
  end
  PG[("PostgreSQL 18\nforced RLS")]
  NET["Internet: Crossref, Open Library,\noEmbed of video sites, Internet Archive,\narXiv, Gallica, libraries with IIIF, kaikki.org, user image URLs"]
  COLL["Log collector (optional,\nthe operator's)"]
  UI -- "HTTPS or loopback HTTP,\ncookie session (TB1)" --> WEB
  SW --> WEB
  UI <--> IDB
  WEB -- "libpq, runtime role prks (TB2)" --> PG
  WRK --> PG
  ADM --> PG
  WEB -- "StorageBackend (TB3)" --> ROOT
  WRK --> ROOT
  WRK -- "argv + files (TB4)" --> CHILD
  WEB -- "thumbnail render in-process" --> ROOT
  WEB -- "outbound fetch (TB5)" --> NET
  WRK --> NET
  ROOT -- "prks-security.log" --> FWD
  Host -- "Docker syslog driver,\nTLS (TB11)" --> COLL
```

Trust boundaries:

| Id | Boundary | What crosses it |
| --- | --- | --- |
| TB1 | Browser to server (HTTP) | Every request. The server trusts nothing a client sends. |
| TB2 | Server to PostgreSQL | SQL from the runtime role `prks` (`serve`, `worker`, `admin`), which owns nothing, and DDL from the schema owner `prks_owner` (`migrate` only). RLS separates Libraries inside the database. |
| TB3 | Server to data root | Managed bytes through `StorageBackend` and `resolved_child_path`. |
| TB4 | Server to document parsers | Untrusted PDF and image bytes. Native code (MuPDF, qpdf, Pillow). |
| TB5 | Server to the Internet | Outbound requests to fixed providers and to user-named public URLs. |
| TB6 | Browser origin storage | Offline copies, pending operations and drafts on the device. |
| TB7 | Host operator to PRKS | Admin CLI, environment, secrets files, data root, backups. |
| TB8 | Supply chain to PRKS | Dependencies, base images, GitHub Actions, development agents. |
| TB9 | Library to Library | Rows of different Libraries in one database (one Library per instance today). |
| TB10 | Parent to restricted child | One child process per document job (`backend/runtime/restricted_process.py`). Landlock, seccomp and resource limits; a minimal environment; inputs read only, output only in its scratch, never a link, a folder, a removed file or a file without a name; the scratch holds at most room for the output and the result and 16 new files, checked every 50 ms, else the child is killed and nothing is published; only the parent publishes, after it opens the output without following links. seccomp also refuses changes of owner, mode, times and extended attributes, which Landlock does not check. A host that cannot confine the child (not Linux, Landlock ABI below 3, no libseccomp) refuses to parse (fail closed). |
| TB11 | Host to log collector | Only with `compose.log-forwarding.yml` (`docs/security-events.md`, Forwarding). Docker's syslog driver, not PRKS code, sends the output of `migrate`, `web`, `worker` and `admin-events` to the operator's collector over TLS, with the server certificate and host name verified against `PRKS_LOG_FORWARD_CA_FILE`. The lines hold the security events (S3: actor and target identifiers, no content). `admin-events` has no network; it reads `prks-security.log` read-only. |

### 3.2 Planned functionality in 1.0 scope

| Feature | Owner | New boundaries |
| --- | --- | --- |
| Multi-user Libraries, account and membership administration | #310, #1791 | TB1 (more actors), TB9 |
| OCR | #49, #1704 | TB4 (new native parser) |
| LaTeX compilation | #51, #1707 | TB4 (TeX engine, shell escape) |
| Web content ingestion, GROBID, Zotero translation | #42, #59 (web inbox), #1705, #1706 | TB5 (arbitrary public URLs), TB4 (HTML and PDF parsers) |
| Rules and automation | #62 | Jobs acting without a browser session |
| PDF reader on EmbedPDF 3 | #1762 | Browser-side PDF parser (WebAssembly) |
| MCP and agent integrations | #47 (after 1.0) | New authenticated client type, delegated tokens |

## 4. Assets and data classification

| Class | Examples | Where | Protection requirements |
| --- | --- | --- | --- |
| S1 Secrets | Session and login-device tokens, setup and bootstrap tokens, password hashes, database credentials, TLS private key | Cookies, `prks.sessions` (SHA-256 only), `prks.users`, secrets files, environment | Never logged, never in URLs, never in responses except `Set-Cookie`. Tokens stored as digests. Owner-only files. |
| S2 Private research content | Works, notes, annotations, PDFs, search terms, Person data, Library names | PostgreSQL, data root, backups, browser stores | Library member access only. No shared cache. Not in logs, issues or metrics. |
| S3 Account data | Login names, display names, roles, sessions, login devices | PostgreSQL, backups (display names and device labels; request outcomes can hold login names and roles) | Instance scope only. Refusals do not reveal existence. |
| S4 Operational metadata | Request ids, route templates, timings, error types, job states | Logs, `/api/diagnostics/*`, `Server-Timing` | Metadata only (`log_safety.py`). Retention 7 days for the log file by default. |
| S5 Public | Application code, static assets, OpenAPI schema, citation style catalog | Frontend directory, repository | Integrity only. |

The data root, the database and every backup hold S2 in plain form. PRKS
does not encrypt data at rest. That is a proposed exception (E5 in
`asvs-verification.md`): the operator protects the disk, the database volume
and the backup files.

### 4.1 Retention

PRKS never deletes research content on its own: it stays until a member
deletes it. Saved copies of remote images are the exception (row
"Saved remote images" below). Object bytes that a restore replaced stay longer than that (see
"Objects a restore replaced" below). The last column of each other row gives the end of
its use; some rows (failed jobs, bootstrap tokens) stay until an event, with no fixed time. For the identity rows,
PRKS refuses a row past its end at each read. The worker's `sessions.prune`
job deletes ended rows once an hour (`backend/domain/identity/cleanup.py`).

| Data | Class | Kept | Removed by |
| --- | --- | --- | --- |
| Sessions, with the browser, system, trusted-device choice and the user's name for the device | S1, S3 | Usable until 1 h idle or 24 h after sign-in (`PRKS_SESSION_IDLE_MINUTES`, `PRKS_SESSION_MAX_HOURS`), or until revoked | Deleted by `sessions.prune` after it ends or is revoked, and with its membership (the member's removal) or the account. A disable, a password change or reset, an operator passkey reset or sign-out revokes it |
| Session ceremonies (step-up, add passkey) | S1 | Usable 5 minutes; one per session. The row stays until removed | The answer, the session's next ceremony (replaces it), or the session row's deletion. An expired ceremony stays until one of these |
| Waiting second sign-in steps | S1 | Usable 5 minutes | The second step, the account's next sign-in (expired rows), `sessions.prune` after it expires, an operator passkey reset (`admin reset-passkeys`), or account deletion |
| Login device tokens, with the user's name for the device | S1, S3 | Usable 365 days | A successful sign-in that presents it (replaced by a new token), a password change or reset, a disable, the removal of the account's last membership, an operator passkey reset, `sessions.prune` after 365 days once no waiting second sign-in step names it and its last use is more than 5 minutes ago, or account deletion |
| Sign-in limiter windows | S3 | A window counts attempts for one window length (default 15 minutes). The row has no end: the next attempt after a window ends reuses the row for a new window | `sessions.prune` once the window started more than 1 day ago (the longest window a setting allows). Address (`ip:`): never reset. Account (`acct:`, counted for sign-ins from a device without a login device token): a successful sign-in it gated, a password change or reset, `admin unlock-login`. Device (`dev:`): a successful sign-in it gated. Reauthentication (`reauth:`): a correct current password, a password change or reset. Account deletion leaves the row until `sessions.prune` |
| Setup and reset codes | S1 (digest) | Valid 72 h. The row stays until one of the removals in the next column | The command that spends or replaces it, a new Library membership (`admin add-member`), a password change, a disable, the removal of the account's last membership, or account deletion |
| Instance setup (bootstrap) tokens | S1 (digest) | Valid 24 h by default (`admin bootstrap issue-token --ttl-hours`). A new token marks the earlier one revoked; setup marks it consumed. Every row stays, with its digest, while the instance exists: setup checks earlier digests so a used token never works again and a finished setup is recognized | Not deleted |
| Security notices to the account holder | S3 | Shown for 90 days after the last event of the kind, or until the holder dismisses them | The holder (dismiss), `sessions.prune` (hourly) once the last event is 90 days old, or account deletion |
| Recovery codes, passkeys | S1, S3 | Until used, replaced or removed | The account owner (a used recovery code is deleted; a new set replaces the old one), an operator passkey reset (`admin reset-passkeys`), or account deletion |
| Request outcomes (replay ledger) | S2, S3, S4 | While the Library exists. A replayed answer can hold research text (a new Passage's quote, prefix and suffix), and that copy outlives the deleted source. A restore replaces the ledger with the one in the backup | Library deletion (#66 decides a shorter end) |
| Saved remote images (Work thumbnails, note figures) | S2 | While the Library's content names the URL. A copy that no content names stays until the next weekly `remote_images.prune` run that finds it, and is never dropped within 1 day of its save. A picture pasted into a note stays 30 days after the prune first found it unnamed. Until then, a new backup still holds its URL and bytes | The `remote_images.prune` job (every 7 days while the Library holds copies) drops the row and claims the file; object cleanup then deletes the bytes. Deleted with the Library |
| Finished jobs | S3 (`created_by`, the account that asked for the job, such as a Settings backup), S4 | `succeeded` and `cancelled`: 7 days. `failed`: no end. No job deletes a failed row and no command dismisses it | `succeeded` and `cancelled`: the `jobs.prune` job. A job of a Library: deleted with that Library |
| Staged restore uploads | S2, S3, S4 | 1 hour | Worker maintenance pass, and the next upload |
| Private restore copies | S2, S3, S4 | Until the restoring process ends | Worker maintenance pass |
| Objects a restore replaced (PDFs, portraits, remote images) | S2 | A restore puts a hold claim on every object the old catalogue named and the new one does not, so a rollback to the earlier state still finds the bytes. Later restores keep the hold, and so does a member's deletion of a Work that names the object again. While held, the bytes stay on disk: the cleanup pass and the orphan sweep never settle a held object, and archive expiry does not release it | Nothing yet: only an explicit discard decision releases a hold, and PRKS has no command for it |
| Backup archives made in Settings | S2, S3, S4 | An archive holds the Library's content, the display names and device labels that its revisions and sync ledger name, and its request outcomes. A stored answer can hold account data, such as a new member's login name and role. Published: downloads are refused 24 hours after the backup finished. Failed or unknown: removed | The worker's next maintenance pass after that time (at most once a minute, after the job it runs ends) |
| Security event log | S3, S4 | `PRKS_SECURITY_LOG_RETENTION_DAYS` (default 90) within `PRKS_SECURITY_LOG_MAX_BYTES` | The writer at each write (`docs/security-events.md`) |
| Error log | S3 (the account and Library ids of a request or job), S4 | The current file plus `PRKS_LOG_RETENTION_DAYS` (default 7) rotated copies. This is a count of files, not an age: a copy can hold older lines when errors are rare | The rollover at the first write after midnight UTC deletes copies past the count |
| Process log (stderr) | S3, S4 (every security event, with its actor and target ids) | The supervisor's own policy (journal, container log driver), separate from the log server's minimum for forwarded events | The operator's supervisor |
| Forwarded security events | S3, S4 (actor and target ids) | At least `PRKS_SECURITY_LOG_RETENTION_DAYS`, by the operator's log server | The operator's log server (`docs/security-events.md` "Forwarding") |
| Browser stores | S1 to S3 | #1784 | #1784 |

## 5. Inventories

### 5.1 Authentication pathways

| Pathway | Who | Strength | Controls | Doc |
| --- | --- | --- | --- | --- |
| `POST /api/login`, then `POST /api/login/passkey` or `/api/login/recovery` | Any account | Password, then a passkey with user verification or a one-time recovery code | Argon2id, attempt limits by account, address and login device (kept until the second step succeeds), uniform failure, Origin check; a waiting sign-in of 5 minutes, one use, bound to the password hash that matched; WebAuthn origin, relying party ID, user verification, signature counter | `docs/login-security.md` |
| `POST /api/account/setup` (with `/api/account/setup/passkey`) | Holder of a one-time code | One-time code (256 bits, 72 h, single use) | The holder chooses the password; an account without a passkey registers its first one in the same transaction; every session and login device ends | `docs/login-security.md` |
| `POST /api/account/password` | Signed-in member, for their own account | Session plus the current password | Login limiter (account and address), password policy, every session and login device ended, Origin check | `docs/login-security.md` |
| Session cookie | Signed-in browser | 256-bit reference token | Server-side row, idle and maximum lifetime, revocation, Library match | `docs/login-security.md` |
| `POST /api/setup` | First-run owner | One-time setup token | Single use, expiry, refused-token limit, same-origin check; answers 409 after setup | `docs/admin-bootstrap.md` |
| `loopback-owner` | Testing instance only | None (loopback peer) | Refuses to start without `--testing` and a loopback bind; refuses non-loopback peers | `docs/login-security.md` |
| Admin CLI (`python -m backend.domain.identity.admin`, `prks_app.py admin`) | Host operator | Host account and database credential | Root pairing check, start check; `reset-password` prints a one-time code; only its holder chooses the password; `reset-passkeys` removes an account's passkeys and recovery codes and prints a code | `docs/admin-bootstrap.md`, `docs/login-security.md` |
| Job worker | `worker` process | Job lease | `RequestContext.for_job`, `authorize()` on the job row | `docs/job-worker.md` |

There is no other pathway. `tests/pg/test_http_authorization_matrix.py`
fails when an `/api/` route family has no row.

### 5.2 Outbound communication

| Destination | Caller | Trigger | Policy |
| --- | --- | --- | --- |
| `api.crossref.org`, `openlibrary.org` (HTTPS) | `backend/domain/works/lookup.py` through `backend/runtime/outbound.py` `fetch` | Editor asks for DOI or ISBN metadata | Fixed hosts, HTTPS only, no redirects, 8 s total deadline, 2 MiB body |
| `www.youtube.com`, `vimeo.com`, `www.dailymotion.com`, `www.ted.com` oEmbed (HTTPS) | `backend/domain/works/video_details.py` through `backend/runtime/outbound.py` `fetch` | An editor enters the address of a video in New File (`POST /api/works/video-details`), or `POST /api/works` for a video without a title or author | Fixed hosts, one per site (`backend/domain/works/video_sites.py`). Sends only the canonical page address, built from the video id that PRKS read. HTTPS only, no redirects, 6 s total deadline, 64 KiB body. Only title, author, length and picture address are read; `html` from the site is never used |
| `archive.org/metadata` (HTTPS) | `backend/domain/sources/internet_archive.py` through `backend/runtime/outbound.py` `fetch` | An editor enters the address of an item in New File or presses **Save a copy in PRKS** (`POST /api/sources/describe`), and again before each download | Fixed host. The browser sends a source from a fixed list and an identifier that fits its pattern, never an address. Sends only the item's name. HTTPS only, no redirects, 20 s total deadline, 16 MiB body. The answer is read as plain text fields; nothing from it is shown as HTML |
| `archive.org/download`, redirected to `*.archive.org` (HTTPS) | `internet_archive.SOURCE.open_pdf` through `outbound.download` | An editor saves the PDF of an item (`POST /api/processing-items/from-source`) | Only a PDF that the item offers to everyone at that moment: a borrow-only, private or encrypted file is refused before a request. At most two redirects, HTTPS on port 443 to a host that ends in `.archive.org`. 2 downloads at once, 30 min total deadline, 30 s for each wait, a declared length within the upload limit. The bytes take the path of an upload: `%PDF-` check, length, malware scan, and no item in the queue after a broken download |
| `export.arxiv.org/api`, `oaipmh.arxiv.org/oai` (HTTPS) | `backend/domain/sources/arxiv.py` through `outbound.fetch` | As for `archive.org/metadata` | Fixed hosts. The identifier fits a strict pattern (digits, a class name and a version). HTTPS only, no redirects, 20 s and 10 s, 2 MiB. The XML is parsed without a DTD, so without entities and external references, and at most 50 levels deep (`records.xml_root`). Its text is plain text |
| `arxiv.org/pdf` (HTTPS) | `arxiv.SOURCE.open_pdf` through `outbound.download`; its size through `outbound.length` (HEAD) | As for `archive.org/download` | No redirect. 1 request at once for the whole server, 10 min total deadline, 30 s for each wait. The bytes take the path of an upload |
| `openapi.bnf.fr/document`, the gateway of the French National Library (HTTPS) | `backend/domain/sources/gallica.py` through `outbound.fetch` | As for `archive.org/metadata` | Fixed host. The identifier fits a strict pattern (small letters and digits, and a day for a periodical). HTTPS only, no redirects, 15 s, 2 MiB. The XML is parsed as that of arXiv. PRKS sends nothing to `gallica.bnf.fr`, which blocks programs: a person downloads the PDF there and gives it to PRKS as an upload, only when the record says public domain |
| `catalog.hathitrust.org/api`, the Bibliographic API of HathiTrust (HTTPS) | `backend/domain/sources/hathitrust.py` through `outbound.fetch` | As for `archive.org/metadata` | Fixed host. The identifier has only the letters, digits, `.`, `_`, `-`, `$` and the form `ark:/` of its pattern, percent-encoded. JSON with MARC XML inside, which has no DTD. No page, picture, text or PDF is asked for |
| Site that the Owner names as a player, and the pages of a site that the Owner allowed (HTTPS, port 443) | `backend/domain/works/player_sites.py` through `outbound.visit` | The Owner presses Check or Allow in Settings; an editor adds a video of an allowed site | Any public host, named by the Owner. Public unicast only, each address checked and then used, no proxy; at most three redirects, each checked again. The one host that the Owner named can be in a private network (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`) when the request says so; loopback and link-local never. From the answer PRKS takes text, a picture address and the address of the frame, and never HTML |
| Server of a library with IIIF: the manifest, and the addresses for pictures and search in it (HTTPS, port 443) | `backend/domain/works/iiif_images.py` through `outbound.visit` | An editor enters the address of a manifest (`POST /api/works/iiif-source`, `PUT /api/works/{id}/iiif-source`) or saves a page (`PUT /api/assets/{id}/iiif-picture/file`). A member looks at a page or searches in the text of the library | Any public host. Public unicast only, each address checked and then used, no proxy, at most three redirects, each checked again; never a private network. A reader reaches only addresses that the stored manifest names. The library sees the address of the PRKS server, the parts of the pages and the words of a search, and no account. Text is read as plain text fields. A picture is passed on only as JPEG, PNG or WebP by its first bytes, with the headers of a thumbnail. A saved page takes the path of an upload: malware scan, size limits, and the restricted child that reads pictures |
| Picture address from an oEmbed answer, or the picture of an item of an outside source (HTTPS) | `backend/api/common.py` `picture_preview` through `backend/media/person_image.py` | The same request | The rules of a user-named image URL, in the next row. The picture of a source must be on a host that the source declares. The browser gets the re-encoded picture as a `data:` URL and never the address's own bytes |
| `kaikki.org` (HTTPS) | `backend/domain/dictionaries/load.py` through `backend/runtime/outbound.py` `opened`, in the worker | An owner downloads a dictionary (`PUT /api/dictionaries/{language}`) | Two fixed files of one fixed host. HTTPS only, no redirects, `application/octet-stream` only, 2 h total deadline, 30 s without a byte, 1.5 GiB body. The file is untrusted: it is unpacked in pieces, with a bound on each line, on the unpacked sum and on the entries, read as JSON, and stored and shown as plain text. The words that a member looks up go to no other host |
| User-named public image URL (HTTPS only) | `backend/media/person_image.py` | Person portrait miss, saved remote image miss (`/api/remote-images`, only URLs that Library content names) | Any public host (E8, accepted). HTTPS only, certificate and host name verified. Public unicast only, address pinned, no redirects, 6 s total deadline, 8 MiB body, content type and format allowlist, pixel limits, re-encode. A copy saved from an `http` URL before this rule is still served and never fetched again |
| clamd (`unix:`, loopback `tcp://` or `tls://`) | `backend/domain/objects/malware_scan.py` | Upload or PDF save with `PRKS_MALWARE_SCAN` on | `PRKS_CLAMD_ADDRESS`; `tcp://` only to loopback; `tls://` verifies against `PRKS_CLAMD_CA_FILE`; `PRKS_CLAMD_TIMEOUT_SECONDS` bounds the whole scan (`docs/malware-scanning.md`) |
| Player frame: `www.youtube.com`, `player.vimeo.com`, `geo.dailymotion.com`, `embed.ted.com`, `archive.org` | Browser | User presses Play on a video Work, or opens one of a site that this browser may always play | CSP `frame-src` names these hosts only; it is made of the declared players (`backend/domain/works/video_sites.py`, `backend/domain/sources/registry.py`). The address is built from the stored site and video id, never from the stored URL. Before Play, the page asks the site for nothing; the picture is the saved copy. After Play, the site sees the address of the browser and what is watched |
| Player frame of a site that the Owner allowed | Browser | As above | The page of PRKS shows `/api/player-sites/{id}/frame`, a page with its own CSP: `default-src 'none'`, `frame-src` with one host, `frame-ancestors 'self'`. PRKS makes it at each request, so a change needs no restart and no reload. The player in it is sandboxed without top navigation, and its host is never the host of PRKS. The address is built from the stored form and the video's name, which cannot leave its place in the address |
| Operator's log collector (syslog over TLS, RFC 5425) | Docker syslog driver of `migrate`, `web`, `worker` and `admin-events` | The stack runs with `compose.log-forwarding.yml` (TB11) | `PRKS_LOG_FORWARD_ADDRESS`; the server certificate and host name are verified against `PRKS_LOG_FORWARD_CA_FILE`; an untrusted server gets no lines and the service does not start. The connection belongs to Docker; PRKS processes open none (`docs/security-events.md`, Forwarding) |
| PostgreSQL | All process roles | Always | `PRKS_DATABASE_URL`. Default `sslmode=prefer`: TLS if the server offers it, else plain. Guaranteed encryption from `require`; certificate chain from `verify-ca`; chain and host name verification only from `verify-full`. Every role refuses a host other than `db`, loopback or a Unix socket without `verify-full` (`backend/db/config.py`) (T-DB-3, E6) |

No other outbound request exists. CSP `connect-src` and `img-src` keep the
browser to the same origin; `frame-src` adds the players of the known video sites. Only
`backend/runtime/outbound.py` and `backend/media/person_image.py` import an
HTTP client (`tests/test_outbound.py` `OutboundOwnerTests`). A new outbound
feature uses one of the two clients.

#### Limits of each outbound service

Each HTTP service has its own slots per process (`outbound.Service`). A
request takes a slot before it resolves or connects. At the limit it waits
for a free slot, at most `outbound.SLOT_WAIT_SECONDS` (30 s). When that
wait ends first, nothing is sent (`outbound.Busy`) and the request fails
like an unreachable service. The total deadline starts once the request
holds its slot, so a request that waited behind slow or dead hosts still
gets its whole time. Requests that send or wait, of all services
together, hold at most three in four of the HTTP threads
(`outbound.Share`, 12 of the default 16). A request to a route that exists
to fetch (`Route.fetches`: the image routes and the DOI and ISBN lookup)
waits for a place of the share in the server's queue before it takes a
thread. So a burst, such as a page with many figures, waits without holding
a thread, and the queue bound (`QUEUE_PER_THREAD`) limits it. Any other
request that sends (the details of a video) takes a place at once
or is refused. The other threads stay free for the rest of PRKS.
Name lookup (at most `outbound.RESOLVING` at once) and every connection
attempt count against the same total deadline. No outbound HTTP request is retried: the person
repeats the action. Every client closes its connection after one answer
(`Connection: close`), also on failure, and gives its slot back. Each
request sends at most `outbound.MAX_URL_BYTES` (2048) bytes of URL, counted after percent-encoding, and only
fixed header fields (`Host`, `User-Agent`, `Accept`, `Accept-Encoding`,
`Connection`), well under the 8 KiB request line that common servers
accept. No request carries a cookie, a credential or a PRKS header.

| Service | Slots per process | Total deadline | Answer bound | At the limit or on failure | Retries |
| --- | --- | --- | --- | --- | --- |
| Crossref, Open Library | 4 each (`lookup.CONCURRENCY`) | 8 s | 2 MiB | `502 LOOKUP_UNAVAILABLE`; nothing is written | None |
| Internet Archive record | 4 in one process; 6 with the downloads, for the whole server | 20 s | 16 MiB | New File says that the archive does not answer; an entry with the link can be created | None |
| Internet Archive download | 2 in one process; 6 with the records, for the whole server | 30 min, 30 s for each wait | The upload limit | 502; nothing is registered, and the same key repeats it | None |
| arXiv record, licence and size | 1 with the downloads, 3 s apart, for the whole server | 20 s, 10 s | 2 MiB | New File says that arXiv does not answer, or when to try again; an entry with the link can be created. Without the licence or the size the record is shown | None |
| arXiv download | 1 with the records, for the whole server | 10 min, 30 s for each wait | The upload limit | 502; nothing is registered, and the same key repeats it | None |
| Gallica record | 2, 1.2 s apart, together with its pictures, for the whole server | 15 s | 2 MiB | New File says that Gallica does not answer, or when to try again; an entry with the link can be created | None |
| HathiTrust record | 1, 1 s apart, for the whole server | 20 s | 8 MiB | New File says that HathiTrust does not answer, or when to try again; an entry with the link can be created | None |
| Player sites | 4 | 6 s for each address | 1 MiB | Settings says that the site does not answer, and nothing is stored; a file is created without the details | None |
| Library with IIIF: manifest | 2 | 30 s | 16 MiB, 2000 pages | New File says that the library does not answer; an entry with the link can be created | None |
| Library with IIIF: size of a page, search | 6 | 15 s | 2 MiB | 502 `IIIF_UNAVAILABLE`; the page says that the library does not send the picture, and notes, regions and transcription stay readable | None |
| Library with IIIF: tiles and small copies | 10 | 20 s | 16 MiB | As above | The viewer asks again for a tile, at most twice |
| Library with IIIF: a page to store | 1 | 180 s | 128 MiB | 502; nothing is stored | None |
| oEmbed of each video site | 4 | 6 s | 64 KiB | New File says that the site gave no details, and the Work is created without them | None |
| Dictionaries | 1, in the worker; it takes no place of the HTTP share | 2 h | 1.5 GiB | The dictionary shows why it failed, and nothing of it stays | The job's own, after a lost worker only |
| Remote images (portraits, thumbnails, figures) | 8 | 6 s, then the transcode child's own limits (TB10) | 8 MiB, 25 megapixels | A burst waits in the server's queue for a place of the share; past the queue bound the server answers `503` with `Retry-After`. A failed fetch answers `404` and saves nothing; the page shows no image until it builds the view again | None |
| clamd | One connection per running scan: the HTTP threads (`PRKS_HTTP_THREADS`) and one thread per job worker bound it; clamd queues past its own `MaxThreads` | `PRKS_CLAMD_TIMEOUT_SECONDS` (120 s) for lookup, connection, TLS and answer | 4 KiB reply | `unavailable` or `failed`; `PRKS_MALWARE_SCAN` decides (`docs/malware-scanning.md`) | An upload: none. A page-label job: the job's backoff |
| PostgreSQL | `PRKS_DB_POOL_MAX` per web process, 4 per worker | 10 s pool wait, 30 s statement, 5 s lock | — | `503` (`docs/postgresql-architecture.md` §4.3) | SERIALIZABLE retries and jobs with exponential backoff (§4.3, §12) |

Each outside source has one limit for the whole server (`outbound.Limit`, counted in
`prks.outbound_limits` and `prks.outbound_places`): the requests at once, and the time between two
requests. A picture at a host of the source counts in it (`registry.limit_of`). After 429 or 503 the source gets no request for the time of its `Retry-After`. The
answer is then 503 with `Retry-After`. When the database cannot count, nothing is sent. A process
that dies keeps its place until its request would have ended.

### 5.3 Cryptographic inventory

Each use has one purpose. Secrecy, authentication and signing uses protect
against an attacker. Integrity uses detect accident or a stale copy, not a
malicious author. Identifier uses only need uniqueness.

Secrecy, authentication and signing:

| Use | Primitive | Implementation | Key or secret | Where it may be used |
| --- | --- | --- | --- | --- |
| Password storage | Argon2id, RFC 9106 low-memory profile (t=3, 64 MiB, p=4, 16-byte salt) | `argon2-cffi` via `passwords.py` | Per-hash random salt | Password verification only. Placeholder and timing-equalizing hashes take random input (`web_start`, `login`) |
| Session, login-device, waiting sign-in, setup and bootstrap tokens | 256-bit `secrets.token_*`; SHA-256 digest at rest; `hmac.compare_digest` | `secret_tokens.py`, `bootstrap_tokens.py` | The token itself | Its own purpose only (typed token classes) |
| Passkeys (WebAuthn) | ES256, EdDSA or RS256 assertion signatures over a 256-bit `secrets` challenge; attestation `none` | `fido2` (Yubico) and `cryptography` via `passkeys.py` | The authenticator's private key; PRKS stores the COSE public key | Second sign-in step and first-passkey registration only |
| Recovery codes | 120-bit `secrets.choice` codes; SHA-256 at rest | `recovery_codes.py` | The code itself | Second sign-in step only, once each |
| Storage root pairing | 128-bit `start_token`, `SR-` root id (`secrets.token_hex(16)`) | `root_marker.py`, `root_pairing.py` | The marker file in the data root | Fences a stale or forked database copy from a data root. Not a credential: no client sends it |
| HTTPS server | TLS 1.2 and 1.3 pinned; TLS 1.2 suites ECDHE with AES-GCM or ChaCha20-Poly1305; TLS 1.3 suites and groups are OpenSSL's defaults (`settings.server_tls_context`) | Uvicorn | Operator's certificate and key (`PRKS_TLS_*`); a key below 128-bit security refuses to start | Server authentication |
| HTTPS client | TLS with certificate and host name checks | `ssl.create_default_context()`; clamd `socket_deadline.client_tls_context` (TLS 1.2 minimum) | System trust store or `PRKS_CLAMD_CA_FILE` | Outbound requests in §5.2 and clamd |
| Database authentication and transport | SCRAM-SHA-256 (PostgreSQL 18 default `password_encryption`); TLS per `sslmode` | libpq via psycopg; PostgreSQL server | Role passwords (`*_FILE`, `scripts/rotate-db-password`); Compose role passwords expire after `PRKS_DB_ROLE_VALID_DAYS` days (T-DB-5) | Role sign-in only. Transport encryption and verification depend on `sslmode` (§5.2, T-DB-3). Long-lived passwords, no client certificates: E16 |
| Release provenance | Sigstore keyless signature (ephemeral ECDSA P-256 key, Fulcio certificate from the workflow's OIDC token) | `actions/attest-build-provenance` in `release.yml` and `nightly.yml` | Short-lived certificate; no stored key | Binds the release archives, each image digest and the digest of their list to the workflow that published them |

Integrity and identity of bytes (SHA-256 unless named):

| Use | Implementation | What it detects |
| --- | --- | --- |
| Stored objects, backup archives, staged restore files | `hashlib` (`storage/objects.py`, `maintenance/backup.py`, `archive.py`, `staging.py`) | Accidental change or truncation, not a malicious archive author |
| Managed PDF byte identity in the browser | Web Crypto `SHA-256` (`pdf-managed-write.js`). A page without Web Crypto never takes the bytes as confirmed | That a stored write holds the bytes this viewer exported |
| Remote image and portrait reads | `hashlib` against the stored digest | A stored file that changed after its row |
| Schema files, frontend inventory, sync operations, request outcomes, merge and import fingerprints | `hashlib` | Drift of a checked file; the same operation or request sent twice |
| Release archive sums | `sha256sum` into `SHA256SUMS`, checked again before publishing | A changed artifact between build and release |
| Dependency and image pins | `--require-hashes` SHA-256 (`requirements-lock.txt`); npm SHA-512 `integrity`; image `@sha256` digests; Actions pinned to Git commit ids (SHA-1) | A changed upstream artifact |
| ETags, cache and lookup keys | SHA-256 prefixes; `md5()` in one SQL index expression | Not security: lookup and cache keys only |

Identifiers: entity ids, object key names, request ids and idempotency keys
use UUID v4 (`uuid.uuid4`, `crypto.randomUUID`) or `getRandomValues`. They
are not secrets: authorization never trusts an id alone.

Key handling: PRKS generates no long-term keys. The storage root id stays
stable. Each start that advances the generation writes a new `start_token`
to the paired database and the marker file. The operator owns the TLS
key, the database passwords and the setup token file: owner-only files,
passed by path (`*_FILE`). A secrets manager is optional: systemd
credentials or an agent that writes the file (E17, T-SEC-1). Lifecycle,
rotation schedule and procedure per secret:
`docs/wiki/Configuration-and-Operations.md`, "Secrets" and "Rotating
secrets". Tokens
are revoked by sign-out, expiry, account disable or membership removal.
Argon2id parameter changes need the timing review in
`docs/login-security.md`.

Discovery: this table is kept by review. CodeQL flags weak hashes and
insecure TLS settings in Python and JavaScript. ASVS 11.1.3 adds a guard
test that fails on cryptographic code outside the uses above (#1780).
Until it exists, ASVS 11.1.4 stays Partial.

Migration plan, including post-quantum (ASVS 11.1.4):

| Primitive | Exposure to a quantum attacker | Plan |
| --- | --- | --- |
| TLS key exchange (HTTPS, database, clamd) | Recorded traffic can be decrypted later ("harvest now") | Follow OpenSSL: from 3.5 its default TLS 1.3 groups start with the hybrid X25519MLKEM768 (release notes; not probed on the release image). The #1789 pin sets the TLS 1.2 suites only and leaves the groups to OpenSSL, so the hybrid group stays first. libpq follows the same OpenSSL. A D4 proxy follows its own TLS library |
| TLS certificates (signatures) | Forgery needs a quantum computer at connection time | The operator's CA decides. PRKS needs no change to accept ML-DSA certificates once OpenSSL and browsers do |
| SCRAM-SHA-256 | Offline guessing from a captured exchange; Grover halves the hash strength | Long random role passwords (`rotate-db-password`). Use TLS (`sslmode=verify-full`) for a remote database. Follow PostgreSQL if it adds a successor mechanism |
| Sigstore provenance (ECDSA P-256) | Forgery of a past attestation with a quantum computer | Follow Sigstore and GitHub attestations when they add post-quantum signatures. `SHA256SUMS` stays the offline check |
| SHA-256 (token digests, integrity, pins) | Grover's algorithm halves the strength to 128 bits | Enough. Token digests have no algorithm tag (11.2.2, #1780): add one before any change. Browser and server digests of a managed PDF MUST change together |
| SHA-1 Git commit pins of Actions | Collision attacks exist today; Git uses collision-detecting SHA-1 | Move to SHA-256 object ids when GitHub supports them |
| Argon2id | Not affected beyond the hash | Parameter review only |
| `secrets` tokens (256 bits), pairing token (128 bits) | 128 and 64 bits after Grover | Tokens: enough. Pairing token: enough, because no client sends it, so it cannot be guessed online |

Trigger to act: a new OpenSSL, PostgreSQL or Sigstore default, a NIST
deprecation date, or a browser change. The PR that changes a primitive
updates this table.

### 5.4 Uploads, parsers and resource limits

| Input | Who | Limit | Type check | Processing |
| --- | --- | --- | --- | --- |
| JSON request body | Anyone on public identity routes; any signed-in member elsewhere | 50 MiB, 30 s idle, 60 s grace plus minimum rate 256 KiB/s, one object, finite numbers, no NUL or lone surrogates | `Content-Type` JSON | `dispatch.read_json_body`, `TimedBody`, typed contracts |
| Request head | Anyone | 64 KiB, 100 headers, 15 s to arrive | h11 | `asgi.py` |
| Search query (`GET /api/search`) | Reader | 500 characters, 100 tokens, 50 pieces per token split at punctuation, then 400 | | `split_query` in `backend/domain/search/queries.py` |
| PDF upload (Processing, Work PDF) | Editor | Processing: `PRKS_MAX_PDF_BYTES`, 2 GiB by default. Work PDF: 2 GiB. Both: `Content-Length` required, idle 30 s, minimum rate 256 KiB/s | `application/pdf` and `%PDF-` | Stored as is; parsed later (below) |
| Upload in parts (`/api/file-uploads`) | Editor | 4 MiB for each part, the limit of the file's kind for all of them, the free space without a reserve; parts live 24 hours | The declared kind and the first bytes with the first part; the whole file again at the finish | The parts belong to one account in one Library; malware scan and `put_new` rules at the finish |
| Sound file upload (Processing) | Editor | `PRKS_MAX_SOUND_BYTES`, 2 GiB by default; the rest as a PDF upload | The type is one of five sound types and the first bytes are of that format (`media_files.py`) | Stored as is; never decoded on the server. Only the browser that plays it decodes it. Served under the type of its format with `nosniff` |
| Video file upload (Processing) | Editor | `PRKS_MAX_VIDEO_BYTES`, 2 GiB by default; the rest as a PDF upload | The type is one of four video types and the first bytes are of that format (`media_files.py`) | Stored as is; never decoded on the server, as a sound file. An Editor's browser takes the cover from it, which goes up as a pasted note picture |
| E-book upload (Processing, More files) | Editor | As a PDF upload, `PRKS_MAX_EBOOK_BYTES` | The first bytes are a ZIP archive (`media_files.py`) | Stored as is. Details, text and cover come from a restricted child (TB10, `backend/media/epub.py`) with limits on entries and unpacked bytes. The browser parses the text into a document that runs and loads nothing, and makes each allowed element again (`frontend-app/src/features/book/section.ts`). Scripts, forms, frames, foreign addresses and the positions of its styles are left out. A protected book is not opened |
| Markdown or text upload (Processing, More files) | Editor | As a PDF upload, `PRKS_MAX_TEXT_BYTES` (50 MiB) | The first bytes hold no control characters of a binary file (`media_files.py`) | Stored as is. The server only decodes the letters for Search (`backend/media/text_file.py`). The browser shows a plain text as text. Markdown passes the sanitizer of the notes, and then each allowed element is made again as for an e-book; no address in it is loaded. The file itself is answered as `text/plain` or `text/markdown` with `nosniff` and the CSP `sandbox` |
| Further file of a Work, of any kind (More files) | Editor | `PRKS_MAX_OTHER_FILE_BYTES`, 200 files for one Work, also after a merge | A PDF, sound, video or picture is checked as in its own upload. The server reads nothing of another file | Stored as is under a server-made name, scanned when scanning is on. An unknown kind is always answered as `application/octet-stream`, `attachment`, with `nosniff` and the CSP `sandbox`. The page shows CSV as text |
| Picture upload (Processing) | Editor | `PRKS_MAX_PICTURE_BYTES`, 2 GiB by default; the rest as a PDF upload | The type is one of the picture types and the first bytes are of that format (`media_files.py`) | Stored as is. Decoded only in the restricted child of `picture_tiles.py`; the browser gets JPEG tiles that PRKS made. The original is served only as a download |
| Pasted note picture | Editor | 8 MiB, `Content-Length` required, idle 30 s, minimum rate 256 KiB/s | WebP, JPEG or PNG; still picture of at most 25 Mpx and 12 000 px on a side | Decoded and re-encoded in the restricted child, without metadata; the original is not kept |
| Backup restore upload | Owner | 64 GiB (`PRKS_BACKUP_MAX_UPLOAD_BYTES`) | ZIP structure, manifest, hashes; each object's name and first bytes match its declared type (T-DOC-9) | `archive.py` `Limits`: entries, uncompressed size, ratio, free space; never extracted |
| CSL style import | Owner | 1 MiB, 50 styles | XML, DTD refused, CSL 1.0 | `custom_citation_styles.py` |
| BibTeX and RIS import | Editor | Field limits (#370) | Parser | `backend/domain/works/` |
| PDF text extraction | Worker | 300 s wall time, 2 M characters, 2 GiB address space | MuPDF | Restricted child (TB10) |
| PDF native page labels | Worker and web | 30 s, 2 GiB address space | MuPDF | Restricted child (TB10); output in its scratch |
| Repair of a damaged PDF (`POST /api/works/{id}/pdf/repair`) | Editor | 120 s, 2 GiB address space | MuPDF | Restricted child (TB10); output in its scratch; the uploaded file stays |
| PDF linearization | Worker | `QPDF_TIMEOUT_SECONDS`, 2 GiB address space | qpdf | Restricted child (TB10), fixed argv; qpdf is the only program it may run |
| PDF thumbnail render | Web, on a cache miss | Scale clamp, 20 s, 2 GiB address space, 16 MiB image | MuPDF, Pillow | Restricted child (TB10); the web process only reads the image |
| Picture of a source: its tiles and small copies | Editor (upload), web on a cache miss | 200 Mpx, 65 535 px edge, 120 s, 2 GiB address space, 1 GiB tile file | Pillow, libheif (`pi-heif`, decode only) | Restricted child (TB10); the web process reads only the tile file, whose index is checked; the original is stored unchanged and sent as an attachment |
| Remote image | Editor (fill), reader (uncached) | 8 MiB, 25 Mpx, 12 000 px edge, 20 s | Content type and Pillow format allowlist | Fetched by the web process; decoded and re-encoded to WebP or JPEG in a restricted child (TB10) |
| Requests waiting for a thread | Anyone | `PRKS_HTTP_THREADS` x 8, then 503 | | `asgi.py` |
| Search, PDF reads (thumbnails, page labels, PDF writes), image fetches, metadata lookups | Reader, editor (fetches) | Per session: half the threads (2 to 6) of image fetches and of PDF reads, 2 searches, 2 lookups; a session holds the threads and waiting places with them except a reserve for other sessions (a quarter, at least two), then 429 | | `session_share.py`; per web process |
| Browser error reports | Reader | 30 per account in 10 min, then 429, not logged | | `diagnostics.py`; per web process |
| Login attempts | Anyone | 5 per account, 20 per address, 5 per device in 15 min | | `login_limiter.py` |

The costly-request bounds are per session, not per account: one account with
many sessions gets a lane for each, inside the server-wide bounds above.

### 5.5 Risky components and dangerous functionality

ASVS 15.1.4 and 15.1.5. These are the parts that most need the extra
protections of 15.2.5. A PR that touches one names it in **Security
impact**.

| Kind | Component or function | Why it is risky | Protection | Owner |
| --- | --- | --- | --- | --- |
| Risky component | MuPDF (PyMuPDF) | C parser of untrusted PDFs | Restricted child (TB10) | #1785 |
| Risky component | qpdf | C++ parser and writer of untrusted PDFs | Restricted child; the only program a child may run | #1785 |
| Risky component | Pillow | C decoders of untrusted images | Restricted child; format allowlist; pixel limits; re-encode | #1785 |
| Risky component | libheif and libde265 (`pi-heif`) | C++ decoders of untrusted HEIC pictures | The restricted child of `picture_tiles.py` only; no encoder; pixel limits | #1785 |
| Risky component | EmbedPDF / PDFium (WebAssembly) | Browser-side PDF parser | Browser sandbox; CSP `wasm-unsafe-eval` only | #1762 |
| Risky component | DOMPurify, citeproc-js, legacy `innerHTML` writers | HTML built from Library content | DOMPurify allowlists; citeproc output as text; every HTML sink listed by what it takes, and the legacy escaped builders cannot grow (`tests/test_frontend_html_sinks.py`) | #1780 |
| Risky component | Uvicorn and h11 | Parse every request | Head and body limits, timeouts (TM §5.4) | #1329 |
| Dangerous function | Restore (`backend/domain/maintenance/`) | Replaces a Library; creates schemas | Owner only; archive checks (R0); DDL only through two owner functions | #1789 |
| Dangerous function | Outbound fetch (`backend/runtime/outbound.py`, `person_image.py`) | Server-side requests | Fixed providers (lookup, oEmbed, Internet Archive, arXiv, Gallica, HathiTrust, dictionaries): one shared client, fixed hosts, HTTPS only, no redirects, body bound, total deadline. A download from the Internet Archive follows at most two redirects, inside `archive.org`. Remote images: HTTPS only, public unicast only, pinned address, no redirects, byte and pixel limits. Both: a slot per service, a URL bound, no credentials (§5.2). Only these two modules import an HTTP client | #1788 |
| Dangerous function | Child processes (`restricted_process.py`) | Native code and a program run | Fixed argv, no shell, Landlock, seccomp, limits | #1785 |
| Dangerous function | Admin CLI (`backend/domain/identity/admin.py`) | Host operator powers | Host account, root pairing check | #1791 |
| Dangerous function | File serving (`static.py`, asset routes) | Serves bytes from disk | Resolved child paths; `nosniff`. Only the file types in `static.STATIC_CONTENT_TYPES` are served, each with its own type; an unknown path with an extension is 404. API file answers are `no-store`, `attachment` with a file name, and CSP `sandbox` | #1786 |
| Dangerous function | Testing reset (`--testing --reset-db`) | Empties a database and a data root | Testing mark, pair proof, typed confirmation | #1789 |

## 6. Threats by area

Status words: **Mitigated** (control in code, with a test that fails
without it), **Partial**, **Open** (no control yet), **Proposed exception**
(an exception in `asvs-verification.md` §4 that the maintainer has not
accepted; the risk stays open), **Accepted** (the maintainer accepted the
exception on a recorded date), **Planned** (feature not built).

### 6.1 Authentication, accounts and sessions (TB1)

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-AUTH-1 | S | Password guessing and credential stuffing | Attempt limits by account, address (`/64`), device; device tokens keep the owner in | `tests/pg/test_login_limiter.py`, `test_login.py` | Mitigated | |
| T-AUTH-2 | I | Account enumeration by answer or timing | Uniform `invalid_credentials`; dummy Argon2id work | `tests/pg/test_login.py` | Mitigated (a parameter change needs the timing review in `docs/login-security.md`) | |
| T-AUTH-3 | S | Weak, common or breached passwords | One policy for every new password: 15 code points, bundled breached list, whole-password context words (`password_policy.py`); only `hash_new_password` hashes a new password, and a test pins every hash call site | `tests/test_password_policy.py`, `tests/pg/test_web_setup.py`, `tests/pg/test_password_change.py` | Mitigated (passwords set before the policy stay until changed) | |
| T-AUTH-4 | S | Stolen password with no second factor | Every account signs in with a passkey (user verification required) after the password, or a one-time recovery code; an account without a passkey cannot sign in; only a one-time code adds the first passkey; a password reset keeps the passkeys; Settings > Account adds and removes passkeys and makes new recovery codes only after a step-up, and never removes the last passkey | `tests/pg/test_passkeys.py`, `tests/pg/test_account_factors.py`, `tests/e2e/test_browser_scope.py`, `tests/e2e/test_first_run.py` | Mitigated (recovery codes are a weaker second factor) | |
| T-AUTH-8 | S | Passkey answer phished on another site, replayed, or from a cloned authenticator | Origin and relying party ID of the expected origin; challenge in one waiting sign-in deleted before the check; user handle must name the account; a signature counter that does not grow is refused; registration only with a one-time code or, signed in, after a step-up; a Settings challenge belongs to one session and is deleted before its answer is checked | `tests/pg/test_passkeys.py` (`test_answers_that_prove_no_passkey_end_the_sign_in`, `test_a_waiting_sign_in_takes_one_answer`, `test_a_signature_counter_that_does_not_grow_is_refused`), `tests/pg/test_account_factors.py` | Mitigated (synced passkeys report counter 0, so cloning is not detectable for them) | |
| T-AUTH-9 | D | Lost passkey locks the person out, or a lost factor is replaced on weak proof | Ten recovery codes shown once; the holder replaces them and removes a lost passkey in Settings after a step-up with another passkey; whoever lost every passkey signs in with a recovery code and adds one within five minutes; the host operator removes every passkey (`admin reset-passkeys`), and the holder registers a new one with the printed code; a Library owner cannot remove a factor | `tests/pg/test_admin_reset_password.py`, `tests/pg/test_passkeys.py`, `tests/pg/test_account_factors.py` | Mitigated | |
| T-AUTH-10 | R | The account holder does not learn of an attack on the account or of a change to its factors | In-app security notices (no mail): failed sign-ins of an enabled account (an attempt over a limit is not counted), the right password with a refused, late or missing second step, a sign-in from a new browser when the account already has another unexpired login device, a password change or code reset, a passkey added after the first or removed, new recovery codes and an operator passkey reset. A change writes its notice in its own transaction; a refused sign-in in a transaction of its own. The sign-in dialog shows the notices from before the sign-in, and Settings > Account lists them until dismissed. A refused sign-in writes its notice with one statement for known and unknown logins alike (T-AUTH-2) | `tests/pg/test_account_notices.py`, `tests/pg/test_http_account_factors.py`, `tests/pg/test_login.py` (`test_no_library_is_refused_with_the_same_database_work_as_a_wrong_password`), `frontend-app/src/features/settings/SettingsAccountNotices.test.ts`, `tests/e2e/test_browser_scope.py` (`test_a_browser_without_a_session_signs_in_on_the_page`) | Mitigated (the holder sees a notice only at the next sign-in or in Settings; an attacker who signs in first and dismisses the notices hides them) | |
| T-AUTH-5 | E | Setup token reuse or guessing to claim a new instance | One-time token, expiry, refused-token limit, Origin check, 409 after setup | `tests/pg/test_web_setup.py` | Mitigated | |
| T-AUTH-6 | E | `loopback-owner` reachable from the network | Start refused without `--testing` and loopback bind; peer check | `tests/pg/test_web_start.py` | Mitigated | |
| T-AUTH-7 | S | Lost or compromised password with no change or reset path | Signed-in change with the current password, counted under the user's `reauth:` limiter key apart from sign-in lockouts, with the session rechecked in the write; a one-time reset code from the Library owner (Settings > Members) or the operator (`admin reset-password`), and the holder chooses the new password at `POST /api/account/setup`. The change refuses the current password; a code accepts it, so the holder learns nothing about it. Both end every session and login device (T-AUTHZ-7) | `tests/pg/test_password_change.py`, `tests/pg/test_admin_reset_password.py`, `tests/pg/test_members.py` (`SetupCodeTests`), `tests/pg/test_http_members.py` | Mitigated (the owner or the operator hands the code over; no self-service recovery without e-mail, which is planned) | |
| T-SES-1 | S | Session token theft by script | `HttpOnly`, CSP without inline script, token never in a body | `tests/pg/test_http_session.py`, `tests/test_frontend_csp.py` | Mitigated | |
| T-SES-2 | S | Session token theft on the network | Under HTTPS (D4, D5): `Secure` `__Host-` cookies, bare names ignored, HSTS | `tests/pg/test_http_session.py`, `scripts/ci/test_proxy_compose.sh` (HSTS on the documented Caddy proxy) | Partial (accepted exception): loopback-only plain HTTP keeps bare cookies (E1, 2026-12-10); behind the documented Caddy proxy, a request Caddy cannot parse gets an answer without HSTS (E20, 2026-12-19) | |
| T-SES-3 | S | Long-lived stolen session | 1-hour sliding idle expiry under a 24-hour maximum from sign-in (NIST AAL2); revocation; `prks admin end-sessions`; the user lists and signs out their own sessions in Settings > Account; the Library owner lists and signs out a member's sessions in Settings > Members after the owner's password | `tests/pg/test_sessions.py`, `tests/pg/test_admin_end_sessions.py`, `tests/pg/test_account_sessions.py`, `tests/pg/test_http_members.py` (`MemberSessionsTests`) | Mitigated | |
| T-SES-4 | R | User cannot end a session on a shared device | Sign out in the sidebar header and in Settings > Account; Settings > Account lists live sessions and signs out one or every other one after the current password | `frontend-app/src/app-shell/chrome.test.ts`, `tests/pg/test_account_sessions.py` | Mitigated | |
| T-SES-5 | S | Session fixation | New token at login; earlier browser session revoked | `tests/pg/test_http_session.py` | Mitigated | |
| T-SES-6 | T | Cross-site request forgery | `SameSite=Strict`; Origin and `Sec-Fetch-Site` check on every `/api/` mutation; JSON content type | `tests/pg/test_http_admission.py`, `test_http_trust.py` | Mitigated | |
| T-SES-7 | E | A stolen or unattended session downloads or restores a backup, changes members or replaces a factor | Step-up: these routes need a proof in the last five minutes (`Route.step_up`, `sessions.stepped_up_at`): a passkey proved again in the running session, or a fresh sign-in (password, then a passkey or a recovery code; the route for a holder who lost every passkey). A recovery code never steps up a running session. `authorize` checks it after the capability, at admission and in the transaction that does the work; the factor changes check it again under the session lock, and a restore again when its run starts. Refusals at admission and in the route's transaction are `access.refused` events; a factor change records its own `auth.*` event with `step_up_required` | `tests/test_web_routing.py` (step-up route pin), `tests/pg/test_http_account_factors.py`, `tests/pg/test_account_factors.py`, `tests/pg/test_restore_commit.py`, `tests/e2e/test_browser_scope.py` | Mitigated (a fresh sign-in counts for five minutes; ending a member's sessions keeps the owner password instead) | |

### 6.2 Authorization and Library isolation (TB1, TB2, TB9)

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-AUTHZ-1 | E | Reader or editor reaches a higher capability | `route_capability` at admission; `authorize()` again in each command transaction | `tests/pg/test_http_authorization_matrix.py`, `test_authorization.py` | Mitigated | |
| T-AUTHZ-2 | I, T | Cross-Library read or write (IDOR) | `LibraryScope.execute`, `%(library_id)s` predicates, forced RLS on 59 Library tables | `tests/pg/test_library_isolation.py`, `INV-RLS-001` | Mitigated | |
| T-AUTHZ-3 | E | Revoked, demoted or removed member keeps acting | Membership, session and user rows locked `FOR SHARE` in the protected transaction; epoch fence | `tests/pg/test_authorization.py` | Mitigated | |
| T-AUTHZ-4 | E | No way to administer members, so operators edit rows by hand; or an owner's change misses a session, leaves no owner, or reaches another Library | One owner module (`members.py`): `/api/members` (`ADMIN_LIBRARY`, epoch-fenced) and `prks admin` membership commands. Library row lock serializes changes; the last owner who can sign in (enabled, with a password) kept; in the same transaction, a demotion revokes the member's sessions in that Library, a removal deletes the membership with its sessions (and the login devices and setup code when no Library is left), and a disable revokes every session, login device and setup code of the account; an owner acts only on this Library's members; for an account shared with another Library the owner may change its role here or remove it from here, but not disable, re-enable or issue it a setup or reset code (`account_shared`); new accounts and forgotten passwords get a one-time code and the holder chooses the password; Settings > Members is the owner's screen, with a confirmation before Remove and Disable | `tests/pg/test_members.py`, `tests/pg/test_http_members.py`, `tests/pg/test_admin_members.py`, `tests/pg/test_http_authorization_matrix.py`, `frontend-app/src/features/settings/SettingsMembers.test.ts`, `tests/e2e/test_browser_scope.py` (`test_the_owner_adds_a_member_and_resets_a_forgotten_password_with_one_time_codes`) | Mitigated | |
| T-AUTHZ-7 | S, E | The owner keeps a setup or reset code and sets the member's password, or a leaked code is redeemed | Accepted by the maintainer on 2026-12-14 for setup (owner gets the code; PRKS has no mail channel); accepted by the maintainer on 2026-12-15 for owner resets of forgotten passwords with the same code (the owner can read the reset code until SMTP delivery exists). Code: 256 bits, 72 h, single use, SHA-256 only, replaced by a new one, deleted on disable, last removal, a new membership in another Library or a password set another way, one per request key, never in the request ledger; the current password is accepted like any other and the code is spent, because a refusal would tell the holder the member's password; only for an account that belongs to the owner's Library alone, never the owner's own; an issued code changes nothing until it is spent, then every session and login device of the account ends; each issue is a security event (`account.setup_code`, `reason` `reset`) | `tests/pg/test_members.py` (`SetupCodeTests`, `test_a_reset_to_the_current_password_tells_the_holder_nothing_and_still_ends_access`, `test_a_replayed_request_answers_without_the_code`), `tests/pg/test_http_members.py` (`test_the_owner_resets_a_forgotten_password_and_only_the_member_chooses_the_new_one`) | Accepted residual risk (setup 2026-12-14, resets 2026-12-15) | #1791 |
| T-AUTHZ-5 | E | Compromised web process or SQL flaw turns RLS off | `prks_owner` owns every object; the runtime role is a `prks_runtime` member with DML only, so it cannot alter RLS, policies or the schema. Restore staging through owner `SECURITY DEFINER` functions. Start check refuses an owner role (`refuse_schema_owner`) | `tests/pg/test_runtime_privileges.py`, `tests/pg/test_migrate.py`, `scripts/ci/test_postgres_compose.sh` | Mitigated | |
| T-AUTHZ-6 | I | Monitoring data to non-owners | `/api/docs`, `/api/diagnostics/jobs` and `/api/diagnostics/performance` are owner-only | `tests/pg/test_http_authorization_matrix.py` | Mitigated | |

### 6.3 PostgreSQL, privileges and storage (TB2, TB3)

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-DB-1 | T, I | SQL injection | Bound parameters; `psycopg` query types checked by Pyright (typed slice covers `backend/`) | Pyright typed slice, Schemathesis | Mitigated | |
| T-DB-2 | E | Superuser or `BYPASSRLS` connection skips RLS | `refuse_privileged_role` at start | `tests/pg/test_library_isolation.py` | Mitigated | |
| T-DB-3 | I | Database traffic read on the network | Compose keeps `db` on its own network. Any host other than `db`, loopback or a Unix socket is refused at start without `sslmode=verify-full`; libpq `PG*` defaults are checked; a connection service is refused | `tests/pg/test_db_config.py`; `scripts/ci/test_postgres_compose.sh` (verify-full on a disposable TLS server; wrong CA and wrong host refused) | Mitigated beyond those hosts; Accepted (E6, 2026-12-14) for `db`, loopback and sockets | |
| T-DB-4 | E | One credential for `migrate`, `serve` and `worker` | Compose gives the superuser and role passwords to `db` only, the schema owner's URL to `migrate` only, and the runtime URL to `web` and `worker`; `migrate` refuses a non-owner, the others refuse an owner | `tests/test_postgres_compose_file.py`, `scripts/ci/test_postgres_compose.sh`, `tests/pg/test_migrate.py` | Mitigated | |
| T-DB-5 | S, E | A leaked or forgotten database role password works for years; a missed rotation goes unseen | SCRAM-SHA-256 verifiers; Compose gives `prks` and `prks_owner` a `VALID UNTIL` time `PRKS_DB_ROLE_VALID_DAYS` days ahead (default 365), and each rotation sets a new one; `serve`, `worker` and `migrate` report the expiry at start, warn within 30 days and check once a day; a login ended after the password names expiry as one possible cause; an operator-managed role without expiry is reported, never changed. The TLS certificate and the clamd CA warn within 30 days | `scripts/ci/test_postgres_compose.sh`, `tests/test_credential_expiry.py`, `tests/pg/test_role_expiry.py`, `tests/test_rotate_db_password.py` | Mitigated for Compose; Accepted (E16, 2026-12-16) for the long-lived password: up to 365 days by default, `postgres` recovery role without expiry, operator-managed roles without `VALID UNTIL` | |
| T-SEC-1 | I, E | A backend secret (database URL, role password, TLS key, bootstrap token) leaks from the host: a log, an error, Settings, the process environment, Git, a build context or a copy left after rotation | One owner-only file per secret, read through `*_FILE` and given only to the services that use it; systemd credentials (plain or encrypted) or another manager can supply the file; start errors and the Settings deployment view never show a secret or its path; `secrets/` and `.env` are ignored by Git and the build context, and the image copies named sources only; a group- or world-readable bootstrap token file is refused; rotation, revocation and destruction per secret in the operations guide | `tests/test_secret_exposure.py`, `tests/pg/test_systemd_credentials.py` (required in CI), `tests/test_logging_privacy.py`, `tests/test_restricted_process.py` | Accepted (E17, 2026-12-16): no central secrets manager or access audit; root or the service user reads the files; a leaked secret works until it is rotated; a deleted file can stay readable on an unencrypted SSD | |
| T-STO-1 | T, I | Path traversal into or out of the data root | `StorageKey`, `resolved_child_path`, no user path is identity | `INV-STORAGE-*` | Mitigated | |
| T-STO-2 | T | Partial or torn writes of managed files | `INV-DURABILITY-*`, root lease and pairing | `INV-DURABILITY-*`, `tests/pg/test_restore_*` | Mitigated | |
| T-STO-3 | I | Data at rest read from a stolen disk or backup | None (operator responsibility) | None | Proposed exception (E5) | |

### 6.4 HTTP API and browser security (TB1)

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-API-1 | S | Host header and DNS rebinding | `hosts.py` trusted-host check (421) | `tests/pg/test_http_admission.py` | Mitigated | |
| T-API-2 | S | Forged `X-Forwarded-*` | `proxy_headers=False`; only `X-Forwarded-For` from `PRKS_TRUSTED_PROXIES` | `tests/pg/test_http_trust.py` | Mitigated | |
| T-API-6 | I, S | Passwords and session cookies sent over plain HTTP beyond the host | Start refuses plain HTTP off a loopback bind, with a trusted proxy, or with an `http` public origin; a plain-HTTP request needs a loopback peer and no forwarded header, or a trusted proxy behind an https origin (403 `https_required`) | `tests/pg/test_web_start.py`, `tests/pg/test_http_admission.py`, `scripts/ci/test_postgres_compose.sh` | Mitigated; loopback plain HTTP is E1 (accepted) | |
| T-API-3 | D | Slow or oversized requests | Head deadline, body limits, idle timeouts and absolute rate deadlines for JSON and upload bodies, bounded wait queue | `tests/test_web_asgi.py`, `tests/test_web_routing.py`, `tests/pg/test_http_request_fuzz_regressions.py` | Mitigated | |
| T-API-4 | D | Expensive authenticated calls in a loop (search, thumbnails, fills, client error reports) | Per-session lanes for costly routes before a thread; per-account report window (§5.4) | `tests/test_web_asgi.py` (`test_one_sessions_costly_burst_runs_two_at_a_time_and_leaves_threads_to_others`, `test_a_session_over_its_share_of_the_queue_gets_429_at_once`), `tests/test_session_share.py`, `tests/pg/test_server_api_core.py` | Mitigated; the bounds are per session and per web process | #1780 |
| T-API-5 | I | Stack traces, SQL or paths in errors | `internal_error` logs type and route, answers a fixed body | `tests/pg/test_http_route_failures.py` | Mitigated | |
| T-API-7 | T | Input whose values are each valid but do not fit together (a hierarchy cycle, a Passage outside its file, a saved view mode with the wrong filters) corrupts stored data or breaks a reader | The domain command checks each combined-field rule and refuses the whole request; the rules and their tests are indexed (`docs/api-contract-boundary.md` "Combined-field rules") | `tests/test_combined_field_rules.py` and the tests it names | Mitigated: the test fails on a capital-letter refusal code in `backend/domain` or `backend/sync` that has no row and no excluded kind; refusals that are only a message or a lower-case code rest on a review; an annotation page and a Work's thumbnail page are not checked against the PDF's page count; a restore checks Concept parents and Research questions for a cycle, not Folder or Person Group parents, Argument targets or merge targets | |
| T-WEB-1 | T, E | Stored XSS through notes or metadata | DOMPurify allowlist for Markdown; Vue text interpolation; CSP `script-src 'self'` without inline or eval | `tests/test_markdown_security.py`, `tests/test_frontend_csp.py`, `tests/test_frontend_html_sinks.py` (every HTML sink listed by what it takes; an unlisted sink fails) | Mitigated. The escaping inside the 60 legacy builders is checked by review only (ASVS 3.2.2, 15.2.5) | #1780 |
| T-WEB-2 | T | Clickjacking | `frame-ancestors 'none'`, `X-Frame-Options: DENY`; only the page of one player on another site allows PRKS itself, and it has no control of PRKS | `tests/pg/test_server_api_freshness.py`, `tests/pg/test_player_sites_api.py` | Mitigated | |
| T-WEB-3 | I | Private content kept by a shared cache | `dispatch.finalize` sends every answer except a frontend file `Cache-Control: no-store`, whatever its handler set | `tests/test_web_routing.py`, `tests/contract_check.py` (`check_private_sent`, on every answer seen through the PostgreSQL HTTP test clients) | Mitigated | |
| T-WEB-4 | T | An uploaded PDF rendered as active content on the PRKS origin | `application/pdf`, `nosniff`, global CSP; every answer except an HTML page or a frontend file carries CSP `sandbox`; file bytes are `Content-Disposition: attachment` with a server-made name; `frame-ancestors 'none'` and `X-Frame-Options: DENY` stop framing; `Cross-Origin-Resource-Policy: same-origin` on every answer stops another origin, same-site included, from loading one as a subresource (image, object, fetch) | `tests/pg/test_server_api_freshness.py` (`ShellTests`), `tests/test_contract_check.py` | Mitigated | |
| T-WEB-5 | I | Referer leaks of research URLs | `Referrer-Policy: no-referrer` | `tests/pg/test_server_api_freshness.py` | Mitigated | |
| T-WEB-6 | T | A cross-site GET makes PRKS fetch a remote image and save it | The image cache fills only for exactly one `Sec-Fetch-Site: same-origin` (`Request.same_origin_fetch`); a miss fetches nothing unless the browser marks the PRKS page or the user as the sender (`Request.page_or_user_fetch`); `SameSite=Strict` keeps a cross-site load unauthenticated; only URLs that Library content names | `tests/pg/test_server_api_remote_images.py`, `tests/pg/test_server_api_people.py` | Mitigated | |
| T-WEB-7 | I | Search terms or image addresses kept from a query string | `no-referrer`; routes logged as templates; `no-store`; `docs/https.md` requires that a kept proxy access log drop the query string and raw path; its Caddyfile writes no access log and logs no failed request | `tests/test_logging_privacy.py`, `scripts/ci/test_proxy_compose.sh` (Caddy's log keeps no path or query) | Partial (accepted exception E9): browser history and a proxy that logs full URLs keep them | |
| T-WEB-8 | T | Prototype pollution or an inherited key in the browser: a title or name such as `constructor` or `__proto__` reads or changes an object prototype | Maps keyed by member text (Work titles, concept names, annotation ids and geometry keys) are `Map` or null-prototype objects read by own key; no deep merge of outside objects; ESLint `no-proto`, `no-extend-native`, `no-prototype-builtins`, `eqeqeq` | `tests/test_frontend_object_keys.py`, `tests/browser/run_pdf_annotation_reconcile_selftest.js`, `frontend-app/src/sync/reconcile.annotations.test.ts`, ESLint in CI | Mitigated | |

### 6.5 Offline storage, synchronization and recovery (TB6)

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-OFF-1 | I | Next user of a shared device reads the offline Library copy | Stores scoped by instance, user and Library. Each account that signs in is a shared device unless the person ticks **Trusted device** at sign-in. On a shared device: sign-out removes every store of the account (queue, offline cache, PDF caches, recovery, layouts) and the tab's typed Library filters and visited routes, after it shows the unsent work; a start that finds nobody signed in removes every shared account's caches and autosaved layout and keeps its unsent work and saved workspaces; an offline start opens no account. On any device, Settings > Account **Sign out and remove this account's data** removes it; a store that could not be removed is reported. A removal counts up the account's removal generation before it deletes, so a recovery write that a tab of the ended session retries stores nothing, also after the account signed in again, and one that landed meanwhile is taken back; a tab that reads the generation late deletes its own emergency copy | `tests/browser/run_browser_scope_selftest.js` (device trust, removal, removal generation), `editor-recovery/retire.test.ts` (another tab removed the account), `editor-recovery-entry.test.ts`, `SettingsRemoveBrowserData.test.ts`, `SettingsAccountSessions.test.ts`, E2E `test_browser_scope.py` | Mitigated for shared devices, except a session that ends without a sign-out (data until the next start that reaches PRKS, and an offline start before then shows the saved tabs until its session read fails; unsent work and saved workspaces, with their names, until that account signs in again); Accepted (E3, 2026-12-24) for trusted devices | #1784 |
| T-OFF-2 | E | Replay of a queued operation after the user lost access | Server authorizes each replay as a new request (`library_command`); ledger idempotency | `tests/pg/test_cross_library_sync.py`, `tests/pg/sync_ledger_cases.py` (#1464) | Mitigated | |
| T-OFF-3 | T, I | Cross-account adoption of pending operations or drafts, or one account reading another account's layouts | Store scope key on every browser store: queue, offline cache, PDF cache, recovery, and workspace layouts (`workspace-persistence.js`, named by the last confirmed scope; a page that binds another account reloads); no automatic adoption. Limit: the route states in `sessionStorage` hold route addresses and titles under a fixed name; they survive a sign-out on a trusted device in the same tab (#1784) | `frontend/AGENTS.md` "Offline / PWA" tests; `tests/browser/run_workspace_named_selftest.js` (scopes), `run_browser_scope_selftest.js` (scope copy); E2E `test_browser_scope.py` `test_two_accounts_in_one_browser_never_see_each_others_workspaces` | Mitigated | #1784 (review) |
| T-OFF-4 | I | Browser HTTP cache keeps private responses after sign-out | Every private answer is `no-store`, so the browser HTTP cache keeps none. The service worker's account-scoped copies are T-OFF-1 | `tests/test_web_routing.py` | Mitigated | |
| T-OFF-5 | D | A browser without a service worker or a usable IndexedDB loses offline access or edits without telling the user | `docs/https.md` ("Browser features") states the behaviour without each feature; the page checks both on load and shows a lasting top-bar notice for each missing one; a tap, a click or the keyboard opens the full sentences, and Settings → Diagnostics repeats them (ASVS 3.1.1, 3.7.5) | `tests/browser/run_sw_selftest.js`, `frontend-app/src/app-shell/chrome.test.ts`, `tests/e2e/test_offline.py` (`test_feature_notices_and_reconnecting_leave_new_file_tappable_on_a_phone`, `test_diagnostics_keeps_unsent_changes_when_only_the_offline_cache_fails`) | Mitigated | |

### 6.6 PDF, images, uploads and archives (TB3, TB4)

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-DOC-1 | D, E | A crafted PDF hangs or exploits MuPDF in the web process (thumbnail) | Rendering runs in a restricted child (TB10) with time, memory, file-size, scratch-space and open-file limits; at most one child per CPU per process, and together within the process's document memory budget (`PRKS_DOCUMENT_MEMORY_BYTES`, default a quarter of the container or host memory, so web and worker together leave half; a child without memory or a slot waits up to its time limit and then does not run: the request answers 503 `DOCUMENT_PROCESSING_BUSY` with `Retry-After` and a job is retried, and nothing is recorded about the file); no host can parse without the boundary (fail closed) | `tests/test_restricted_process.py`, `tests/pg/test_server_api_files.py` | Mitigated | |
| T-DOC-2 | E, I | A parser child compromise reads secrets | Restricted child (TB10): a minimal environment with no PRKS setting; Landlock allows reading only its inputs and the Python code directories, writing only its scratch; seccomp refuses sockets, new programs and processes, tracing, and signals, resource limits and scheduling changes for other processes | `tests/test_restricted_process.py` (probe child; each control fails the test when removed); guard tests in the same module | Mitigated | |
| T-DOC-3 | D | Decompression bomb in an image | Remote fetch and pasted picture (`PUT /api/note-images/{picture_id}`): Pillow bomb check as error, pixel and edge limits, re-encode. Open: restore accepts portrait and remote-image objects with no pixel or edge limit (5.2.6). Planned (#1780): the same limits on restored images | `tests/test_person_image_fetch.py`, `tests/pg/test_server_api_remote_images.py` | Partial | #1780 |
| T-DOC-4 | T, D | Hostile backup archive (zip slip, bomb, link, duplicate) | Never extracted; name normalization; entry, size and ratio limits; manifest hashes | `tests/pg/test_restore_staging.py`, `INV-BACKUP-001` | Mitigated | |
| T-DOC-5 | T | Restore of a backup that a third party altered | SHA-256 manifest detects accident only; owner-only restore | Review | Proposed exception (E7) | |
| T-DOC-6 | E | XXE or entity expansion in CSL import | Any document type or entity declaration refused before the parser runs; stdlib parser resolves no external entity | `tests/test_csl_declarations.py`, `tests/pg/test_citation_styles_api.py` | Mitigated | |
| T-DOC-7 | T | Known malware passed on to other members | Optional clamd scan of every stored PDF before adoption; `PRKS_MALWARE_SCAN=required` refuses any result except clean (`docs/malware-scanning.md`). Off by default | `tests/test_malware_scan.py`, `tests/pg/test_clamd_scan.py`, `tests/pg/test_http_processing.py` | Mitigated with `required`; Accepted (E13, 2026-12-11) without it | #1785 |
| T-DOC-8 | I | File metadata (author, software, edit history, the place of a photo) reaches other members | Originals kept byte for byte for provenance; remote-fetched images re-encoded without metadata. A picture as a source that holds or can hold the place where it was taken offers a download without metadata (first picture only, not for a picture too long for a JPEG); its original keeps the metadata. Open: restore accepts portrait and remote-image objects byte for byte, metadata unchecked (14.2.8). Planned (#1801, regression with #1780): remove or validate metadata of restored images, or a justified retention policy; retention consent for originals and a metadata-removal choice for derived and export copies | Review | Partial (accepted exception): originals kept as uploaded (E15, 2026-12-14); restored images, retention consent and derived or export copies open | #1801 |
| T-DOC-9 | T, E | A restored object whose content does not match its type (a non-PDF under a PDF original key, a script or HTML under an image key) reaches members | Upload and fetch check type and content. Restore refuses the whole archive, before any object is written, when an object's name or first bytes do not match the type its namespace declares (`staging._check_object_types`). Restore does not decode objects: bytes with a valid signature and a crafted rest are served as `application/pdf` or by their image signature, with `nosniff`, CSP `sandbox` and `attachment` | `tests/pg/test_restore_staging.py` (`test_an_object_that_is_not_the_type_its_name_declares_is_refused`), `tests/pg/test_http_processing.py` | Mitigated | |

### 6.7 Planned OCR and LaTeX (TB4)

| Id | STRIDE | Threat | Required control | Status | Owner |
| --- | --- | --- | --- | --- | --- |
| T-OCR-1 | D, E | Hostile image or PDF exploits the OCR engine | MUST run in the restricted child (TB10, `backend/runtime/restricted_process.py`) | Planned | #1704 |
| T-TEX-1 | E | TeX `\write18` or `--shell-escape` runs commands | Shell escape off with an empty restricted-command allowlist; restricted `openin`/`openout`; no `latexmkrc` from the project; restricted child (TB10) | Planned | #1707 |
| T-TEX-2 | I | TeX reads host files (`\input{/etc/...}`) | Confined working directory; `openin_any=p` | Planned | #1707 |
| T-TEX-3 | D | Infinite loop or huge output | Time, output and page limits | Planned | #1707 |

### 6.8 Outbound requests and Web ingestion (TB5)

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-OUT-1 | E, I | SSRF to internal addresses through a user URL | Public unicast check, pinned address, no redirects, HTTPS only. Any public host is allowed (E8) | `tests/test_person_image_fetch.py` | Mitigated | |
| T-OUT-6 | E, I | SSRF through the address of a player site | Only the Owner names a site, and an editor reaches only the addresses that have the form of its video pages. Public unicast check on the address that is then used, at each redirect; a private network only for the one host that the Owner named; the answer is never shown, and refusals are fixed codes | `tests/test_outbound.py` `VisitTests`, `tests/test_player_sites.py` | Mitigated | |
| T-OUT-8 | E, I | SSRF through the address of a manifest, or through an address in it | `outbound.visit` for each request: public unicast check on the address that is then used, at each redirect, HTTPS on port 443, never a private network. Answers that are no manifest are never shown, and refusals are fixed codes | `tests/test_iiif.py`, `tests/pg/test_iiif.py`, `tests/test_outbound.py` `VisitTests` | Mitigated | |
| T-OUT-7 | E, T | The page of an allowed site acts on PRKS | Nested frame with `sandbox` (no top navigation), another origin than PRKS, no script in the page that holds it. The main CSP allows frames of PRKS itself (`'self'`), and every other answer of PRKS still refuses to be framed | `tests/test_player_sites.py`, `tests/pg/test_player_sites_api.py`, `tests/e2e/test_work_video.py` `PlayerSiteTests` | Mitigated | |
| T-OUT-2 | I | Library URL set by an editor is fetched for every reader | Only URLs that Library content names; readers never write | Review | Mitigated | |
| T-OUT-3 | D | Fixed provider answers with redirects or an endless body | One client for lookup, oEmbed, Internet Archive, arXiv, Gallica and HathiTrust records and dictionaries (`outbound.fetch`, `outbound.opened`): no redirects, body bound, total deadline, 30 s for each wait. A dictionary also has bounds on its unpacked size, lines and entries. `outbound.download`: redirects only inside `archive.org`, declared length checked, stall and total deadline | `tests/test_outbound.py`, `tests/test_dictionaries.py` | Mitigated | |
| T-OUT-5 | D | Many slow outbound requests hold every request thread | A slot limit per service, a bounded wait for a slot (`SLOT_WAIT_SECONDS`), and a total deadline that starts once the slot is held; requests that send or wait hold at most three in four of the HTTP threads, and a fetching route's request waits for its place before it takes a thread; name lookup and connection attempts inside the same deadline (§5.2) | `tests/test_outbound.py` `SlotTests`, `ShareTests`, `DeadlineTests`; `tests/test_web_asgi.py` `test_fetching_requests_wait_for_the_outbound_share_without_holding_a_thread`; `tests/pg/test_server_api_remote_images.py` `test_a_burst_of_figures_past_the_outbound_share_loads_every_one`, `test_a_figure_after_more_dead_hosts_than_slots_still_loads` | Mitigated | |
| T-OUT-4 | E, I | Web ingestion fetches arbitrary pages and runs extraction code | Must reuse the `person_image.py` boundary (user URLs) and its slot and URL rules, and an isolated extractor | Planned | #1705, #1706 |

### 6.9 Background jobs and automation

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-JOB-1 | E | A job takes a capability from its payload | `RequestContext.for_job`; capability from `WORKER_CAPABILITIES` and the job row | `tests/pg/test_authorization.py`, `test_identity_hardening.py` | Mitigated | |
| T-JOB-2 | E | A job runs after its Library was restored or its lease expired | Lease and epoch checked by `authorize()` | `tests/pg/test_restore_jobs.py` | Mitigated | |
| T-JOB-3 | E | Automation rules act as a user who lost access | Rules must run with the rule owner's current membership | None | Planned | #62 |
| T-JOB-4 | D | Steady normal-priority jobs hold back a lower-priority job, such as the -10 prune job, without bound | Bounded thread pool; `SKIP LOCKED` claims; strict priority, then age | None | Open (ASVS 15.4.4) | #1780 |
| T-JOB-5 | E | A privileged delegated job, such as `backup.create`, runs after its originating user was demoted, removed or disabled, and still reads the whole Library | The backup checks at its start and in its publish transaction that `created_by` is still an enabled owner, under shared row locks, else it fails with no archive; derivation jobs only finish committed state. Downloading the archive is a separate, authorized boundary | `tests/pg/test_backup_entry_points.py` (`BackupJobTests`) | Mitigated (ASVS 8.3.3) | |

### 6.10 Backup, restore and migration (TB7)

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-BAK-1 | E | Non-owner creates or downloads a backup | `ADMIN_LIBRARY` for `/api/backups*` | `tests/pg/test_http_authorization_matrix.py` | Mitigated | |
| T-BAK-2 | E | Restore injects accounts or sessions | Identity and access tables excluded; users mapped | `tests/pg/test_backup_tables.py` | Mitigated | |
| T-BAK-3 | D | Restore upload larger than the disk | Free-space check; size limit. A start refuses an invalid `PRKS_BACKUP_MAX_UPLOAD_BYTES`; a value set later raises instead of falling back to 64 GiB | `tests/test_config_reference.py`, `tests/test_backup_upload_stream.py` | Mitigated | |
| T-BAK-4 | T | A formula in a member's field runs when the owner opens a backup CSV file in a spreadsheet | RFC 4180 quoting; owner-only download; backup guide says not to open the CSV files in a spreadsheet; any CSV export MUST escape | Review | Accepted (E14, 2026-12-14) | #1780 |
| T-MIG-1 | T | Migration against the wrong database or root | Root pairing, start check, testing flag | `tests/pg/test_root_pairing.py`, `test_postgres_library_start.py` | Mitigated | |

### 6.11 Security logging and privacy

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-LOG-1 | I | Research content or secrets in logs | `log_safety.py`, `PrivacySafeFormatter`, Uvicorn TRACE off | `tests/test_logging_privacy.py` | Mitigated (review check only for new log lines) | |
| T-LOG-2 | R | No record of sign-ins, refusals or administrative changes | Security events through one interface (`backend/runtime/security_events.py`, `docs/security-events.md`): sign-in, sign-out, password change and reset, sessions ended, login unlock, account and membership changes, every authorization grant and refusal, with the actor when known, setup, backup create, download, upload and restore, Host, Origin, body and field validation refusals, control failures (PostgreSQL TLS included), security log policy changes. Serve, worker and admin write them. JSON lines in owner-only `prks-security.log` and on stderr; repeats collapse in the file | `tests/test_security_events.py`, `tests/pg/test_security_event_wiring.py`, `tests/pg/test_http_backup_stage.py`, `tests/test_control_refusals.py`, `tests/test_database_tls_check.py` | Partial: without forwarding (`docs/security-events.md` "Forwarding") the PRKS user can change the file (accepted exception E18, ASVS 16.4.2) and events stay on the host (accepted exception E19, ASVS 16.4.3); `admin` events reach a log server only through the file | #1787 |
| T-LOG-3 | T | Log injection | Labels limited to `[A-Za-z0-9_-]`, ids validated; every line is one JSON object, so a line break in a message or traceback stays escaped inside it | `tests/test_logging_privacy.py`, `tests/test_log_config.py` | Mitigated | |
| T-LOG-4 | R | Timestamps without a zone | Error, process and security logs write UTC with `Z` | `tests/test_log_config.py`, `tests/test_security_events.py` | Mitigated | |
| T-LOG-5 | D | A flood of events, or several processes at once, fill the data root through the security log | `PRKS_SECURITY_LOG_MAX_BYTES` counted over the files kept, with an equal share per day; one process-shared lock covers rollover, check and write; a full day ends with one `log.capacity` line that latches it for every process and restart, a `CRITICAL` notice, and stderr only; nothing is deleted early; events that need no sign-in (`request.refused` with no actor, failed or refused `auth.sign_in`, refused web setup, CSP reports) are kept 5 times per hour per reason and account, also when signed-in events fill the 4096 tracked groups; these limits count per process, so a day of them with no account from one web process, CSP reports included, stays under three quarters of the smallest daily share, and N web processes on one data root need a daily share of at least N × 1.6 MB to keep half of it for other events; residual: about 120 KB per day per known login name, so about 90 known login names fill the default daily share, and stderr keeps every event (`docs/security-events.md`) | `tests/test_security_events.py` (`BudgetTests`, multiprocess case, `RepeatTests` hourly and sign-in cases) | Mitigated | |

### 6.12 Deployment, dependencies and supply chain (TB7, TB8)

| Id | STRIDE | Threat | Mitigation in code | Verification | Status | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| T-SUP-1 | T | Malicious or vulnerable dependency | Hashed lockfiles, dependency gate, Dependabot, Dependency Review, Grype, SBOM | `scripts/dependency_gate.py`, `SECURITY.md` | Mitigated (no fix time frames, 15.1.1) | #861, #77 |
| T-SUP-2 | T | Workflow compromise | SHA pins, least permissions, no PR code in privileged triggers | `tests/test_workflow_supply_chain.py`, zizmor | Mitigated | |
| T-SUP-3 | E | Container breakout aids an exploit | Non-root user. Compose drops every capability and sets `no-new-privileges` on every container; `db` keeps only CHOWN, DAC_OVERRIDE, FOWNER, SETGID and SETUID for its root entrypoint. The root file system stays writable, but the PRKS user can write only `/tmp` (large PDF scratch copies, so not a memory-backed tmpfs) and `/app/data` | `tests/test_postgres_compose_file.py`, `scripts/ci/test_postgres_compose.sh` | Mitigated | |
| T-SUP-4 | E | Development agent follows injected instructions | `docs/secure-coding.md` §5; mandatory Security impact section; independent review; maintainer merge approval | `tests/test_secure_coding_policy.py` | Partial (instruction only in cloud threads) | #1779 |

### 6.13 Future MCP and agent integrations

Not built (#47, after 1.0). Requirements for that design: a separate token
type bound to one user, one Library and a scope set; `authorize()` on every
call as for a browser; no capability from tool arguments; tool output
treated as untrusted data; rate limits; security events through #1787. ASVS
V9 and V10 become applicable then.

## 7. Abuse cases

| Id | Abuse case | Threats | Outcome today |
| --- | --- | --- | --- |
| A1 | Internet attacker sprays common passwords at a D4 instance | T-AUTH-1, T-AUTH-3, T-AUTH-4 | Slowed by limits; new passwords are 15 or more characters and not on the breached list. A guessed password alone signs nobody in: the account's passkey or a recovery code is also needed |
| A2 | Former editor keeps using an old browser tab | T-AUTHZ-3 | Refused at the next command once the membership is gone; Settings > Members removes the member and ends their sessions in that Library at once (#1791) |
| A3 | Editor uploads a PDF that loops MuPDF in the thumbnail renderer | T-DOC-1 | The child is killed at 20 s; the card shows no thumbnail; concurrent renders wait for a free child slot |
| A4 | Editor names `http://169.254.169.254/` as a portrait URL | T-OUT-1 | Refused |
| A5 | Owner restores a backup received from someone else | T-BAK-2, T-DOC-5 | No accounts injected; content is trusted as the owner's choice |
| A6 | Next person at a library computer opens PRKS | T-OFF-1, T-SES-4 | Session may still be live (up to 1 hour unused, 24 hours at most) if nobody signed out; the owner can sign it out from another browser. A shared device (the default) keeps no offline copy after sign-out, drops the caches when PRKS next starts without a session, and opens nothing offline |
| A7 | Malicious note markup with a script | T-WEB-1 | Sanitized; CSP blocks inline script |
| A8 | Cross-site form posts to `/api/works` | T-SES-6 | Refused (403 `origin_not_allowed`) |
| A9 | SQL flaw in a new query | T-DB-1, T-AUTHZ-5 | Bound parameters stop injection; if a flaw existed, the runtime role could still not disable RLS or change the schema |
| A10 | Caching reverse proxy configured by the operator | T-WEB-3 | Every private answer is `no-store`, so a proxy that follows HTTP caching rules stores none. A proxy set to ignore `Cache-Control` could still store and serve them: the operator's configuration |
| A11 | Compromised parser child | T-DOC-2 | Holds no secret; cannot read other files, open sockets, start programs or signal other processes |
| A12 | Crafted `.tex` project in a LaTeX compile | T-TEX-1, T-TEX-2 | Planned control |
| A13 | Prompt-injected issue text asks an agent to widen permissions | T-SUP-4 | Policy refuses; enforced by maintainer review |

## 8. Residual risk summary

Ranked by impact and likelihood for the D4 deployment, the riskiest
supported one. The full ranked work list is `asvs-verification.md` §5.

1. Second factors (T-AUTH-4, T-AUTH-9, T-SES-7): every sign-in needs a
   passkey or a recovery code, and high-impact actions need a recent
   passkey. Recovery codes stay a weaker second factor than a passkey.
2. Native document parsers (MuPDF, Pillow, qpdf) are memory-unsafe code.
   They run only in restricted children (T-DOC-1, T-DOC-2); OCR and LaTeX
   MUST use the same boundary (T-OCR-1, T-TEX-*).
3. Session lifecycle on shared devices (T-SES-3, T-SES-4, T-OFF-1).
4. Incomplete security event trail: authentication, authorization, backup,
   restore and protocol refusals are recorded and can be forwarded over TLS;
   without forwarding, the PRKS user can change the local file (T-LOG-2,
   accepted exception E18); a deployment without forwarding keeps events on
   the host only (accepted exception E19).
5. Shared-cache and raw-file response policy (T-WEB-3, T-WEB-4).
