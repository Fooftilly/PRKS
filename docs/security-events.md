# Security events

PRKS records security events through one interface,
`backend/runtime/security_events.py`. This page is the inventory of PRKS
logs and the contract for security events (ASVS 16.1.1).

## Log stores

| Store | Written by | Content | Where | Access | Retention |
| --- | --- | --- | --- | --- | --- |
| Security events | `serve`, `admin` | One JSON line per event (below) | stderr, and `<data root>/prks-security.log` once the process has proven the root belongs to its database | File mode 0600, the PRKS user only; a regular file with one name | One file per UTC day; `PRKS_SECURITY_LOG_RETENTION_DAYS` copies (default 90, 1 to 3650), all within `PRKS_SECURITY_LOG_MAX_BYTES` (below) |
| Error log | `serve` | Metadata-only `key=value` lines from `ERROR` up (`PRKS_LOG_FILE_LEVEL`) | `PRKS_LOG_FILE`, default `<data root>/prks-errors.log` | File mode 0600 | One file per day; `PRKS_LOG_RETENTION_DAYS` copies (default 7) |
| Process log | every role | Metadata-only lines from `PRKS_LOG_LEVEL` up | stderr | The operator's process supervisor | The supervisor's |
| Diagnostics | `serve` | Aggregate request timings (Settings, Diagnostics) | Memory only | Library owner | Until restart or reset |

Times are UTC. Log lines carry `Z`; security events carry
milliseconds and `Z`.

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
| `process` | yes | `web` or `admin` |
| `reason` | no | A fixed code, such as `invalid_credentials` or `forbidden` |
| `actor` | no | The account id that acted, or that a sign-in named (also when it was throttled). Absent for an unknown login name and for operator commands |
| `target` | no | The account id an operator command acted on. Absent for `end-sessions --all` |
| `library` | no | The Library id of the session |
| `request_id` | no | The HTTP request id; the same id is in the process log and in error answers |

Every free value passes the `[A-Za-z0-9_-]` filter of `log_safety.py`.
A value that fails it is written as `invalid` (ids) or left out
(`reason`), so a field cannot break the line or add a field.

## Events

| Event | Recorded by | Outcomes and reasons |
| --- | --- | --- |
| `auth.sign_in` | `login.login` | `success`; `failure` with the login outcome (`invalid_credentials`, `stored_hash_invalid`, `no_library`, `device_replaced`, `unavailable`); `refused` with `throttled_acct`, `throttled_ip` or `throttled_dev` |
| `auth.sign_out` | `POST /api/logout` | `success` when a live session ended. Signing out of an expired or disabled account's session revokes it and records nothing |
| `auth.password_change` | `credentials.change_password` | `success`; `failure` (`current_password_invalid`, `not_authenticated`, `password_changed`, `unavailable`); `refused` (the policy code, or `too_many_attempts`) |
| `auth.password_reset` | `credentials.reset_password` (`admin reset-password`) | `success` with `target`; `failure` (`no_account`); `refused` (the policy code) |
| `auth.sessions_end` | `credentials.end_own_sessions`, `admin end-sessions` | `success` (`one_account` with `target`, or `all_accounts` for the operator command); `failure`; `refused` (`too_many_attempts`) |
| `auth.login_unlock` | `admin unlock-login` | `success` (`cleared` or `not_set`) with `target`; `failure` (`no_account`) |
| `access.refused` | request admission | `refused` with `forbidden` or `not_authenticated`, for a request that holds a session. Epoch and maintenance answers are not events. A request without a session is a sign-in matter, not an event |
| `setup.token_issue` | `bootstrap_tokens.issue_token` | `success`; `refused` with the setup refusal code |
| `setup.complete` | `root_pairing.bootstrap`; browser setup (`web_setup`) for a refused token or too many attempts | `success` with the owner as `actor`; `refused` with the setup refusal code or `too_many_attempts` |
| `setup.choose_folder` | Browser setup (`web_setup`), choosing the Library folder | `refused` with the token refusal code or `too_many_attempts` |
| `log.capacity` | The security log file | `failure` with `daily_share_full`: the last line of a day whose share is full |

A caller records an outcome after the decision that owns it is final:
after the commit that applied a change, or after the refusal was
decided. Recording never raises. A failed write is reported once on the
error log (`security_event_not_recorded`) at `CRITICAL`, so no
`PRKS_LOG_LEVEL` hides it, and the operation goes on. A
`prks-security.log` that cannot be opened is reported the same way: the
process starts, and its events still go to stderr. PRKS opens the file
only as a regular file with one name: a symlink, a hard link, a FIFO or a
directory at that name is refused. `PRKS_LOG_FILE` cannot name the
security log or one of its copies.

Events go to the file only after the start check (or setup) proved that
the data root belongs to the process's database. A refused start against
another instance's root writes to stderr only, so it never touches that
instance's security log.

## Storage budget

`PRKS_SECURITY_LOG_MAX_BYTES` (default 1 GiB) bounds the file and its
copies. Each retained day and today get an equal share (the budget
divided by `PRKS_SECURITY_LOG_RETENTION_DAYS` + 1), which must be at
least 1 MiB; PRKS refuses to start otherwise. When a day's file reaches
its share, PRKS writes one `log.capacity` line, reports
`security_event_log_full` once at `CRITICAL` on the error log, and sends
that day's later events to stderr only. No event is deleted to make room,
and the next day starts a new file. A collector that reads stderr keeps
every event.

## Collecting events

The events go to stderr as well as to the file, so a log collector that
reads the process output (Docker, systemd) receives them. Filter on the
lines that start with `{"time":`. The `PRKS_LOG_LEVEL` and
`PRKS_LOG_FILE_LEVEL` settings do not filter security events.

## Not recorded yet

Backup and restore, configuration and membership changes, Origin and Host
refusals, refusals inside a route after admission, and security control
failures (TLS to providers) are not events yet (#1787).
