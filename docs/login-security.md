# Sign-in: passwords, passkeys, attempt limits, login devices and sessions

L-ID-1 (#626); design in `docs/postgresql-architecture.md` §9.3. Every web
process signs requests in (PG-C2 #641): `PRKS_AUTH` chooses how (see
"Sign-in modes" below). Code: `backend/domain/identity/login.py`, `login_limiter.py`,
`password_policy.py`, `passkeys.py`, `recovery_codes.py`, `credentials.py`, `sessions.py`, `secret_tokens.py` and `web_start.py`, and the HTTP boundary
`backend/api/session.py`.

## Password policy

One policy applies to every new password: browser setup, `admin bootstrap
complete`, a password change and a one-time code spent at
`POST /api/account/setup` (`backend/domain/identity/password_policy.py`). A password set before this
policy still signs in; the policy applies only when a password is set.

A new password MUST:

- have at least 15 characters (Unicode code points) and at most 1024 bytes
  of UTF-8. Long passphrases are welcome. Any characters are allowed except
  control characters (such as a tab, a newline or NUL). There are no rules
  about upper case, digits or symbols, and no forced periodic change;
- not be on the bundled list of breached passwords;
- not be made only of context words. PRKS removes the spaces, punctuation
  and other separators. When the rest is a context word, the password is
  refused, so a numeric login is never its own password. Then PRKS also
  removes the digits at the start and the end. When the rest is one or
  more context words in a row, the password is refused. So
  `Alice Example 2026` and `prks-prks-prks!` are refused for the account
  `alice` (display name `Alice Example`); `alice keeps a long passphrase`
  is accepted.

Each comparison is of the whole password, never of a part of it, as NIST
SP 800-63B-4 requires. A context word inside a longer password does not
refuse it, so the minimum is always 15 characters. PRKS checks the password
exactly as typed, and stores the Argon2id hash of it exactly as typed. The
comparisons use its NFKC, case-folded form, so `PASSWORD` and `password`
match the same entry. Nothing is sent to an outside service.

### Context words

- the product names `prks` and `personal research knowledge system`;
- the account's login name, its display name and the name of each of its
  Libraries, each as a whole;
- each word of 4 or more letters or digits in those names.

### Breached password list

`backend/domain/identity/common_passwords.txt.gz` holds the entries of the
xato.net 10 million password list (SecLists, MIT) that this policy would
otherwise accept: about 141 000 passwords of 15 or more characters, in
their comparison form. `scripts/build_common_passwords.py` rebuilds it from
a pinned SecLists commit and checks the source's SHA-256; update the pin to
refresh it.

### Browser and CLI answers

The browser shows the reason with the password field. The HTTP answers are
`400` with `reason` `password_too_short`, `password_too_long`,
`password_common`, `password_context`, `password_invalid`,
`password_empty` or, for a change, `password_unchanged` (setup uses `too_short`, `too_long`, `common`, `context`,
`invalid` and `required` on its `password` field). The admin CLI prints the
same reason as a sentence and exits with status 1.

## Passkeys

Every account signs in with its password and a passkey (#1782). This
applies to every account of every instance with accounts. A
`loopback-owner` testing instance has no sign-in and no passkeys.

**Sign-in.** `POST /api/login` checks the password as before. A right
password signs nobody in yet. PRKS stores a waiting sign-in
(`prks.pending_sign_ins`: the SHA-256 of a 256-bit token, a 32-byte
challenge, the password hash that matched, the limiter key, five minutes,
one use) and answers `{"signed_in": false, "passkey": <options>}` with the
token in the `prks_sign_in` cookie (`HttpOnly`, `SameSite=Strict`,
`Path=/`, five minutes). The browser asks the person for a passkey of the
account and sends the answer to `POST /api/login/passkey`. PRKS deletes the
waiting sign-in first, in its own transaction, so no answer is checked
twice. That transaction also marks the login device of the sign-in used.
Then, in one transaction, it:

1. locks the account and refuses the step when the account was disabled or
   its password changed since the password step;
2. verifies the assertion: the challenge, the origin, the relying party ID,
   user presence and user verification, the signature, the user handle and
   the signature counter;
3. stores the new counter, resets the limiter key, replaces the login
   device and creates the session.

A refused step answers 401 (`passkey_refused`, `sign_in_expired`) and the
person starts again from the password. The password attempt stays counted,
so the limiter also bounds guesses at the second step.

**What PRKS asks of a passkey.** User verification is required: the
authenticator checks a PIN or a biometric, so the passkey alone is not a
second factor that anyone holding the device can use. Attestation is not
requested (`none`): PRKS accepts any authenticator the person trusts. The
algorithms are ES256, EdDSA and RS256. A passkey is bound to one relying
party ID: the host name of the origin PRKS expects (`PRKS_PUBLIC_ORIGIN`,
else the request's own host). An answer from any other origin is refused,
as a cross-site request is. Browsers refuse an IP address as a relying
party ID, so open PRKS by a host name (`localhost` on the same computer).
A passkey made for one host name does not work on another: changing
`PRKS_PUBLIC_ORIGIN` to a new host name needs new passkeys
(`reset-passkeys`, below). A signature counter that does not grow refuses
the sign-in, because it can show a cloned authenticator; authenticators
that always send 0 (synced passkeys) are accepted. The library is `fido2`
(Yubico); PRKS checks the counter itself.

**The first passkey.** Only a one-time code adds the first passkey of an
account. On the sign-in page, **Set up with a code** asks for the code and
the password. When the account has no passkey, the browser creates one
before the code is spent. `POST /api/account/setup/passkey` checks the new
password against the password policy first, so a refused password makes no
passkey; then it gives the options and stores the challenge on the code
row. A new code for the account drops that challenge. `POST /api/account/setup`
then sets the password, stores the passkey and returns ten recovery codes,
in one transaction. A refused passkey keeps the code, and the person tries
again. A right password on an account without a passkey is refused with
403 `passkey_setup_required`. That answer tells only someone who knows the
password that the account still needs a code.

The first owner gets the code from setup: browser setup spends it
itself, with the password still in the page, and `admin bootstrap complete`
prints it. The code also stays in the tab's session storage until a spend sets
the password or the server refuses the code, so after a reload the sign-in page
opens with it. The password is never stored there.

**Recovery codes.** Ten codes of 24 Crockford base32 characters (120 bits),
shown once, when the first passkey is added. PRKS stores the SHA-256 of
each. `POST /api/login/recovery` spends one in place of the passkey, under
the same rules, and the answer tells how many are left. A recovery code is
not a password: it works only after the right password. **Settings >
Account > Recovery codes** makes ten new codes after a step-up
(`POST /api/account/recovery-codes`). Every earlier code stops working in
the same transaction, and the new codes are shown once. The holder can
copy, download or print them; the browser makes the file and the page, and
the codes leave the page when Settings closes. All codes of one
set share an id (`recovery_codes_set` in `GET /api/account/passkeys`), and
the request names the set it replaces. When the current set is another
one, the server answers 409 `recovery_codes_changed` and changes nothing,
so a repeated request never replaces the set it made. The answer names the
new set. Settings keeps that id until a read started after the codes
arrived names the same set, also after the holder confirms they saved
them and after Settings reopens. When that read names another set, Settings removes any codes on
screen and says that they were replaced. The warning stays, also when
Settings reopens, until the holder asks for new codes. Each read compares again, also
one that names the same set as the read before it. While a read of the list
fails, Settings hides the code count and offers no replacement. When the answer is lost after the request left, Settings says
that the earlier codes may no longer work and that new codes give a set the
holder can see.

**Managing passkeys.** **Settings > Account > Passkeys** lists the
account's passkeys (`GET /api/account/passkeys`) and adds, renames and
removes them:

- **Add.** `POST /api/account/passkeys/options` needs a step-up and gives
  the creation options. It checks the name first (400 `invalid_name`), so
  a refused name stops before the browser asks the authenticator. The
  options list the account's passkeys as
  `excludeCredentials`, so an authenticator that already holds one of them
  refuses to make another, and Settings says so. `POST /api/account/passkeys`
  verifies the answer and stores the passkey. With less than two minutes of
  step-up left, Settings first asks for a passkey, so the proof outlasts
  the browser prompt. When that proof is not possible (the earlier passkey
  is not at hand, or a recovery-code sign-in left no passkey) and the
  step-up still holds, the registration goes on with the time left; with no
  step-up left, nothing is added. When the step-up runs out during the
  prompt, the last request answers
  `step_up_required`; Settings asks for a passkey again and starts a new
  registration, because the first challenge is spent. An account holds at most 20
  passkeys (409 `too_many_passkeys`).
- **Rename.** `PATCH /api/account/passkeys/{id}` changes only the label
  and needs no step-up. A name has at most 100 printable characters after
  trimming: no tabs, line breaks or special spaces (400 `invalid_name`).
- **Remove.** `DELETE /api/account/passkeys/{id}` needs a step-up. The last
  passkey cannot be removed (409 `last_passkey`): every account keeps one.
  Removing a passkey does not end the sessions it signed in; **Sign out
  other sessions** below does.

When the answer to an add, a rename or a removal is lost after the request
left, or does not confirm the change (a removal answers `{"removed": true}`),
Settings does not say that nothing changed: it reads the list again, keeps
the controls disabled until that read ends (also a read that starts when
the holder comes back to Account), shows the name the server kept, and asks the holder to check it before a new
attempt. A pending removal closes when a new read leaves one passkey.

Each challenge is stored in `prks.session_ceremonies`: one row for each
session, with its purpose (`step_up` or `add_passkey`), for five minutes.
The first answer deletes the row in its own transaction, so no challenge is
answered twice, and a new request replaces the row. A change of passkeys or
recovery codes locks the session row, then the account row, then the
account's passkeys, and checks the step-up again under those locks.

**Step-up.** Some actions need a fresh proof of a second factor in the
last five minutes (`STEP_UP_WINDOW`), in addition to the session:

| Action | Route |
| --- | --- |
| Download a backup | `GET /api/backups/download` |
| Restore a backup | `POST /api/backups/restore` |
| Change members: add, change a role, remove, disable, enable, new code | every mutation under `/api/members` |
| Add or remove a passkey, make new recovery codes | the routes above |

Two proofs set `prks.sessions.stepped_up_at`:

- **A fresh sign-in.** The second sign-in step, with a passkey or with a
  recovery code after the right password, counts for five minutes. This is
  how a holder who lost every passkey adds a new one.
- **A step-up in a running session.** `POST /api/account/step-up/options`
  and `POST /api/account/step-up` prove a passkey with user verification.
  A recovery code cannot step up a running session.

A route that needs a step-up refuses an older proof with 403
`step_up_required`. `authorize` checks it after the capability, so a member
without the right gets `forbidden` first, and checks it again in the
transaction that does the work, with the clock read after the lock waits.
Settings keeps that order: before it asks for a passkey for a backup, it
reads the session's role and tells a reader or an editor that backups are
for owners. A restore checks it once more when its run starts, under the Library row
lock. The restore moves the staged upload in one rename, so it starts at
once, and syncs both directories under the file lock; after a refusal the
upload goes back the same way, and the same token restores
after a new step-up. When the upload cannot go back, the restore answers
507 `staged_lost` instead, still records the refusal, and Settings asks
for the backup file again. Settings then asks the browser for a passkey and
sends the same request again, with the same request key.

Refusals and their events:

| Where it is refused | Answer | Event |
| --- | --- | --- |
| Request admission | 403 `step_up_required` | `access.refused` |
| The route's own transaction (`authorize` again, or a restore at its run start) | 403 `step_up_required` | `access.refused` |
| A passkey or recovery-code change (`account_factors`) | 403 `step_up_required` | the change's own event, `refused` with `step_up_required` (`auth.passkey_add`, `auth.passkey_remove`, `auth.recovery_codes`) |
 A backup download
is a link that cannot be sent again, so Settings steps up before it asks
for the archive unless at least four minutes of the step-up are left, and
again before it opens the link when less than ten seconds are left. Stop
during either step-up, or while Settings reads how long the step-up has
left, ends the backup and closes an open passkey prompt. When a step-up request meets an ended session or a server failure, Settings
says to sign in again or to try again; nothing changed. A step-up counts
only when its answer names the time left; any other answer gets the same
try-again message, and Settings opens no link. **Sign out a member's
sessions** keeps the owner's password check and needs no step-up. Whoever
lost every passkey signs out, signs in with a recovery code and adds a
passkey within five minutes. A `loopback-owner`
instance has no sessions, so no action asks for a step-up there.

**A lost passkey.** A password reset keeps every passkey: a code for a
forgotten password changes only the password. Whoever lost every passkey
and every recovery code asks the host operator:

```bash
python -m backend.domain.identity.admin reset-passkeys <login> --root /path/to/data-root
```

It deletes the account's passkeys, recovery codes and waiting sign-ins,
ends every session and login device and prints a one-time code. The holder
adds a new passkey with it on the sign-in page. A Library owner cannot
remove another account's passkeys.

## Changing and resetting a password

**Change (signed in).** Settings > Account > Change password sends
`POST /api/account/password` `{"current_password", "new_password"}`. The
attempt is counted under the user's `reauth:` key of the login limiter
before the current password is checked. That key has the account limit and
counts the attempts of every session of the user, so a stolen session cannot
guess the password faster than a login could. Sign-in attempts never count
under it, so a sign-in lockout does not stop a signed-in owner from changing
the password. A correct current password clears the `reauth:` count. The
new password MUST differ from the current one (400 `password_refused`,
`password_unchanged`). The write transaction locks the user row and then
checks that the session is still live; a session that ended in the meantime
gets 401 and nothing is written. A correct current password and an accepted
new one commit in one transaction: the new hash, every session of the user
revoked, every login device forgotten and the `acct:` and `reauth:` counts
cleared. The browser that made the change gets a new session cookie and
stays signed in; every other browser must sign in again with the new
password. A wrong current password (403 `current_password_invalid`) or a
refused new one (400 `password_refused`) changes nothing. When two changes
race, the first to commit wins and the other gets 409 `password_changed`
without any write.

**Reset (forgotten password).** PRKS sends no e-mail yet. The person gets
a one-time code (72 h, single use; a new code replaces the earlier one)
and chooses the new password with it on the sign-in page (**Set up with a code**). Two people can issue a code: the Library owner in
Settings > Members, for an account that belongs to that Library alone
("Accounts and members"), and the host operator, for any enabled account:

```bash
python -m backend.domain.identity.admin reset-password <login> --root /path/to/data-root
```

The command prints the code once and refuses an unknown login and a
disabled account. Like `unlock-login`, it first checks that the database
is the one paired with that data root. Issuing a code changes nothing
else: the current password, sessions and login devices stay valid, so a
code never locks anyone out.

`end-sessions` alone does not contain a compromised password: whoever
knows it can sign in again, and a password change from that session
deletes the outstanding code. For a suspected compromise:

1. Disable the account. The host operator uses `disable-account`.
   Another owner can use Settings > Members only for an account that
   belongs to this Library alone (`account_shared` otherwise). A disable
   ends every session and login device and refuses every sign-in. It is
   refused with `last_owner` when a Library the account owns has no
   other enabled owner with a password and a passkey. First give such an
   owner the role in each of those Libraries: `set-role` for a member,
   `add-member` for an existing account outside the Library. A new
   account has neither: create it in Settings > Members, and its holder
   sets a password and adds a passkey with the setup code before you
   retry the disable. An account after `reset-passkeys` also counts only
   once its holder has added a passkey with the new code.
2. Contact the holder. Then re-enable the account and issue the code in
   one step after the other, and give the code to the holder at once. A
   disabled account gets no code, so the re-enable comes first.
3. The holder spends the code at once. Until then the old password still
   works, but a sign-in with it also needs one of the account's passkeys
   or recovery codes. When those may be compromised too, the operator
   uses `reset-passkeys` instead of `reset-password`: it removes them and
   issues the code in one step.

Spending the code writes the new password (the policy
applies; the current password is accepted too), ends every session and login device of the account and clears
its `acct:` and `reauth:` counts. The code is not a password and no
session starts on it. Access to the host is the operator's proof of
identity. A reset never removes a passkey; only `reset-passkeys` does.

## Attempt limits

Every password login is counted before the password is checked. The
count stays until the passkey step succeeds, so a refused passkey or
recovery code costs one attempt as a wrong password does. A login over
a limit is refused with HTTP 429 and a `Retry-After` header until its window
ends, without any password check. The window starts at the first attempt and
lasts 15 minutes by default.

| Counted under | When | Default limit |
| --- | --- | --- |
| the account (`acct:`) | a browser that is not a known login device for that account, from any address | 5 per window |
| the client address (`ip:`) | the same logins, by address; an IPv6 address counts by its `/64` | 20 per window |
| the login device (`dev:`) | a browser presenting a valid login-device cookie for the account it names | 5 per window |
| the signed-in user (`reauth:`) | a current-password check of a password change, from every session of the user | the account limit |

A successful login clears the account or device count that gated it, never
the address count. A browser the owner has signed in from before is counted
only under its device, so a guessing campaign against the account never
locks the owner out of it.

Wrong passwords, unknown logins, disabled accounts and accounts without a
password all get the same answer (`invalid_credentials`) and cost the same
Argon2id work, so the answer never tells whether an account exists.

### Before changing the Argon2id parameters

The parameters are pinned in `backend/domain/identity/passwords.py`
(`PARAMETERS`, the RFC 9106 low-memory profile). Every stored hash today uses
them, so failed logins cost the same whether or not the account exists.

Changing them is a known future risk, deferred on purpose (#677 review), not a
false positive. A stored hash keeps its old parameters until its account's
next successful login. A failed login for a missing account costs what the
new parameters cost. A wrong password against an account that has not been
rehashed yet would take a different time, which reveals that the account
exists. Rehashing at the next successful login does not close that gap.

A parameter change therefore requires, before it ships:

- a separate security review of the migration;
- tests that measure failed-login timing for accounts with old and new
  hashes and for missing accounts, and show they cannot be told apart.

### Settings

| Variable | Default | Range |
| --- | --- | --- |
| `PRKS_LOGIN_WINDOW_SECONDS` | `900` | 1 to 86400 |
| `PRKS_LOGIN_ACCOUNT_LIMIT` | `5` | 1 to 10000 |
| `PRKS_LOGIN_ADDRESS_LIMIT` | `20` | 1 to 10000 |
| `PRKS_LOGIN_DEVICE_LIMIT` | `5` | 1 to 10000 |
| `PRKS_TRUSTED_PROXIES` | empty | addresses or CIDR networks, comma- or space-separated |
| `PRKS_SESSION_IDLE_MINUTES` | `60` | 1 to 60 |
| `PRKS_SESSION_MAX_HOURS` | `24` | 1 to 24 |

An unusable value is refused when the settings are read, never replaced by a
default.

**Behind a reverse proxy**, list the proxy in `PRKS_TRUSTED_PROXIES`.
Otherwise every login counts under the proxy's address and 20 failed logins
from anyone block everyone. `X-Forwarded-For` is read only when the
connection comes from a listed proxy, walking the header from the right past
listed hops, so a client cannot pick its own address.

### Unlocking an account

When the account limit is tripped and the owner needs to sign in from a new
browser, run on the host:

```bash
python -m backend.domain.identity.admin unlock-login <login> --root /path/to/data-root
```

Like every command that changes data, it first checks that the database is
the one paired with that data root (and records a start), so it refuses a
copied, restored or foreign database. Add `--testing` for a disposable
testing instance.

It clears only that account's count; address and device counts stay. The
login is matched the way sign-in matches it (case and spacing do not matter).
An unknown login is refused with exit status 1.

## Login devices

A successful password login sets a `prks_login_device` cookie (256-bit random
token; `HttpOnly`, `SameSite=Strict`, `Path=/`, one year). Only the sign-in
handler reads it. The database keeps only its SHA-256. Each successful login replaces
it with a new one; a token is accepted only for its own account and for one
year from when it was issued. A token is replaced only once: when two logins
present it at the same time, only the first signs in. The other is refused
with `invalid_credentials` and nothing changes, as is a login whose token is
revoked while its password is checked; signing in again then counts as a new
browser.

## Sessions

A session cookie `prks_session` (256-bit random token; `HttpOnly`,
`SameSite=Strict`, `Path=/`) names one row of `prks.sessions`, which keeps
only the token's SHA-256.

### Cookie names under HTTPS

When the request is HTTPS (an `https` `PRKS_PUBLIC_ORIGIN`, or PRKS's own
TLS), both cookies are `Secure` and carry the `__Host-` prefix:
`__Host-prks_session` and `__Host-prks_login_device`. A browser accepts a
`__Host-` cookie only from this exact host, over HTTPS, with `Path=/` and no
`Domain`. A sibling host or a plain-HTTP response therefore cannot plant or
replace one. Under HTTPS the server reads only the prefixed names and
ignores the bare ones.

Plain HTTP keeps the bare names without `Secure`. Browsers do not accept a
`__Host-` cookie over plain HTTP, `http://localhost` included in Chrome.
This is exception E1 in `docs/asvs-verification.md` §4.1, accepted by the
maintainer for verified loopback-only deployments only.

### HTTPS is required beyond loopback

Password sign-in (`PRKS_AUTH=session`) starts in one of three shapes, and
refuses to start in any other (exit status 2, with a message naming the
settings to change):

| Shape | Settings | Plain-HTTP requests answered from |
| --- | --- | --- |
| PRKS's own TLS | `PRKS_TLS_CERT_FILE`, `PRKS_TLS_KEY_FILE` | none: PRKS speaks only HTTPS |
| HTTPS reverse proxy | `PRKS_PUBLIC_ORIGIN=https://…` and `PRKS_TRUSTED_PROXIES` | the trusted proxy addresses only |
| Loopback-only direct run (E1) | `--host 127.0.0.1` or `--host ::1`; no public origin, no trusted proxy | a loopback peer that sends no forwarded header |

An `http` public origin, a public origin without a trusted proxy, and plain
HTTP on any other bind are refused. Docker Compose binds every container
interface, so it always needs one of the first two shapes. Any other
plain-HTTP request to `/api/` gets 403 `https_required` before it is
authenticated or counted. `Forwarded`, `X-Forwarded-For`,
`X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Real-IP` on plain HTTP mean
a proxy is in between, so outside the proxy shape they refuse the request;
they never enable plain HTTP. `Host` and `Origin` checks, sign-in and
authorization stay on in every shape.

### Session lifetime

A session ends at the first of:

- `PRKS_SESSION_IDLE_MINUTES` (default 60) without use;
- `PRKS_SESSION_MAX_HOURS` (default 24) after sign-in, however often it is
  used. Renewal never moves the expiry past this point. A lower value also
  ends older sessions at once;
- sign-out, a password change or reset, or `prks admin end-sessions`;
- its user is disabled, or its Library membership is removed.

The server enforces these limits. Each session lookup applies the
process's configured limits to the stored expiry, and stores an ended
deadline. Each web process also stores both limits in every live session's
expiry when it starts. So a lower value ends older sessions at once, also
sessions that another process made under a higher value during a rolling
restart, and a later higher value never brings them back.

A use renews the stored expiry only when the last renewal is at least one
minute old, or half the idle limit when that is shorter. This saves a
database write on each request. So a session can end up to that long
before the idle limit after its last use, never after it.

The session cookie is set once, at sign-in (or at a password change or
setup), with `Max-Age` equal to the maximum lifetime. Renewal moves only the server-side expiry and never sets the
cookie again, so a late answer from an earlier request cannot put back a
token that a password change or sign-out ended.

The limits follow NIST SP 800-63B-4. Every account signs in with a password
and a passkey, which is authentication assurance level 2 (AAL2). At AAL2,
reauthentication SHOULD happen at least once every 24 hours, and after at
most 1 hour without use. So these values are the defaults and also the
upper bounds of the settings. A deployment MAY shorten both.

### Concurrent sessions

A user MAY hold any number of sessions: one for each browser or device that
signed in. A new sign-in in the same browser revokes that browser's earlier
session. Every session is a separate row that sign-out, a password change
or reset, the user's own session list and `prks admin end-sessions` revoke
on their own.

### Seeing and ending your own sessions

Settings > Account lists every live session of the signed-in user, in every
Library: when it signed in, when it was last used and when it ends at the
latest, with "This browser" on the one that asks
(`GET /api/account/sessions`). Each row also names its device (below). The user can sign out one session or every
other one (`POST /api/account/sessions/end`). This needs the current
password, counted under the user's `reauth:` key as for a password change;
the write rechecks that the asking session is still live. The list, the
lookup and the end all use one effective deadline: the stored expiry, the
last use plus the idle limit and sign-in plus the maximum, whichever is
first. A session past it is not listed, a request to end it answers 404,
and the count of ended sessions holds only live ones; such a session is
revoked all the same. Ending a session does not forget login devices and
does not change the password.

**What a session stores about its device.** The sign-in stores three facts
with the session row (`backend/domain/identity/session_device.py`):

- the browser: Chrome, Edge, Firefox, Opera, Safari or Samsung Internet;
- the system: Android, ChromeOS, Linux, Windows, iPad, iPhone or macOS;
- whether **Trusted device** was on.

The browser and the system come from the `User-Agent` header. PRKS stores
only one of these names, never the header, a version, a device model or an
address. An unknown value stays empty, and a session with neither name shows
"Unknown device". The facts are labels for the user: a client can send any
header, so no rule and no refusal uses them.

The user can name a device in the list (`PATCH
/api/account/sessions/{id}` with `{"name"}`, at most 60 characters; an empty
name removes it). The name is stored with the session and with the login
device of that browser, so the next sign-in there shows it again. A password
change or reset deletes the login devices: the sessions that go on keep
their names, and the next sign-in starts without one.

An owner sees the browser, the system and trusted or shared for the
sessions of the other members of the Library (Settings > Members), not the
names that members give. The rows go when `sessions.prune` deletes the ended
session. Backups and logs hold none of these values.

**Sign out** is an icon button in the sidebar header on every page of a
password sign-in (in the drawer on narrow screens), and Settings > Account
has **Sign out of this browser**. Both first ask every open tab to leave,
as a tab close does, so an unsaved editor can keep the user on the page with
the session untouched. Then they end the server session and retire every
open page of this browser's sign-in, and reload to the sign-in page.
In `loopback-owner` mode neither is shown, because there is no session.

### Security notices

PRKS sends no mail, so it tells the account holder in the app
(`backend/domain/identity/account_notices.py`). These events write a notice
to the account. A change writes it in the transaction that makes the
change. A refused sign-in changes nothing, so it writes the notice in its
own transaction, as the last part below says:

| Notice | When |
| --- | --- |
| Failed sign-ins | A sign-in that names an enabled account is refused at the password step: a wrong password, or a right password without a Library to sign in to or without a passkey (after an operator passkey reset, until the holder spends the code). An attempt over a limit is not counted: the limit already stopped it |
| Sign-ins with no second step | The right password, then a refused passkey or recovery code, an answer after the 5 minutes, or no answer at all (found at the account's next sign-in or by `sessions.prune`) |
| Sign-ins from a new browser | A finished sign-in without a known login device, when the account already has another login device younger than one year. The first browser of a new account is no notice |
| Password changed | A change in Settings > Account |
| Password set with a code | A one-time code spent on an account that has a passkey. A spend that registers the first passkey (a new account, or after `reset-passkeys`) is no notice |
| Passkey added, passkey removed, new recovery codes | Changes in Settings > Account |
| Passkeys reset | `prks admin reset-passkeys` |

Each kind is one row with a count and the times of the first and the last
event. A waiting sign-in that is found expired later counts at its expiry
time. The second step of a sign-in reads the notices before it writes its
own, and the dialog shows them before the Library opens, under "Recent
security notices". **Continue** dismisses them (`POST
/api/account/notices/dismiss`); when that fails, the sign-in goes on and the
notices stay. Settings > Account lists the notices (`GET
/api/account/notices`) with **Dismiss notices**. Each notice has a version
that changes on every repeat. A dismissal names the versions shown, so a
notice written or repeated after the read stays. A page does not show a kind
it does not know, and does not dismiss it.
A notice is not shown 90 days after its last event, and `sessions.prune`
deletes it.

A refused sign-in writes its notice with one statement that looks up the
login name, for an unknown login too: the notice write is one statement for
every login name. Only an enabled account adds the notice row. A failure to
store the notice never changes the answer.

### Ending sessions from the host

```bash
python -m backend.domain.identity.admin end-sessions <login> --root /path/to/data-root
python -m backend.domain.identity.admin end-sessions --all --root /path/to/data-root
```

The first form signs out every browser of one account; the second signs out
every account. Use it for a lost or shared device, or a suspected stolen
session cookie. Passwords and login devices stay. Like every command that
changes data, it first checks that the database is paired with that data
root. Add `--testing` for a disposable testing instance.

The worker runs the `sessions.prune` job once an hour. It deletes expired
and revoked sessions, expired waiting sign-ins, attempt windows that started
more than 1 day ago and login-device tokens older than a year. A
login-device token that a waiting sign-in names, or that a sign-in used in
the last five minutes, stays, so the answer can still replace it.

## Accounts and members

The Library owner manages who may use the Library through `/api/members`
(`backend/domain/identity/members.py`):

- **Create an account.** The owner names a login, a display name and a
  role. The account has no password. The owner gets a one-time setup code,
  shown once, and hands it to the person. The code expires after 72 hours.
  The person sends the code with the password they choose to
  `POST /api/account/setup`, together with the account's first passkey
  ("Passkeys"); the password policy applies. Only then can they sign in. A lost or expired code is replaced:
  the owner asks for a new one, and the old one stops working. An answer
  that a request key replays never shows the code again, and the same
  request key never issues a second code. An answer with a code is
  `Cache-Control: no-store`. A password set any other way deletes the
  code.
- **Reset a forgotten password.** The owner issues the member a new
  one-time code in the same way. The member spends it at
  `POST /api/account/setup` and chooses the new password; the owner never
  sees or chooses it. Until the code is spent, the current password,
  sessions and login devices stay valid, so an issued code locks nobody
  out. Spending it ends every session and login device of the account and
  clears its sign-in limits. The code accepts the current password too: a
  refusal would tell the holder, who may be the owner, the member's
  password. The owner never issues a code for their own
  account: they change their password in Settings, and an owner who forgot
  it needs another owner or the host operator. Adding the account to
  another Library deletes its outstanding code.
- **Where the code goes.** PRKS has no mail delivery yet, so the owner
  sees the code once in Settings > Members and hands it over. The person
  enters it on the sign-in page (**Set up with a code**) together
  with the new password, in one step: the code is never a password and no
  session starts on it. When SMTP delivery exists, a code will go to the
  account's address by email and the owner will not see it; without SMTP
  the shown code stays the method.
- **Change a role.** A lower role ends the member's sessions in this
  Library at once; they sign in again with the new role.
- **Remove a member.** The membership and its sessions end. When the
  account has no Library left, its login devices and setup code go too.
- **Disable or re-enable an account.** A disable ends every session and
  login device of the account and deletes its setup code. Re-enabling
  revives nothing: earlier sessions stay ended.

Every change is refused when it would leave the Library without an owner
who can sign in: enabled, with a password and a passkey (`last_owner`). An
owner who has not set them up yet does not count. An owner never disables their own account
(`own_account`). An account can belong to several Libraries, so one owner
never disables, re-enables or issues a password code for an account that also
belongs to another Library (`account_shared`); the host operator does.
An owner never sees or reaches the members of another Library: any other
account id answers `not_found`. A `loopback-owner` testing instance acts as
its one owner and does not start with several, so there the owner grants
no other account the owner role and does not re-enable another owner
(`one_owner`).

The host operator's commands are the recovery path, for example when the
only owner lost access:

```bash
python -m backend.domain.identity.admin add-member <login> --library <id> --role <role> --root /path/to/data-root
python -m backend.domain.identity.admin set-role <login> --library <id> --role owner --root /path/to/data-root
python -m backend.domain.identity.admin remove-member <login> --library <id> --root /path/to/data-root
python -m backend.domain.identity.admin disable-account <login> --root /path/to/data-root
python -m backend.domain.identity.admin enable-account <login> --root /path/to/data-root
```

They keep the same rules, except that the operator acts on any Library and
on shared accounts. Each change is a security event (`docs/security-events.md`).

The boundary of these commands is the host shell. Who can run them can
already read the data root and the database credentials, so the commands
do not ask `authorize()`: an admin context gets every instance capability
without a check. They enter the identity administration scope directly,
the same way as the other host identity commands, because the served
application MUST NOT build an admin context
(`tests/pg/test_identity_hardening.py`). Accepted by the maintainer on
2026-12-14.

## Sign-in modes

| Variable | Values |
| --- | --- |
| `PRKS_AUTH` | `session` (the default), or `loopback-owner` (the default of `--testing`; a testing instance on a loopback bind only) |
| `PRKS_DATABASE_URL` / `PRKS_DATABASE_URL_FILE` | the PostgreSQL database; required by both modes |
| `PRKS_PUBLIC_ORIGIN` | the origin browsers use behind an HTTPS reverse proxy, such as `https://prks.example.org` |

Before it opens its storage root, the server runs the same start check as
every PostgreSQL process (`docs/postgresql-architecture.md` §11.1): it refuses
to start, with exit status 2, when the database belongs to another root, is a
stale copy, is a testing database started without `--testing` (or the
reverse), has no completed setup (`docs/admin-bootstrap.md`), or holds more than one
Library (0.8 serves one Library per instance). The web process then holds the
root's lease shared for its whole run, beside `worker`, `migrate` and any
other web process (`docs/storage-architecture.md`). Login attempt counts live
in PostgreSQL, so the limits hold across processes.

**`session`.** Every `/api/` route needs a `prks_session` cookie, except
the sign-in steps and the code routes below. Sign-in has two steps
(see "Passkeys" above); `docs/api/openapi.json` gives every field. The
server itself answers these identity routes:

| Route | Answer |
| --- | --- |
| `POST /api/login` `{"login", "password"}` | 200 `{"signed_in": false, "passkey": <options>}` with the `prks_sign_in` cookie (five minutes, one use) and no session; 401 `invalid_credentials`; 403 `passkey_setup_required` (the account has no passkey: spend a one-time code first); 429 `too_many_attempts` with `Retry-After`; 503 `unavailable` |
| `POST /api/login/passkey` `{"credential"}`, `POST /api/login/recovery` `{"code"}` (with `prks_sign_in`) | 200 with the session cookie, a new login-device cookie and the session (a recovery code adds `recovery_codes_left`); 401 `passkey_refused`, `recovery_code_invalid` or `sign_in_expired`: sign in again from the password. Every answer of the second-step handler clears `prks_sign_in`, also a 400 `invalid_request` for an empty body or a missing or wrong field: start again with the password. A request refused before the handler reads its body (for example a 403 `origin_not_allowed`, or a body that is not JSON, too large or of another media type) leaves the cookie unchanged until it expires |
| `POST /api/account/setup/passkey` | the first-passkey options for a one-time code; the code stays unused, and a new request replaces the challenge. No session needed |
| `POST /api/account/setup` | sets the password and adds the first passkey when the account needs one; success spends the one-time code (see "Passkeys" above). No session needed |
| `GET /api/session` | 200 `{auth_mode, instance_id, user: {id, display_name}, library: {id, name, role, epoch}, expires_at}`, or 401 `not_authenticated` |
| `POST /api/logout` | 200; the session is revoked and its cookie cleared |
| `POST /api/account/password` `{"current_password", "new_password"}` | 200 with a new session cookie (see "Changing and resetting a password"); 400 `password_refused` with `reason`; 403 `current_password_invalid`; 409 `password_changed`; 429 `too_many_attempts` |

**The browser's sign-in page.** A page whose first `GET /api/session`
answers 401 shows one sign-in dialog over the application
(`frontend/js/sign-in.js`, through `prksBrowserScope.signIn`): Login,
Password and Sign in. A right password moves the dialog to the passkey step,
which asks the browser for the passkey at once and also takes a recovery
code; **Set up with a code** spends a one-time code. A refused step shows a
fixed message (wrong login or password, a passkey or recovery code refused,
too many attempts with the `Retry-After` wait, PRKS not answering) and clears
the password; a finished sign-in reloads the page, so the browser scope and
every store bind to that account from the start. An unreachable
server, a page bound offline and `loopback-owner` never show it.

**Trusted and shared devices** (#1784). The dialog has a **Trusted device**
box, off by default. The choice is recorded for the account that the
sign-in answer names; an account with no choice recorded is shared. A
shared device keeps nothing of the account after
sign-out: sign-out removes the account's offline copy, PDF caches, layouts,
queue and recovery copies from the browser, after it shows the unsent work.
It opens no account while PRKS does not answer, and every start that
finds nobody signed in removes the caches and the autosaved layout of an
account whose session ended without a sign-out, also a layout that a tab
still open on that account wrote after an earlier cleanup. Its unsent work and its
saved workspaces wait for that account's next sign-in: the server has no
copy of them. A trusted device keeps the account's data after sign-out and
opens it offline (accepted exception E3, `docs/asvs-verification.md`). For
a lost trusted device, end its session from another browser (Settings >
Account) or with `end-sessions` below: that stops sync, but the offline copy
on the device stays readable to whoever holds the browser profile.

**`loopback-owner`** is for development and local testing. Every request acts
as the one owner through an ordinary server-side session that never leaves
the process; there is no login or logout. The server does not start when the
database has no enabled owner or several. The server refuses to start in this
mode unless it is a testing instance (`--testing`) bound to a loopback
address (`--host 127.0.0.1` or `--host ::1`), and it answers no peer that is
not a loopback address.

### What every other route needs

They are checked in this order, and the first failure answers:

1. A live session for the Library this server serves (401
   `not_authenticated`).
2. For a change to Library content, the `PRKS-Library-Epoch` header, exactly
   once, as a whole number from 1 to 9223372036854775807 (the largest
   PostgreSQL `bigint`) without sign, spaces or leading zeros (400
   `LIBRARY_EPOCH_REQUIRED`). Its format says nothing about the Library.
   Reads, browser error reports and sign-in routes take no epoch.
3. The route's capability under the current membership (403 `forbidden`):
   reading needs a reader, changing Library content an editor, backups and
   Library settings the owner. A changed role or a removed membership applies
   to the next request.
4. Only then, so that only an authorized user learns the Library's state:
   the Library not under maintenance (503 `MAINTENANCE`), and the header
   equal to the Library's current epoch (409 `LIBRARY_EPOCH_CHANGED`). A
   signed-out user or a reader sending a stale epoch gets 401 or 403, never
   409.

Admitted responses carry the Library's epoch in `PRKS-Library-Epoch`.

### What admission covers

Admission is its own transaction: it authorizes the request and checks the
epoch, then commits before the route runs. The route's Library work then
runs in its own `library_query` or `library_command` transactions, which
authorize again and, for a command, check the epoch up to its commit:

- A sign-out, a demotion, a removed membership, a disabled account, a
  maintenance flag or a restore that commits after admission refuses the
  route's next command; the server answers it as admission would
  (`route_failure` in `backend/api/session.py`).
- Admission does not check which rows a route touches; every command and
  query owns its Library predicates (`library_scope`). The server serves
  exactly one Library: it refuses to start with several, and a session for
  any other Library is nobody (401).
- The browser sends no device id, so device ownership is not part of HTTP
  admission yet.

### Cross-site requests

Every `/api/` change (sign-in and sign-out included) must come from the PRKS
page itself: `Sec-Fetch-Site`, when sent, must be `same-origin`, and the
`Origin` header must be the expected origin. Without an `Origin`,
`Sec-Fetch-Site: same-origin` is required. The expected origin is
`PRKS_PUBLIC_ORIGIN` when set (and then only it), otherwise
`https://<the Host the request was sent to>` when PRKS served the request over
its own TLS (`PRKS_TLS_CERT_FILE`, [docs/https.md](https.md)) and
`http://<the Host>` otherwise. `X-Forwarded-Host`,
`X-Forwarded-Proto` and `Forwarded` are never read. Anything else gets 403
`origin_not_allowed` before the request is counted or authenticated.

Cookies are `Secure` and `__Host-` prefixed when `PRKS_PUBLIC_ORIGIN` is an
`https` origin and when PRKS serves HTTPS itself; every response over PRKS's own TLS also sends
`Strict-Transport-Security: max-age=31536000; includeSubDomains` (see [https.md](https.md)). The public origin's host
is accepted as a request host without listing it in `PRKS_TRUSTED_HOSTS`.
