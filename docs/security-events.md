# Security events

PRKS records security events through one interface,
`backend/runtime/security_events.py`. This page is the inventory of PRKS
logs and the contract for security events (ASVS 16.1.1).

## Log stores

| Store | Written by | Content | Where | Access | Retention |
| --- | --- | --- | --- | --- | --- |
| Security events | `serve`, `worker`, `admin`, `migrate`, `storage` | One JSON line per event (below) | stderr, and `<data root>/prks-security.log` once the process has proven the root belongs to its database (`migrate` and `storage`: stderr only) | File mode 0600, owned by the PRKS user; a regular file with one name | One file per UTC day; `PRKS_SECURITY_LOG_RETENTION_DAYS` copies (default 90, 1 to 3650), all within `PRKS_SECURITY_LOG_MAX_BYTES` (below) |
| Error log | `serve` | Metadata-only operational lines (below) from `ERROR` up (`PRKS_LOG_FILE_LEVEL`) | `PRKS_LOG_FILE`, default `<data root>/prks-errors.log` | File mode 0600 | One file per day; `PRKS_LOG_RETENTION_DAYS` copies (default 7) |
| Process log | every role | Metadata-only operational lines (below) from `PRKS_LOG_LEVEL` up, and every security event | stderr | The operator's process supervisor | The supervisor's |
| Diagnostics | `serve` | Aggregate request timings (Settings, Diagnostics) | Memory only | Library owner | Until restart or reset |

Times are UTC, with milliseconds and `Z`.

None of these stores holds research content, request bodies, query
strings, titles, names, login names, file names, paths, URLs, headers,
client addresses, passwords, tokens or exception text
(`backend/AGENTS.md`, "Logging privacy").

## Event format

```json
{"time":"2026-12-14T08:30:01.234Z","event":"auth.sign_in","outcome":"success","process":"web","actor":"U-1A2B","library":"LIB-3C4D","request_id":"5e6f7a8b9c0d"}
```

| Field | Always | Meaning |
| --- | --- | --- |
| `time` | yes | UTC, milliseconds |
| `event` | yes | One name from the table below |
| `outcome` | yes | `success`; `failure` (attempted, did not succeed); `refused` (a control refused it before it ran) |
| `process` | yes | `web`, `worker`, `admin`, `migrate` or `storage` |
| `reason` | no | A fixed code, such as `invalid_credentials` or `forbidden` |
| `actor` | no | The account id that acted, or that a sign-in named (also when it was throttled). Absent for an unknown login name; for a sign-in with a login name or password that is not well formed, which PRKS refuses before any account lookup or attempt limit; for a database failure before the account was known; and for operator commands |
| `target` | no | The account id an operator or owner command acted on, or the passkey id of a passkey change. Absent for `end-sessions --all` |
| `library` | no | The Library id of the session |
| `request_id` | no | The HTTP request id; the same id is in the process log and in error answers |
| `repeated` | no | Only in the file: the number of events with the same `event`, `outcome`, `reason`, `actor`, `target` and `library` that the file left out (below). `time` is the latest of them |
| `since` | no | With `repeated`: the earliest time of the events left out. It is never after `time` |

Every free value passes the `[A-Za-z0-9_-]` filter of `log_safety.py`.
A value that fails it is written as `invalid` (ids) or left out
(`reason`), so a field cannot break the line or add a field.

## Operational line format

The error log and the process log write one JSON object per line, with
the same field names as the security events, so a log processor can join
them on `request_id`, `actor` and `library`:

```json
{"time":"2026-12-14T08:30:01.234Z","level":"ERROR","logger":"prks.server","process":"web","request_id":"5e6f7a8b9c0d","actor":"U-1A2B","library":"LIB-3C4D","message":"unhandled_api_error method=GET route=/api/positions request_id=5e6f7a8b9c0d error_type=UnmappedDatabaseError"}
```

| Field | Always | Meaning |
| --- | --- | --- |
| `time` | yes | UTC, milliseconds |
| `level` | yes | `DEBUG`, `INFO`, `WARNING`, `ERROR` or `CRITICAL` |
| `logger` | yes | The module logger, such as `prks.jobs` |
| `process` | yes | As in an event; `unknown` before the process names itself |
| `request_id` | no | The HTTP request the line belongs to |
| `actor` | no | The account id of the request, once an authorization named it, or of the job that runs or that the worker records or gives back (the account whose request queued it) |
| `library` | no | The Library id of that request or job |
| `message` | yes | A fixed event name, then metadata-only `key=value` pairs |
| `exception` | no | Exception class and code locations, never the exception text |

A line written before authorization, or by a job no account queued, has no
`actor`. A line ends only at its newline: a message or traceback with a
line break is escaped inside the JSON string.

## Events

| Event | Recorded by | Outcomes and reasons |
| --- | --- | --- |
| `auth.sign_in` | `login.login` (password step), `login.finish` (`POST /api/login/passkey`, `/api/login/recovery`) | `success` only at the second step, with `reason` `passkey` or `recovery_code`; a right password records nothing until then; `failure` with the login outcome (`invalid_credentials`, `stored_hash_invalid`, `no_library`, `passkey_missing`, `sign_in_expired`, `passkey_refused`, `recovery_code_invalid`, `device_replaced`, `unavailable`); `refused` with `throttled_acct`, `throttled_ip` or `throttled_dev` |
| `auth.sign_out` | `POST /api/logout` | `success` when a live session ended; `failure` with `unavailable` and no `actor` when the database call failed. Signing out of an expired or disabled account's session revokes it and records nothing |
| `auth.password_change` | `credentials.change_password` | `success`; `failure` (`current_password_invalid`, `not_authenticated`, `password_changed`, `unavailable`); `refused` (the policy code, or `too_many_attempts`) |
| `auth.sessions_end` | `credentials.end_own_sessions`, `credentials.end_member_sessions`, `admin end-sessions` | `success` (`one_account` with `target`, `member` with `target` and `library`, or `all_accounts` for the operator command); `failure` (`no_account`, `unavailable`, or the web outcome, such as `not_found` for an id that is no member of the Library, `session_not_found`, and `membership_changed` when the member kept signing in); `refused` (`too_many_attempts`) |
| `auth.login_unlock` | `admin unlock-login` | `success` (`cleared` or `not_set`) with `target`; `failure` (`no_account`, `unavailable`) |
| `auth.password_setup` | `setup_codes.set_password` (`POST /api/account/setup`); `setup_codes.passkey_options` (`POST /api/account/setup/passkey`) records only `refused` | `success` with the account as `actor`, and `reason` `passkey_added` when the spend registered the first passkey; `refused` with the policy code (the code still works); `failure` with `setup_code_invalid` or `unavailable`, or with `passkey_required` (an account without a passkey sent none) or `passkey_refused` (the registration was refused); after either of these two the code still works |
| `auth.step_up` | `account_factors.step_up` (`POST /api/account/step-up`) | `success`; `failure` (`ceremony_expired`, `passkey_refused`, `not_authenticated`, `unavailable`) |
| `auth.passkey_add` | `account_factors.add_passkey` (`POST /api/account/passkeys`) | `success` with the new passkey's id as `target`; `refused` (`step_up_required`, `too_many_passkeys`); `failure` (`ceremony_expired`, `passkey_refused`, `invalid_name`, `not_authenticated`, `unavailable`) |
| `auth.passkey_remove` | `account_factors.remove_passkey` (`DELETE /api/account/passkeys/:id`) | `success` with the passkey's id as `target`; `refused` (`step_up_required`, `last_passkey`); `failure` (`not_found`, `not_authenticated`, `unavailable`) |
| `auth.recovery_codes` | `account_factors.new_recovery_codes` (`POST /api/account/recovery-codes`) | `success` (every earlier code no longer works); `refused` (`step_up_required`, `recovery_codes_changed`: the current set is not the one the request names); `failure` (`not_authenticated`, `unavailable`) |
| `account.create` | `members.create_account` (`POST /api/members`) | `success` with `target`; `refused` with the refusal code (`login_taken`, `invalid_request`, `one_owner`). A replayed request records nothing |
| `account.setup_code` | `members.new_setup_code`, `members.operator_issue_code` (`admin reset-password`) | `success` with `target`, and `reason` `reset` when the owner issues it for an account that already has a password, `operator` when the host operator issues it, `passkeys_reset` for `admin reset-passkeys` (which also deletes the account's passkeys and recovery codes); `refused` (`not_found`, `own_account`, `account_disabled`, `account_shared`, `membership_changed`). A replayed request records nothing |
| `account.disable` | `members.set_disabled`, `admin disable-account` | `success` with `target` (also when it was already disabled); `refused` (`not_found`, `own_account`, `account_shared`, `last_owner`, `membership_changed`) |
| `account.enable` | `members.set_disabled`, `admin enable-account` | `success` with `target`; `refused` (`not_found`, `account_shared`, `one_owner`, `membership_changed`) |
| `member.add` | `admin add-member` | `success` with `target`; `refused` (`not_found`, `no_library`, `invalid_request`) |
| `member.role` | `members.set_role`, `admin set-role` | `success` with `target`; `refused` (`not_found`, `invalid_request`, `last_owner`, `one_owner`, `membership_changed`) |
| `member.remove` | `members.remove_member`, `admin remove-member` | `success` with `target`; `refused` (`not_found`, `no_library`, `last_owner`, `membership_changed`) |

| `access.refused` | request admission, an `AccessRefused` in an admitted route's own transaction (`session.route_failure`: `authorize` again, or a restore at its run start), and an item of a batch import that its own transaction refused (`processing.import_many`) | `refused` with `forbidden`, `not_authenticated` or `step_up_required` (a route that needs a step-up, without a proof in the last 5 minutes), for a request that holds a session. The passkey list, step-up options, new passkey options and a passkey rename record it when the session ended after admission. Passkey and recovery-code changes record their own `auth.*` event instead. Epoch and maintenance answers are not events. A request without a session is a sign-in matter, not an event |
| `access.granted` | Request admission (`session.handle`), for every `/api/` request it admits for a session to a route (an unknown path or method answers 404 or 405 with no grant), and every identity route that authorizes a session (`/api/session`, `/api/account/...`, `/api/members/{id}/sessions...`) | `success` with the capability the route needs (`read_library`, `keep_own_state`, `edit_library`, `admin_library`, `admin_instance`), the session's `actor` and `library`. One line on stderr per admission (an image cache fill adds one, below); the file collapses repeats (Repeated events). A route that later refuses in its own transaction also records `access.refused`. An identity route records one grant for its membership check (`read_library`) or owner check (`admin_library`), not for a later recheck; its changes record their own `auth.*` events. An image read that fills the Library's cache (`GET /api/remote-images`, `GET /api/persons/{id}/profile-image`) records a second decision for the save: `edit_library` granted, or `access.refused` `forbidden` for a reader, who gets the image uncached. A cache hit records only the read. Sign-in routes (`/api/login...`) record `auth.*` events only. A Library job (`JobRun.library_command`) records its own decision: `edit_library` with the account that queued the job as `actor` (a job queued by a job names the same account, and the one-off rebuild and page-label jobs of a signed-in restore name the account that restored; a job the host queues, an operator restore's jobs, such as a start check, and recurring upkeep, such as the next weekly saved-image prune or a search repair, name none) and the job's Library, once per attempt (`process` `worker`, or `web` for the embedded worker); an attempt that a restore or a lost lease fences records none. A backup job (`backup.create`) records `admin_library` for the account that asked for it, once, after the first owner check and before it reads the Library; a refused first check records none, and the check before publication records no second grant. An operator backup records none |
| `setup.token_issue` | `bootstrap_tokens.issue_token`; `admin bootstrap issue-token` for a token file it cannot use or a ready instance | `success`; `refused` with the setup refusal code, `bootstrap_token_malformed` or `already_ready`; `failure` with `unavailable` when a database call fails (the setup state read or the issuance) |
| `setup.complete` | `root_pairing.bootstrap`; `admin bootstrap complete` for a token it cannot use (malformed, missing) or a ready instance; browser setup (`POST /api/setup`, `web_setup`) for a malformed or refused token or too many attempts | `success` with the owner as `actor`; `refused` with the setup refusal code, `bootstrap_token_malformed` or `too_many_attempts`; `failure` with `unavailable` when a database call fails (the token check, the claim or the completion) |
| `setup.choose_folder` | Browser setup (`POST /api/setup/storage`, `web_setup`), choosing the Library folder | `refused` with the token refusal code, `bootstrap_token_malformed` or `too_many_attempts` |
| `request.refused` | Before any route (`dispatch`): a request target with NUL, a missing, repeated or malformed `Host`, a `Host` PRKS does not serve. Before admission (`session.handle`, setup): a mutation whose `Origin` or `Sec-Fetch-Site` is not allowed, plain HTTP where HTTPS is required. While a route reads its body: a body with a refused media type, a missing or malformed length, a body over the route limit, a JSON body PRKS cannot read. Any other `400` answer: a field or a contract the route refuses (`dispatch.finalize`), unless the request already recorded a refusal or failure event other than `control.refused`. A refused `POST /csp-report` body records nothing: anyone can send reports, and the endpoint only feeds `csp.violation` | `refused` with `url_nul`, `invalid_host`, `untrusted_host`, `origin_not_allowed`, `https_required`, `unsupported_media_type`, `length_required`, `invalid_content_length`, `request_too_large`, `invalid_json` or `invalid_input`. Before admission there is no `actor`: the request was not admitted. A body refusal and `invalid_input` name the signed-in `actor` and `library` when an authorization of the request named them |
| `backup.create` | The `backup.create` job (`worker`, or the web process's embedded worker); `admin backup` | `success` with the account that asked for it as `actor` (none from `admin backup`), and `library`; `refused` with `invalid_library` when `admin backup` gets a value that is not a Library id; `refused` with `sqlite_catalogue` when the data root of `admin backup` still holds a SQLite catalogue; `refused` with `originator_refused` when that account no longer administers the Library; `failure` with the backup's refusal code, `unavailable` or `internal_error`. A job that is tried again records each attempt; a job that fails before the backup starts (its lease read) records `failure` too |
| `backup.download` | `GET /api/backups/download` | `success` after the first bytes of the archive are sent; `failure` with `unknown_token`, `file_unavailable` (the archive or its directory could not be read), `unavailable`, `internal_error` or `transfer_failed` (no byte was sent, also for an empty archive). A later disconnect records nothing more |
| `backup.upload` | `POST /api/backups/stage` | `success` when the archive is kept for a restore; `refused` with the archive's refusal code; `failure` with the upload's code, `upload_timeout`, `unavailable` or `internal_error` |
| `backup.restore` | `POST /api/backups/restore`; `admin restore` (no `actor`) | `success` after the restore commits; `refused` with `confirmation_required`, `unknown_token`, `sqlite_catalogue`, or `no_account` (`admin restore --owner` names no account); `failure` with the restore's refusal code, the copy's code, `staged_lost`, `file_unavailable` (the staging directory could not be read), `unavailable` or `internal_error`. A refused step-up records `access.refused` instead |
| `backup.bring_back` | `POST /api/backups/bring-back` | `success` after the missing entries are added; `refused` with `unknown_token` or `sqlite_catalogue`; `failure` with the refusal code of the run, the copy's code, `staged_lost`, `file_unavailable`, `unavailable` or `internal_error`. A refused step-up records `access.refused` instead |
| `control.refused` | A security control that refused a connection or a statement | `refused` with `lookup_tls` (a DOI or ISBN service), `oembed_tls`, `source_tls` (an outside source, such as the Internet Archive, arXiv, Gallica or HathiTrust), `player_site_tls` (a player site that the Owner named), `iiif_tls` (the server of a library), `image_tls` (a Person portrait or a remote image) or `clamd_tls` when the server certificate failed verification; `clamd_address` when a `tcp://` clamd name resolves off this host; `database_tls` when libpq refused a PostgreSQL connection for TLS: the server refuses TLS, its certificate fails verification, revocation or the host name, it never asks for a client certificate that `sslcertmode=require` needs, or the TLS protocol or ALPN negotiation fails (one event for each connection, also when libpq refuses one address and a later address of a multi-host setting connects, or retries the same address without TLS under `sslmode=prefer`; a peer that hangs up, a wrong password, an unreachable server or a missing local root file is not this event; a start wait records it once per wait reason, the worker listener once per outage, a backup run once); `database_privilege` when PostgreSQL refused a statement of a route for a missing grant or a row-level security policy (SQLSTATE 42501), with the session's `actor` and `library`. A route or command that answers such a refusal itself (one item of a batch import, a restore, a sign-in, a password or passkey change, a step of a setup code spend, the first owner code, instance setup, every job handler and its heartbeat (with the job's account and Library), every `admin` command that changes or reads the database, the start check of every process (its `--testing` database checks, the one on the migration connection included, the `--reset-db` plan and drop, and the schema check, before any root pairing; the testing check before the first testing bootstrap; the setup check of `storage choose`; a worker that waits records a refusal once per wait reason, not on every poll), the web identity start after root pairing (the loopback-owner session included, with the Library) and the embedded worker start, best-effort cleanup whose failure does not change the outcome (the restore staging drop and abort record, the failed-backup record, the start key release, the maintenance lock release with the account and Library of the backup, upload or restore (a malformed Library value is left out), and the bootstrap token file cleanup after setup and on a ready instance; the outcome event stays as it was), the readiness probe (`/readyz`, once each time it turns not ready for a refusal; the answer stays `503`), and each worker step outside a job: claim, outcome, release, reap, idle task, prune queueing) records it once too, with the account when it is known |
| `config.change` | The web service, when it stores a security log policy that differs from the stored one, and when an Owner changes which sites can show a player | `success` with `player_site_allowed`, `player_site_on`, `player_site_off` or `player_site_removed`, with the `actor`, the `library` and as `target` the id of the site, never its host; `success` with `security_log_policy`, or `security_log_policy_not_durable` when the new policy is in place but the directory sync failed (the start is tried again; the retry records nothing more) |
| `csp.violation` | A browser reported that the Content Security Policy blocked something (`POST /csp-report`, from `report-uri` or `report-to`) | `refused` with the directive name (`script-src-elem`, `img-src`, ...; `other` for any other text). A named field that is not text is `400` and records nothing from that body. No URL, sample or source position. At most 60 per hour per web process, since anyone can send reports: a day of them from one web process stays under a quarter of the smallest daily share (Repeated events). The rest are counted in the error log (`csp_reports_dropped`) once, when the hour ends or the process stops |
| `log.capacity` | The security log file | `failure` with `daily_share_full` (the day's share is used) or `budget_full` (the files kept use the whole budget): the last line of that day's file |

Every `account.*` and `member.*` event is `failure` with `unavailable` when the database call fails. `target` and `library` are the ids the command found: a refusal before the lookup, or a `not_found` or `no_library` one, leaves them out. A `membership_changed` refusal changed nothing: the account kept gaining sessions or memberships while the command ran, and the same command can run again.

A caller records an outcome after the decision that owns it is final:
after the commit that applied a change, or after the refusal was
decided. `unavailable` means the database call failed: PRKS reports
that nothing changed, but a commit whose answer was lost cannot be
excluded. Recording never raises. A failed write is reported once on the
error log (`security_event_not_recorded`) at `CRITICAL`, so no
`PRKS_LOG_LEVEL` hides it, and the operation goes on. An error when
the file is closed after a write is reported the same way: the system
can report a failed write first on close, so the lines may be lost. They
are not written again, because they may also be in the file. A
`prks-security.log` that cannot be opened is reported the same way: the
process starts, and its events still go to stderr. When the cause can pass
(the lock is busy, an I/O error), a later event tries the file again: after
1 second, then twice as long after each failure, up to 60 seconds. A
refused file, invalid settings or a policy conflict are not tried again.
The retry opens the file without holding up other events: they go on to
stderr. A retry by the web service replaces only the policy file it read
before its first attach; a policy stored after that read, also one stored
while the first attach failed, is a conflict. PRKS opens the file
for every event, only as a regular file with one name that the PRKS user
owns: a symlink, a hard link, a FIFO, a directory or another user's file at
that name is refused. A file readable by others is made owner-only first;
when that fails, the event goes to stderr only. `PRKS_LOG_FILE` cannot name the
security log or one of its copies.

Events go to the file only after the start check (or setup) proved that
the data root belongs to the process's database. A refused start against
another instance's root writes to stderr only, so it never touches that
instance's security log.

## Storage budget

`PRKS_SECURITY_LOG_MAX_BYTES` (default 1 GiB) bounds the file and its
copies. Each retained day and today get an equal share (the budget
divided by `PRKS_SECURITY_LOG_RETENTION_DAYS` + 1), which must be at
least 1 MiB; PRKS refuses to start otherwise.

One policy holds for the whole data root. The web service stores its
`PRKS_SECURITY_LOG_RETENTION_DAYS` and `PRKS_SECURITY_LOG_MAX_BYTES` in
`prks-security.log.policy` (owner-only) each time it starts; a different
value replaces the stored one and logs `security_event_log_policy_changed`.
To change the policy, change the web service's settings and restart it. A
`worker` and an `admin` command apply the stored policy on every write, so its own
defaults never shorten the retention or raise the budget. The `worker`
does not read the two settings. When an `admin`
command sets one of the two settings explicitly to another value, it does
not write the file: its events reach stderr only, and it logs
`security_event_log_policy_conflict` once. It checks this on every write,
so a policy the web service stores after the command started has the
same effect. An `admin` command checks each
setting alone when it starts; a setting it leaves unset comes from the
stored policy, so the pair it uses is the stored one. Before the web
service first starts, an `admin` command uses its own settings and their
defaults, checked as a pair when it opens the file. The policy file must
hold exactly the two fields as whole numbers in range; any other content
(a string, an empty value, an extra field, trailing bytes) is damaged and
leaves events on stderr only, with no pruning. This holds for direct installations and
for Compose: `docker-compose.yml` passes both settings from `.env` to the
web service, and `admin` commands run in that container with the same
environment.

Every process of a data root (`serve`, `worker`, `admin`) writes the file under one
lock, `prks-security.log.lock`: the day check, the budget check and the
write are one step, so concurrent processes share one budget. An event
waits at most 2 seconds in total for this lock and for the other threads of
its process; after that it reaches stderr only, and the write failure is
reported. The file
belongs to the UTC day of its last write (its modification time), not to
the time in its lines: a line made just before midnight and written just
after it starts the new day's file. A file of another UTC day is renamed to
`prks-security.log.YYYY-MM-DD`, and PRKS deletes the copies older than the
retention. If a copy of that day already exists, because the clock went
back, the file becomes `prks-security.log.YYYY-MM-DD.2` (then `.3` and
up). One rename moves the file, so a failed rollover moves nothing and
its retry never repeats a line. A file of a day after today (the clock
went back) is moved the same way, so today starts a new file and does not
inherit that day's `log.capacity` line. Before a write or a rollover,
PRKS cuts the file after its last complete line: a write cut short by a
crash or a full disk leaves no part of a line. PRKS cuts only after it read every byte it
checks; a read that ends early fails the write and changes nothing. The rollover opens the
file with the same checks as a write. Every write also deletes the copies past the retention, so a delete that failed
(reported once as `security_event_log_prune_failed`) is retried. The budget counts the bytes the file and
its copies hold now. A copy of today (the clock went back) counts in today's share, and its `log.capacity`
line keeps the day closed. So after the budget or the retention is lowered, the
copies already kept count in full: PRKS deletes none of them early.

When today's file reaches its share, or the files kept reach the budget,
PRKS writes one `log.capacity` line (left out when the whole budget has no room for it), reports `security_event_log_full` at
`CRITICAL` on the error log, and sends later events to stderr only. That
line ends the day for every process, also after a restart; the next day
starts a new file. To make room under a lowered budget, archive and remove
old copies yourself. A collector that reads stderr keeps every event.

## Repeated events

Collapsing is a rate limit per group. The file takes at most 20 events
with the same `event`, `outcome`, `reason`, `actor`, `target` and
`library` in 60 seconds per process. The rest of those 60 seconds becomes
one line with `repeated` (how many it left out) and `since` (the first one
left out). That line is written when the 60 seconds end, with the next
event when that comes first, or at process exit. When the write fails,
the process keeps the line and tries again with the next event, or after
one second. stderr keeps every event. A process tracks at most 4096 such groups; past that, every event of a
new group reaches the file. An event without sign-in (below) is always tracked: it has one group per
reason and account, so the limit cannot remove its collapsing.

An event that anyone can cause without signing in has a stricter limit:
the file takes 5 per hour, not 20 per 60 seconds. These events are:

- `request.refused` with no `actor`: a refusal before admission, or a body
  or a field (`invalid_input`) refused on a route without a session, such
  as sign-in.
- `auth.sign_in` that is not `success`, with or without an `actor`: the
  `actor` is the account that the typed login matched, not a proof of
  sign-in.
- `setup.complete` and `setup.choose_folder` that are not `success`.
- `csp.violation`: a report needs no sign-in. Its own limit of 60 per hour
  per web process applies first.

Each process counts its own repeats, and each web process has its own
CSP budget, but every process of a data root writes to one daily share.
For one web process, a day of every `request.refused` and `auth.sign_in`
reason with no `actor`, with request ids and `repeated` lines, is at most
about 520 KB, just under half of the minimum daily share. Its CSP reports add
at most about 260 KB. Together they are at most about 780 KB, under three
quarters of the minimum daily share. N web processes on one data root can
write N times this. To keep half of the daily share for other events, set
the daily share to at least N × 1.6 MB: the default share (about 11.8 MB)
covers 7 web processes. A day of failed sign-ins for one
known login (wrong password and the three limiter refusals) is at most
about 120 KB. An attacker who knows many login names can still fill a
small share: about 90 known logins fill the default daily share.

The limit does not reserve space for other events. One group that stays
active all day can write about 28,800 lines, near 7 MB with an actor and
a Library. That is more than the minimum daily share of 1 MiB. When the
share is full, the file closes for all events until the next day, and
stderr keeps them. Size the share for the floods you expect: set
`PRKS_SECURITY_LOG_MAX_BYTES` to at least the expected daily volume
multiplied by `PRKS_SECURITY_LOG_RETENTION_DAYS` + 1. The default
(1 GiB over 91 days) gives each day about 11 MiB. Forward the events
(see Forwarding) to keep them when the local share fills.

## Collecting events

The events go to stderr as well as to the file, so a log collector that
reads the process output (Docker, systemd) receives them. Operational
lines share stderr: an event line has `"event"` as its second field, so
filter on the lines that start with `{"time":"<time>","event":`. The `PRKS_LOG_LEVEL` and
`PRKS_LOG_FILE_LEVEL` settings do not filter security events.

## Forwarding

The file in the data root is under the control of the PRKS user. A person
or process with that user's rights can change it or delete it. To keep a
copy that PRKS cannot change, send the events to a separate log server.
Forwarding is optional: without it, the events stay on the host only
(accepted exception E19 in `docs/asvs-verification.md`).
PRKS has no forwarding code: a standard collector reads stderr, and the
admin lines of the file, and sends them.

**Compose (tested in CI).** Save the block below as
`compose.log-forwarding.yml` beside `docker-compose.yml`. It gives
`migrate`, `web` and `worker` Docker's syslog log driver. It sends every
output line as RFC 5424 syslog over TLS (RFC 5425) to
`PRKS_LOG_FORWARD_ADDRESS` and verifies the server certificate and host name
with `PRKS_LOG_FORWARD_CA_FILE`, a CA file on the Docker host.

An `admin` command run with `docker compose exec web` writes to the exec
client, not to the log driver of `web`. Its events reach the collector
through `admin-events`: this service follows `prks-security.log` read-only
and passes on only the lines of `"process":"admin"` and the `log.capacity`
line of every process, which goes to the file only. It reads under a shared
lock on `prks-security.log.lock` and passes on a line only when its newline
is written, so a line that a crash cut short is never sent. After a
rotation, it sends the rest of the renamed file, then each copy renamed
since, oldest day first, then the new file. After the clock went back, a
copy of an earlier day can hold later lines, so lines can arrive out of
write order; each line still arrives once, with its own `time`. Command results, such as
a one-time code, go to the operator's terminal only. The service has no
network. It starts each time with the whole current file, so the collector
can receive an admin line twice. A second copy is identical to the first, to
the millisecond in `time`. An admin event that the file does not keep (see
Storage budget), or that a command records before it proves the data root,
is not forwarded.

Start the stack with both files:

```sh
PRKS_LOG_FORWARD_ADDRESS=logs.example.org:6514 \
PRKS_LOG_FORWARD_CA_FILE=/etc/prks/log-ca.pem \
docker compose -f docker-compose.yml -f compose.log-forwarding.yml up -d
```

A release installation (`docs/releases.md`) has no local `prks:latest`
image. In `compose.log-forwarding.yml`, replace `image: prks:latest` of
`admin-events` with the digest that `compose.release.yml` pins. Give the
release file before the forwarding file, and pull `admin-events` too:

```sh
export PRKS_LOG_FORWARD_ADDRESS=logs.example.org:6514 PRKS_LOG_FORWARD_CA_FILE=/etc/prks/log-ca.pem
docker compose -f docker-compose.yml -f compose.release.yml -f compose.log-forwarding.yml pull migrate web worker admin-events
docker compose -f docker-compose.yml -f compose.release.yml -f compose.log-forwarding.yml up --detach --no-build
```

Use the same files in this order, and both pins, for every upgrade and
rollback (`docs/releases.md`). Without the forwarding file, Compose recreates
the services without the syslog driver.

<!-- compose-log-forwarding: scripts/ci/test_postgres_compose.sh runs this block -->
```yaml
x-forward-logs: &forward-logs
  driver: syslog
  options:
    syslog-address: "tcp+tls://${PRKS_LOG_FORWARD_ADDRESS:?set PRKS_LOG_FORWARD_ADDRESS to host:port}"
    syslog-tls-ca-cert: "${PRKS_LOG_FORWARD_CA_FILE:?set PRKS_LOG_FORWARD_CA_FILE to the CA file of the log server}"
    syslog-format: rfc5424micro
    tag: "prks-{{.Name}}"
    mode: non-blocking
    max-buffer-size: 4m

services:
  migrate:
    logging: *forward-logs
  web:
    logging: *forward-logs
  worker:
    logging: *forward-logs
  admin-events:
    image: prks:latest
    user: "${UID:-1000}:${GID:-1000}"
    init: true
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    network_mode: none
    entrypoint: ["python", "-m", "backend.runtime.security_log_follow", "/data/prks-security.log"]
    volumes:
      - "${PRKS_DATA_DIR:-./data}:/data:ro"
    restart: unless-stopped
    logging: *forward-logs
```

The acceptance run (`scripts/ci/test_postgres_compose.sh`) uses this block.
It checks that a refused request and the event of an `admin reset-password`
run with `docker compose exec` reach a disposable TLS syslog server, that the
one-time code of that command does not, and that a server the CA did not
sign gets no lines, fails the TLS handshake and stops the service from
starting.

**systemd.** journald holds the stderr of a PRKS unit. Send it on with the
collector you use, for example `systemd-journal-upload` over HTTPS or
rsyslog `omfwd` with TLS. An `admin` command run from a shell writes to the
terminal: have the collector also read the `"process":"admin"` and
`log.capacity` lines of `prks-security.log`, for example with rsyslog
`imfile`. This path has no
PRKS test.

The operator MUST:

- use TLS and verify the server certificate;
- keep the log server under other credentials than the PRKS host, with
  append-only storage or write access for the collector only;
- give read access only to the people who review the events;
- set its retention at least as long as `PRKS_SECURITY_LOG_RETENTION_DAYS`;
- alert on `auth.sign_in` failures, `access.refused`, `request.refused`,
  `control.refused` and `backup.*` as the deployment needs;
- alert on `log.capacity` and on the operational line with level
  `CRITICAL` and `"message":"security_event_log_full"`. The second is the
  only signal when the budget has no room for the `log.capacity` line. Match
  it before a filter that keeps only event lines.

The syslog driver keeps up to 4 MiB in memory while the server is slow, then
drops lines. A dropped line can be recovered only from `prks-security.log`, and
only when the file recorded it. The file does not record:

- events past the day's share of `PRKS_SECURITY_LOG_MAX_BYTES` (after the
  `log.capacity` event);
- events of a process before it attaches the file, and every event of
  `migrate`, which writes to stderr only;
- the events of a group past its limit per window (the `repeated` line
  counts them). Repeated events lists the limits and the events with the
  hourly limit.

A line dropped in one of these cases is lost for good. During a collector
outage, rely only on the events the file holds.

`admin-events` reads only the current `prks-security.log`. When it is
stopped and the file rotates before it starts again, the `admin` lines of
the rotated copy do not reach the log server: send them from that copy by
hand. When it starts, it sends the current file from its first line, so
the server can receive an `admin` line twice. A service does not start
when the log server is unreachable or untrusted at start.

## Not recorded yet

Notices to users are #1787 work. Deployment settings other than the security log
policy change only with a restart: their change is not an event.
