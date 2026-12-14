# ASVS 5.0.0 verification matrix

This document maps PRKS to every Level 1 and Level 2 requirement of the
OWASP Application Security Verification Standard 5.0.0. It records the
evidence, the gaps, the proposed exceptions and the ranked remaining work.
The threats, trust boundaries and inventories are in
[`threat-model.md`](threat-model.md). The coding rules are in
[`secure-coding.md`](secure-coding.md).

**This is not a compliance claim.** PRKS does not meet ASVS Level 2 today.
§2.4 gives the counts.

## 1. Baseline

| Item | Value |
| --- | --- |
| Standard | OWASP ASVS 5.0.0 (`OWASP_Application_Security_Verification_Standard_5.0.0_en.json`, release `v5.0.0_release`). Cite a row as `v5.0.0-<id>`, for example `v5.0.0-6.2.1`. |
| Target | Level 2, approved by the maintainer on 2026-12-10 as the PRKS 1.0 target. The exceptions E1 to E13 in §4 are proposals until the maintainer accepts each one. |
| Supporting guidance | OWASP Cheat Sheet Series; NIST SP 800-218 (SSDF 1.1); NIST SP 800-63B-4 (identity and sessions); IBM Security and Privacy by Design (lifecycle) |
| Assessed commit | `c52979e3d9692fdd8525cc6cb019be13829a90b6` (master, 2026-12-10, after #1790) |
| Deployments | D1 to D5 in `threat-model.md` §2. The rows below assume D4 (behind an HTTPS reverse proxy) unless a row says otherwise. |
| Scope | Server process roles, PostgreSQL schema and roles, data root, browser application and offline stores, build and release pipeline. Planned 1.0 features are rated **Planned** with their owner. |
| Out of scope | Native apps, browser extension, installer, S3, MCP (after 1.0; `threat-model.md` §6.13) |

### 1.1 Method

- Each requirement was read against the code at the assessed commit. The
  evidence column names the component that holds the control and the test
  that fails without it. A document, a closed issue or a green CI run alone
  was not taken as evidence.
- Callers were traced from the HTTP route table, durable sync, the job
  runner and the admin CLI to the canonical owners in `secure-coding.md` §3.
- Where a control has no automated test, the row says "review" and names
  what was read.

### 1.2 Status values

| Status | Meaning |
| --- | --- |
| Verified | The control exists, and a test or a reproducible check shows it. "Verified (review)" means code review only: no automated test guards it. |
| Partial | Part of the requirement holds. The remaining column says what does not. |
| Missing | No control. |
| N/A | The requirement does not apply. The row gives the reason. |
| Not verified | A control may exist, but this assessment could not check it. |
| Planned | The feature that the requirement governs is not built yet. The owner issue carries the requirement. |

## 2. Evidence run for this assessment

All runs used disposable synthetic instances. No production system, real
data or external target was probed.

### 2.1 Existing security tests (local, Python 3.14.6, PostgreSQL 18.7)

| Suite | Result |
| --- | --- |
| `scripts/test-postgres` with `tests.pg.test_login`, `test_login_limiter`, `test_sessions`, `test_http_session`, `test_authorization`, `test_http_authorization_matrix`, `test_library_isolation`, `test_http_admission`, `test_http_trust`, `test_identity_passwords`, `test_restore_staging`, `test_web_setup`, `test_http_processing`, `test_http_request_fuzz_regressions`, `test_http_backup_stage` | 283 tests, OK (167 s) |
| `pytest` on `tests/test_person_image_fetch.py`, `test_pdf_text_bounded.py`, `test_web_asgi.py`, `test_web_routing.py`, `test_workflow_supply_chain.py`, `test_frontend_csp.py`, `test_logging_privacy.py`, `test_secure_coding_policy.py`, `test_markdown_security.py`, `test_pdf_linearize_durability.py` | 232 passed, 934 subtests passed |
| `tests/test_log_config.py` | OK under `unittest` (the project runner). Under `pytest` one test fails because pytest installs its own log formatter: a runner artifact, not a defect. |

`tests/test_web_asgi.py` needs the built frontend (`python
scripts/build_frontend.py`); without it, one static-file test fails.

### 2.2 Focused checks

| Check | Result |
| --- | --- |
| TLS server defaults (`uvicorn.config.create_ssl_context` with PRKS's arguments, OpenSSL 3 in the build container) | Minimum TLS 1.2; 17 suites, all TLS 1.2 AEAD or TLS 1.3; no CBC or SHA-1 suites. PRKS sets no explicit minimum or cipher list, so the result depends on the image's OpenSSL. |
| h11 framing with both `Content-Length` and `Transfer-Encoding: chunked` | h11 frames the message by `Transfer-Encoding`. PRKS closes the connection when body bytes stay unread (`dispatch.finalize`). PDF uploads refuse `Transfer-Encoding`. |
| Sign-out control in the browser UI | At the assessed commit `browser-scope.js` had `signOut()` and no UI code called it. #1783 added the controls (row 7.4.4). |
| Static search for dangerous sinks | 89 `innerHTML`/`insertAdjacentHTML` writes in `frontend/js`, 63 `v-html` slots in `frontend-app/src` (`vue/no-v-html` is off). No `eval` or `new Function` outside tests and vendored code. No `window` `message` listener. No user-built regular expression. |

### 2.3 Database privilege probe

Disposable PostgreSQL 18.7 cluster. The `prks` role was created as
`docker/postgres/initdb/10-prks-role.sh` does (`NOSUPERUSER NOCREATEDB
NOCREATEROLE NOBYPASSRLS`, database owner). `backend.db.migrate.migrate()`
applied the schema as `prks`.

- 70 tables in schema `prks`, all owned by `prks`; 59 have `FORCE ROW LEVEL
  SECURITY`.
- As `prks`, inside a rolled-back transaction: `ALTER TABLE prks.works NO
  FORCE ROW LEVEL SECURITY` and `ALTER TABLE prks.works DISABLE ROW LEVEL
  SECURITY` succeed, and `CREATE TABLE prks.probe` succeeds.

So forced RLS bound the runtime role, but the runtime role could remove
it. This was defense in depth, not an exploitable path by itself: an
attacker first needed SQL execution as `prks`. #1789 closed it: the schema
owner `prks_owner` owns every object, and the runtime role `prks` is a
member of `prks_runtime` with data access only. As the runtime role, the
same statements now fail, and so do `DROP POLICY`, `CREATE SCHEMA` and
writes to `prks.schema_migrations` (`tests/pg/test_runtime_privileges.py`;
the Compose acceptance run checks the deployed roles,
`scripts/ci/test_postgres_compose.sh`). T-AUTHZ-5.

### 2.4 Summary

| Status | L1 | L2 | Total |
| --- | --- | --- | --- |
| Verified | 40 | 65 | 105 |
| Partial | 14 | 43 | 57 |
| Missing | 1 | 6 | 7 |
| N/A | 13 | 63 | 76 |
| Not verified | 2 | 1 | 3 |
| Planned | 0 | 5 | 5 |
| **Total** | **70** | **183** | **253** |

Of the 177 applicable rows, 105 are verified (59%). The counts include the
rows that later changes closed or reopened (§7); the evidence runs in §2.1
to §2.3 are from the assessed commit. No suspected
vulnerability was found that needs a private advisory. The gaps are missing
hardening and missing features, all in public issues.

## 3. Matrix

Columns: ASVS id, level, status, evidence (component and test), remaining
work, owner issue. "TM" points to `threat-model.md`.

### V1 Encoding and Sanitization

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 1.1.1 | 2 | Verified | URL decoded once (`dispatch._url_holds_nul`, `parse_qs`); JSON decoded once (`dispatch.decode_json`). `tests/pg/test_http_request_fuzz_regressions.py` | | |
| 1.1.2 | 2 | Partial | Server: `json.dumps` at response time. Vue: template interpolation. Legacy JS builds HTML strings before `innerHTML` | Inventory the 89 legacy sinks and 63 `v-html` slots; guard them (ESLint rule or allowlist test) | #1780 |
| 1.2.1 | 1 | Partial | JSON and text responses typed; Vue escapes text; headers built from fixed values. CSP blocks inline script | Same sink inventory and guard as 1.1.2 | #1780 |
| 1.2.2 | 1 | Partial | Markdown links limited to `http`, `https`, `mailto`; images to `http`, `https` (`markdown-sanitize.js`, `tests/test_markdown_security.py`). oEmbed URL built with `quote` | Inventory frontend URL builders (`href` from data) outside Markdown | #1780 |
| 1.2.3 | 1 | Verified | No server-generated JavaScript; JSON only through `json.dumps` (`backend/web/http.py`) | | |
| 1.2.4 | 1 | Verified | Bound parameters; `psycopg` query types enforced by Pyright typed slice (covers `backend/`); identifiers through `psycopg.sql`; `.agents/checks/library-row-scope.md` | | |
| 1.2.5 | 1 | Verified | Every `subprocess.run` uses a fixed argv, no shell (`pdf_text.py`, `pdf_page_labels.py`, `pdf_linearize.py`, `root_binding.py`). `tests/test_pdf_text_bounded.py` | | |
| 1.2.6 | 2 | N/A | No LDAP | | |
| 1.2.7 | 2 | N/A | No XPath on untrusted input; CSL checks use fixed `ElementTree` paths | | |
| 1.2.8 | 2 | Planned | LaTeX not built | Secure processor configuration and an allowlist of commands: shell escape off with an empty restricted-command list, restricted file access (TM T-TEX-*). If the selected engine or a supported workflow cannot use a strict allowlist, the design gate MUST propose a justified exception under §4 | #1707, #51 |
| 1.2.9 | 2 | Verified (review) | No regular expression is built from user input (backend and frontend search: all `new RegExp` use constants) | | |
| 1.3.1 | 1 | Verified | Markdown preview through DOMPurify with tag, attribute and scheme allowlists (`frontend/js/markdown-sanitize.js`; Vue through `research-index/markdown.ts`). `tests/test_markdown_security.py` | | |
| 1.3.2 | 1 | Verified | CSP `script-src 'self' 'wasm-unsafe-eval'`: no `unsafe-eval`. No `eval`/`new Function` in PRKS code. `tests/test_frontend_csp.py` | | |
| 1.3.3 | 2 | Verified (review) | Log fields through `log_safety.py`; `Content-Disposition` names generated by the server; subprocess arguments are internal paths | | |
| 1.3.4 | 2 | Verified | No SVG accepted: uploads are PDF; remote images refuse `image/svg+xml` and re-encode to WebP or JPEG (`person_image.py`). `tests/test_person_image_fetch.py` | | |
| 1.3.5 | 2 | Verified (review) | Markdown sanitized (1.3.1). CSL styles are owner-only and validated; the page renders citeproc-js output as text runs without `v-html`; its HTML goes only to the clipboard (`features/citations/engine.ts`) | | |
| 1.3.6 | 2 | Partial | User URLs: public unicast only, pinned address, no redirects, port from URL (`person_image.py`). Fixed hosts for lookups. oEmbed follows redirects | Bring oEmbed under the same client (no redirects, bounded body) | #1788 |
| 1.3.7 | 2 | Verified (review) | The server builds no template from input. CSL import is owner-only and parsed as XML (see 1.3.5) | | |
| 1.3.8 | 2 | N/A | No JNDI (Python) | | |
| 1.3.9 | 2 | N/A | No memcache | | |
| 1.3.10 | 2 | Verified (review) | Logging uses `%` arguments; no format string comes from input | | |
| 1.3.11 | 2 | N/A | PRKS sends no mail | | |
| 1.4.1 | 2 | Partial | Python and TypeScript are memory safe. MuPDF, qpdf and Pillow (C and C++) parse untrusted files only in restricted children: Landlock, seccomp, resource limits, minimal environment, fail closed (`backend/runtime/restricted_process.py`, TM TB10). `tests/test_restricted_process.py` | The parsers themselves stay memory-unsafe code; confinement limits what an overflow can reach, it does not prevent one | #1785 |
| 1.4.2 | 2 | Verified | Integer bounds at the boundary: JSON numbers finite, `Content-Length` 19 digits, epoch 1 to `bigint` max (`request_context.parse_epoch`). `tests/pg/test_http_request_fuzz_regressions.py` | | |
| 1.4.3 | 2 | N/A | Managed runtimes; native libraries are covered by 1.4.1 | | |
| 1.5.1 | 1 | Verified (review) | CSL import refuses DTD declarations; stdlib `ElementTree` resolves no external entity (`custom_citation_styles.py`) | Add a negative test with an entity declaration | #1780 |
| 1.5.2 | 2 | Verified | JSON only; no `pickle`, YAML or `marshal` on input; secret token types refuse pickling (`secret_tokens.py`) | | |

### V2 Validation and Business Logic

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 2.1.1 | 1 | Verified | Typed contracts in `backend/api_contract/`, published as `docs/api/openapi.json`; family rules in `*_rules.py` | | |
| 2.1.2 | 2 | Partial | Cross-field rules live in `*_rules.py` docstrings and `docs/postgresql-architecture.md` | No index of combined-field rules; add one to the API contract docs | #1780 |
| 2.1.3 | 2 | Verified | Limits listed in TM §5.4, `docs/configuration-reference.md`, field limits (#370) | | |
| 2.2.1 | 1 | Verified | Every route body parsed against its contract; Schemathesis fuzzing (`tests/test_schemathesis_*`) and `tests/pg/test_http_request_fuzz_regressions.py` | | |
| 2.2.2 | 1 | Verified | Validation is server-side in contracts and rules; the browser repeats it only for feedback | | |
| 2.2.3 | 2 | Verified (review) | Domain rules check combinations (revisions, epoch, filing, roles) inside the command | | |
| 2.3.1 | 1 | Verified | Setup token flow, restore stages R0 to commit, processing import order. `tests/pg/test_web_setup.py`, `test_restore_*` | | |
| 2.3.2 | 2 | Verified | Limits enforced (field limits, 50 styles, upload sizes). `tests/pg/test_http_processing.py` | | |
| 2.3.3 | 2 | Verified | One transaction per command (`library_command`); keyed outcomes; `INV-DURABILITY-*` | | |
| 2.3.4 | 2 | Verified | Advisory and row locks, epoch fence. `tests/pg/test_http_concurrency.py` | | |
| 2.4.1 | 2 | Partial | Login and setup limits; bounded wait queue; body size limits; idle timeouts and absolute rate deadlines for JSON and upload bodies (`dispatch.read_json_body`, `TimedBody`, `tests/test_web_routing.py`) | No per-user limit for search, thumbnails, image fills, client error reports (TM T-API-4) | #1780 |

### V3 Web Frontend Security

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 3.2.1 | 1 | Partial | `nosniff` and CSP on every response; JSON typed | Raw PDF responses have no `Content-Disposition`, CSP `sandbox` or `Sec-Fetch-Dest` check (TM T-WEB-4) | #1786 |
| 3.2.2 | 1 | Partial | Vue text interpolation; `sign-in.js` builds nodes with text | Legacy `innerHTML` writes not inventoried (see 1.1.2) | #1780 |
| 3.3.1 | 1 | Partial (accepted exception) | Under HTTPS (an `https` public origin or PRKS's own TLS) both cookies are `Secure` with the `__Host-` prefix, and only prefixed names are read (`backend/api/session.py`). `tests/pg/test_http_session.py`, `tests/pg/test_http_admission.py` | Plain HTTP on loopback keeps bare, non-`Secure` cookies: E1, accepted 2026-12-10 (§4.1) | |
| 3.3.2 | 2 | Verified | `SameSite=Strict` on both cookies (`session._set_cookie`). `tests/pg/test_http_session.py` | | |
| 3.3.3 | 2 | Partial (accepted exception) | Under HTTPS: `__Host-prks_session` and `__Host-prks_login_device`, both `Path=/`, no `Domain`, `Secure`; a bare name is ignored. Only the sign-in handler reads the device cookie. `tests/pg/test_http_session.py` | Plain HTTP on loopback: E1, accepted 2026-12-10 (§4.1) | |
| 3.3.4 | 2 | Verified | `HttpOnly`; tokens only in `Set-Cookie`, never in a body. `tests/pg/test_http_session.py` | | |
| 3.4.1 | 1 | Partial | `max-age=31536000` on every response over PRKS's own TLS (`dispatch.HSTS_VALUE`). Behind a proxy (D4) the proxy sends it | No `includeSubDomains` (exception E2); document the proxy HSTS setting in `docs/https.md` | #1786 |
| 3.4.2 | 1 | Verified (review) | No `Access-Control-Allow-*` header anywhere; cross-origin calls are refused by Origin checks | | |
| 3.4.3 | 2 | Verified | Global CSP: `object-src 'none'`, `base-uri 'none'`, allowlist (`dispatch.CONTENT_SECURITY_POLICY`). `tests/test_frontend_csp.py` | | |
| 3.4.4 | 2 | Partial | `nosniff` on every response `finalize` writes and on the 503 busy answer. `tests/pg/test_server_api_freshness.py` | The row covers every response. Uvicorn's own 400 for an unparsable head (before dispatch, `docs/https.md`) and responses the D4 proxy writes are not covered. Check them on a disposable D4 deployment, or propose an exception for non-renderable error responses | #1786 |
| 3.4.5 | 2 | Verified | `Referrer-Policy: no-referrer`. `tests/pg/test_server_api_freshness.py` | | |
| 3.4.6 | 2 | Partial | `frame-ancestors 'none'` on every response `finalize` writes and on the 503 busy answer | Same scope gap as 3.4.4: the pre-dispatch Uvicorn 400 and D4 proxy responses | #1786 |
| 3.5.1 | 1 | Verified | Origin and `Sec-Fetch-Site` check on every `/api/` mutation, sign-in included (`session.origin_allowed`). `tests/pg/test_http_admission.py`, `test_http_trust.py` | | |
| 3.5.2 | 1 | N/A | PRKS does not rely on CORS preflight; 3.5.1 applies | | |
| 3.5.3 | 1 | Partial | Mutations use POST, PUT, PATCH, DELETE. Two GET routes fill a derived cache and fetch a URL (`/api/remote-images`, Person `profile-image`); `SameSite=Strict` keeps cross-site loads unauthenticated | Exception E4 (idempotent cache fill on GET) or require `Sec-Fetch-Site: same-origin` on those two routes | #1786 |
| 3.5.4 | 2 | Partial | PRKS serves from the origin root and has no sub-path mode. The `docs/https.md` example uses a dedicated hostname | In D4 the operator's proxy can route other paths on the same hostname to another application. State a dedicated hostname as a required deployment constraint in `docs/https.md`, and check it on a disposable D4 deployment | #1786 |
| 3.5.5 | 2 | Verified (review) | Only `BroadcastChannel`, `MessageChannel` and the service worker (same origin); handlers check message shape | | |
| 3.7.1 | 2 | Verified | No plugins or deprecated client technology | | |
| 3.7.2 | 2 | Verified (review) | The server sends no `Location` to another host | | |

### V4 API and Web Service

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 4.1.1 | 1 | Partial | JSON `application/json; charset=utf-8`; errors `text/plain; charset=utf-8` | Static `text/*` and JavaScript responses take the type from `mimetypes` without `charset` (`backend/web/static.py`) | #1786 |
| 4.1.2 | 2 | Partial | PRKS sends no HTTP-to-HTTPS redirect | In D4 the proxy owns it. The `docs/https.md` Caddyfile uses Caddy's automatic HTTPS, which redirects every path, `/api/` included. Document a configuration that redirects only browser pages and refuses plain HTTP on `/api/`, then check it on a disposable D4 deployment | #1786 |
| 4.1.3 | 2 | Verified | `proxy_headers=False`; `X-Forwarded-Host`/`Proto`/`Forwarded` never read; `X-Forwarded-For` only from `PRKS_TRUSTED_PROXIES`. `tests/pg/test_http_trust.py` | | |
| 4.2.1 | 2 | Partial | PRKS component only: h11 frames by `Transfer-Encoding`; unread body closes the connection; uploads refuse `Transfer-Encoding` (§2.2). `tests/test_web_asgi.py` | The row covers every component. Check the documented D4 chain (Caddy in front of PRKS) on a disposable deployment with conflicting `Content-Length` and `Transfer-Encoding` requests | #1786 |
| 4.3.1 | 2 | N/A | No GraphQL | | |
| 4.3.2 | 2 | N/A | No GraphQL | | |
| 4.4.1 | 1 | N/A | No WebSocket (`ws="none"`) | | |
| 4.4.2 | 2 | N/A | No WebSocket | | |
| 4.4.3 | 2 | N/A | No WebSocket | | |
| 4.4.4 | 2 | N/A | No WebSocket | | |

### V5 File Handling

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 5.1.1 | 2 | Partial | Types and sizes per upload in TM §5.4 | Document how a malicious file is handled once #1785 decides on screening | #1785 |
| 5.2.1 | 1 | Verified | Size limits on every upload. Every parse of an untrusted file runs in a restricted child with wall time, CPU time, address-space, file-size, open-file and total scratch-space limits (text 300 s, page labels 30 s, thumbnail 20 s, image 20 s, qpdf 120 s; 2 GiB address space), at most one child per CPU per process. `tests/test_restricted_process.py` (limit probes and caller bounds), `tests/test_pdf_text_bounded.py`, `tests/test_pdf_linearize_durability.py` | | |
| 5.2.2 | 1 | Verified | PDF: `application/pdf` and `%PDF-`, then parsed. Images: content type, Pillow format allowlist, re-encode. CSL: XML parse. Backups: ZIP structure and manifest. `tests/pg/test_http_processing.py`, `tests/test_person_image_fetch.py` | | |
| 5.2.3 | 2 | Verified | Entry count, declared uncompressed size, ratio and free space checked before any read (`archive.py` `Limits`). `tests/pg/test_restore_staging.py`, `INV-BACKUP-001` | | |
| 5.3.1 | 1 | Verified | Managed files live in the data root, outside the static root; served only as data with `nosniff` | | |
| 5.3.2 | 1 | Verified | `StorageKey` and `resolved_child_path`; user file names never build a path. `INV-STORAGE-*` | | |
| 5.4.1 | 2 | Partial | Backups: `attachment` with a server-made name. PDFs: no `Content-Disposition` | Add `Content-Disposition` with a server-made name to file responses | #1786 |
| 5.4.2 | 2 | Verified (review) | No user-supplied name reaches a header | | |
| 5.4.3 | 2 | Partial (accepted exception) | Optional clamd scan of every stored PDF before adoption (`backend/domain/objects/malware_scan.py`); `PRKS_MALWARE_SCAN=required` refuses every result except clean. `tests/test_malware_scan.py`, disposable clamd in `tests/pg/test_clamd_scan.py`, HTTP refusals in `tests/pg/test_http_processing.py`, `tests/pg/test_server_api_routes.py`. Images are re-encoded, never stored as received | Off by default: a deployment without `required` and a current clamd relies on E13, accepted 2026-12-11 (§4.1) | #1785 |

### V6 Authentication

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 6.1.1 | 1 | Verified | `docs/login-security.md` "Attempt limits", lockout avoidance by login device | | |
| 6.1.2 | 2 | Verified | Context words documented in `docs/login-security.md` "Context words" (product names, login, display name, Library names and their parts). `tests/test_password_policy.py` checks the document names the product words | | |
| 6.1.3 | 2 | Verified | All pathways in TM §5.1 with their strength | | |
| 6.2.1 | 1 | Verified | 15 code points minimum for every new password (`password_policy.check_new_password`). `tests/test_password_policy.py`, `tests/pg/test_web_setup.py`, `tests/pg/test_password_change.py`, `tests/pg/test_admin_reset_password.py` | | |
| 6.2.2 | 1 | Verified | Settings > Account > Change password; `POST /api/account/password` (`credentials.change_password`). `tests/pg/test_password_change.py`, `SettingsAccount.test.ts` | | |
| 6.2.3 | 1 | Verified | The change verifies the current password before the new one is checked or stored; a wrong one is 403 with no write; the current password as the new one is refused (`password_unchanged`); the write transaction rechecks the session. `tests/pg/test_password_change.py` | | |
| 6.2.4 | 1 | Verified | Bundled list of about 141 000 breached passwords of 15 or more characters, compared NFKC case-folded, on setup, change and reset (`common_passwords.txt.gz`). `tests/test_password_policy.py` | | |
| 6.2.5 | 1 | Verified | No composition rules (`passwords.py`). `tests/pg/test_identity_passwords.py` | | |
| 6.2.6 | 1 | Verified (review) | `type=password` in `sign-in.js`, the setup page and Settings > Account (`SettingsAccount.test.ts` checks the account fields) | | |
| 6.2.7 | 1 | Verified (review) | `autocomplete` set; no paste blocking | | |
| 6.2.8 | 1 | Verified | Bytes hashed as received; longer than 1024 bytes refused, not truncated. `tests/pg/test_identity_passwords.py` | | |
| 6.2.9 | 2 | Verified | Up to 1024 UTF-8 bytes. `tests/test_password_policy.py` | | |
| 6.2.10 | 2 | Verified | No expiry or forced rotation | | |
| 6.2.11 | 2 | Verified | A whole password that is a context word after separators are removed, or only context words after separators and end digits are removed, is refused; a context word inside a longer password is not (NIST SP 800-63B-4 whole-password comparison). `tests/test_password_policy.py`, `tests/pg/test_web_setup.py`, `tests/pg/test_password_change.py` | | |
| 6.2.12 | 2 | Verified | Same bundled breached list (xato.net 10 million, SecLists, pinned commit and SHA-256); no outside service. `tests/test_password_policy.py` | List is a snapshot; refresh by updating the pin in `scripts/build_common_passwords.py` | |
| 6.3.1 | 1 | Verified | `login_limiter.py`. `tests/pg/test_login_limiter.py` | | |
| 6.3.2 | 1 | Verified | No default account: the owner is created with a one-time setup token; `loopback-owner` is testing only with a random unused password (`web_start.py`). `tests/pg/test_web_setup.py`, `test_web_start.py` | | |
| 6.3.3 | 2 | Missing | Password only | MFA, or a documented exception for D1 to D3 | #1782 |
| 6.3.4 | 2 | Verified | Every `/api/` request through `session.handle`; route families registered in the authorization matrix. `tests/pg/test_http_authorization_matrix.py` | | |
| 6.4.1 | 1 | Verified | Setup and bootstrap tokens: 256-bit, expiring, single use, never a password. `tests/pg/test_web_setup.py` | | |
| 6.4.2 | 1 | Verified | No hints or secret questions | | |
| 6.4.3 | 2 | Verified | Operator reset on the host (`admin reset-password`): policy check, all sessions and login devices ended, account limit cleared. No MFA exists to bypass. `tests/pg/test_admin_reset_password.py`, `tests/pg/test_password_change.py` | #1782 MUST keep reset from removing an enrolled factor | |
| 6.4.4 | 2 | Planned | No MFA | | #1782 |
| 6.5.1 | 2 | Planned | No MFA | | #1782 |
| 6.5.2 | 2 | Planned | No MFA | | #1782 |
| 6.5.3 | 2 | Planned | No MFA | | #1782 |
| 6.5.4 | 2 | N/A | No lookup secrets or out-of-band codes today; becomes applicable if #1782 adds recovery codes | | #1782 |
| 6.5.5 | 2 | N/A | No out-of-band or TOTP today; applicable if #1782 adds TOTP | | #1782 |
| 6.6.1 | 2 | N/A | No phone or SMS factor (#1782 excludes SMS) | | |
| 6.6.2 | 2 | N/A | No out-of-band mechanism | | |
| 6.6.3 | 2 | N/A | No out-of-band mechanism | | |
| 6.8.1 | 2 | N/A | No identity provider | | |
| 6.8.2 | 2 | N/A | No identity provider | | |
| 6.8.3 | 2 | N/A | No SAML | | |
| 6.8.4 | 2 | N/A | No identity provider | | |

### V7 Session Management

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 7.1.1 | 2 | Verified | Idle (7 days) and maximum (30 days) lifetimes and their NIST SP 800-63B-4 AAL1 justification documented (`docs/login-security.md` "Session lifetime"); settings capped at 30 days. `tests/pg/test_sessions.py` | AAL2 limits MUST be reviewed with MFA (#1782) | |
| 7.1.2 | 2 | Verified | Concurrency policy documented: any number of sessions, one for each browser (`docs/login-security.md` "Concurrent sessions"). Listing and ending one session is 7.5.2 (#1798) | | |
| 7.1.3 | 2 | N/A | No federation | | |
| 7.2.1 | 1 | Verified | `sessions.resolve_session` in PostgreSQL. `tests/pg/test_sessions.py` | | |
| 7.2.2 | 1 | Verified | Dynamic reference tokens | | |
| 7.2.3 | 1 | Verified | 256-bit `secrets` tokens (`secret_tokens.py`) | | |
| 7.2.4 | 1 | Verified | New token at login; earlier browser session revoked (`session._signed_in`). `tests/pg/test_http_session.py` | | |
| 7.3.1 | 2 | Verified | Sliding idle timeout, default 7 days, 1 to 30 (`PRKS_SESSION_IDLE_DAYS`); every lookup applies the process's idle limit to the stored last use, so a session made under a longer limit ends and is not revived. `tests/pg/test_sessions.py` | | |
| 7.3.2 | 2 | Verified | Maximum lifetime from sign-in, default 30 days (`PRKS_SESSION_MAX_DAYS`); renewal never passes it; a web start stores both limits in every live session, so a lower value ends older sessions and a later higher value does not revive them. `tests/pg/test_sessions.py`, `tests/pg/test_web_start.py` | | |
| 7.4.1 | 1 | Verified | `revoked_at` and expiry checked on every request; renewal locks and re-checks. `tests/pg/test_sessions.py` | | |
| 7.4.2 | 1 | Partial | A disabled user's sessions are refused; membership removal deletes sessions | Nothing in PRKS can disable or remove an account (T-AUTHZ-4). Transferred from #1783 on 2026-12-11; not implemented | #1791 |
| 7.4.3 | 2 | Verified | A password change or reset ends every session and login device of the user in the same transaction; the changing browser gets a new session. Password is the only factor today. `tests/pg/test_password_change.py` | #1782 MUST do the same on an MFA change | |
| 7.4.4 | 2 | Verified | Sign out icon button in the sidebar header on every page of a password sign-in (in the drawer on narrow screens), and Sign out of this browser in Settings > Account; both call `prksBrowserScope.signOut()`, which ends the server session and retires every page of the scope. `frontend-app/src/app-shell/chrome.test.ts`, `SettingsAccountSessions.test.ts`, `tests/browser/run_browser_scope_selftest.js` | | |
| 7.4.5 | 2 | Partial | Host operator: `prks admin end-sessions LOGIN` or `--all` (`backend/domain/identity/admin.py`). `tests/pg/test_admin_end_sessions.py` | The Library owner cannot end another member's sessions in the application. Transferred from #1783 on 2026-12-11; not implemented | #1791 |
| 7.5.1 | 2 | Partial | A password change requires the current password (`credentials.change_password`). `tests/pg/test_password_change.py` | MFA and recovery changes | #1782 |
| 7.5.2 | 2 | Verified | Settings > Account lists the user's live sessions (`GET /api/account/sessions`) and signs out one or every other one after the current password (`POST /api/account/sessions/end`, `reauth:` limiter key, session rechecked in the write). `tests/pg/test_account_sessions.py`, `SettingsAccountSessions.test.ts` | | |
| 7.6.1 | 2 | N/A | No federation | | |
| 7.6.2 | 2 | N/A | No federation | | |

### V8 Authorization

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 8.1.1 | 1 | Verified | `docs/postgresql-architecture.md` §9.4; `docs/login-security.md` "What every other route needs" | | |
| 8.1.2 | 2 | Verified | Rule: no field-level difference; every Library member reads every Library field, roles decide writes; account secrets are never serialized (TM §4) | | |
| 8.2.1 | 1 | Verified | `route_capability` and `authorize()`. `tests/pg/test_http_authorization_matrix.py`, `test_authorization.py` | | |
| 8.2.2 | 1 | Verified | Forced RLS and `library_id` predicates. `tests/pg/test_library_isolation.py`, `INV-RLS-001`, cross-Library tests per command | | |
| 8.2.3 | 2 | Verified (review) | Typed response DTOs; no password hash or token in any response | | |
| 8.3.1 | 1 | Verified | Server decides from `RequestContext` in the transaction | | |
| 8.4.1 | 2 | Verified | Library = tenant: forced RLS, `refuse_privileged_role`, one served Library per process. The runtime role owns nothing and cannot alter RLS or policies; the start check refuses an owner (`refuse_schema_owner`). `tests/pg/test_library_isolation.py`, `tests/pg/test_runtime_privileges.py`, `tests/pg/test_migrate.py` | | |

### V9 Self-contained Tokens

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 9.1.1 | 1 | N/A | Only opaque reference tokens; no JWT or signed token | Applies to MCP tokens (#47) | |
| 9.1.2 | 1 | N/A | Same | | |
| 9.1.3 | 1 | N/A | Same | | |
| 9.2.1 | 1 | N/A | Same | | |
| 9.2.2 | 2 | N/A | Same | | |
| 9.2.3 | 2 | N/A | Same | | |
| 9.2.4 | 2 | N/A | Same | | |

### V10 OAuth and OIDC

PRKS is not an OAuth client, resource server, authorization server or
OpenID provider. All 29 rows are N/A until MCP (#47, after 1.0) or an
identity provider is added: 10.1.1, 10.1.2, 10.2.1, 10.2.2, 10.3.1 to
10.3.4, 10.4.1 to 10.4.11, 10.5.1 to 10.5.5, 10.6.1, 10.6.2, 10.7.1 to
10.7.3. The L1 rows among them are 10.4.1 to 10.4.5.

### V11 Cryptography

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 11.1.1 | 2 | Partial | Key handling in TM §5.3 | Formal lifecycle for the TLS key and database credentials (rotation, scope) | #1789 |
| 11.1.2 | 2 | Verified | Inventory in TM §5.3 | | |
| 11.2.1 | 2 | Verified | `argon2-cffi`, `hashlib`, `secrets`, `hmac`, OpenSSL through `ssl` | | |
| 11.2.2 | 2 | Partial | Argon2id parameters in each hash; rehash on login. A parameter change needs the timing review in `docs/login-security.md` "Before changing the Argon2id parameters" | Token digests (SHA-256) carry no algorithm tag, so changing the digest needs a migration | #1780 |
| 11.2.3 | 2 | Partial | 256-bit tokens, SHA-256, AEAD-only TLS suites in the build container (§2.2) | The certificate key is the operator's: a PEM for D5, the proxy's for D4. PRKS does not check its strength, and RSA 2048 gives 112 bits. Require at least 128-bit keys (RSA 3072, P-256), refuse a weaker D5 key at start, and check the D4 chain on a disposable deployment | #1789 |
| 11.3.1 | 1 | N/A | No application-level encryption; TLS is OpenSSL's | | |
| 11.3.2 | 1 | N/A | Same | | |
| 11.3.3 | 2 | N/A | Same | | |
| 11.4.1 | 1 | Verified | SHA-256 for tokens and integrity. One SQL `md5()` is an index key, not cryptographic (`wiki_links.py`) | | |
| 11.4.2 | 2 | Verified | Argon2id, 64 MiB, t=3, p=4 (above the OWASP minimum). `tests/pg/test_identity_passwords.py` | | |
| 11.4.3 | 2 | Verified | SHA-256 for backup manifests and object hashes | | |
| 11.4.4 | 2 | N/A | No key derived from a password | | |
| 11.5.1 | 2 | Verified | Secrets from `secrets` with 256 bits. UUIDs are identifiers, not secrets | | |
| 11.6.1 | 2 | N/A | PRKS generates no key pairs and signs nothing; TLS keys come from the operator | | |

### V12 Secure Communication

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 12.1.1 | 1 | Partial | TLS 1.2 and 1.3 only (§2.2) | Not pinned in code: set an explicit minimum so a base-image change cannot lower it | #1789 |
| 12.1.2 | 2 | Partial | AEAD suites only (§2.2) | Same: pin explicitly | #1789 |
| 12.1.3 | 2 | N/A | No mTLS | | |
| 12.2.1 | 1 | Partial | Password sign-in starts only over HTTPS (PRKS's own TLS, or an https public origin with a trusted proxy), or over plain HTTP on a loopback bind with no proxy; each request is checked again, and forwarded headers only refuse (`web_start._check_transport`, `session.transport_allowed`). `tests/pg/test_web_start.py`, `tests/pg/test_http_admission.py`, `scripts/ci/test_postgres_compose.sh` | Loopback plain HTTP: E1, accepted 2026-12-10 (§4.1). Plain HTTP from the proxy to PRKS: proposed E11 | #1786 |
| 12.2.2 | 1 | Not verified | Operator supplies the certificate (`docs/https.md`): the D4 Caddy example obtains a public certificate; D5 takes any PEM | Applies to an Internet-facing instance; an instance reached only on a private network or VPN may use an internal CA. State this in `docs/https.md` and verify the public trust chain of the documented D4 configuration on a disposable deployment | #1789 |
| 12.3.1 | 2 | Partial | Outbound HTTPS for lookups and oEmbed | Three plain connections: the database (E6; `sslmode` guidance for a remote database, #1789), the D4 proxy-to-PRKS hop (E11, #1789) and user image URLs with `http` (E12, #1788) | #1789, #1788 |
| 12.3.2 | 2 | Partial | HTTP clients: `ssl.create_default_context()` and urllib defaults verify certificates and host names. `tests/test_person_image_fetch.py` | Database client: `backend/db/config.py` passes the operator's URL to libpq. The default `sslmode=prefer` may use TLS but falls back to plain; `require` guarantees encryption without verification (unless a root CA file exists); `verify-ca` checks the chain only; `verify-full` checks the chain and the host name. Document a verifying remote-database configuration (`sslmode=verify-full`, `sslrootcert`) and test it on a disposable TLS PostgreSQL | #1789 |
| 12.3.3 | 2 | N/A | No internal HTTP services (GROBID #1705 would add one) | | |
| 12.3.4 | 2 | N/A | Same | | |

### V13 Configuration

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 13.1.1 | 2 | Verified | TM §5.2 | | |
| 13.2.1 | 2 | Partial | Database password role from a secrets file | Exception E6 for a long-lived database password on a self-hosted instance, or certificate or short-lived credentials | #1789 |
| 13.2.2 | 2 | Verified | Database: `migrate` connects as the schema owner; `serve`, `worker` and the admin commands as a `prks_runtime` member with DML only, no DDL, no RLS change, read-only migration ledger; restore staging through two owner `SECURITY DEFINER` functions; each start check refuses the wrong role, including effective grants beyond DML from any source (§2.3). `tests/pg/test_runtime_privileges.py`, `tests/pg/test_migrate.py`, `scripts/ci/test_postgres_compose.sh`. Parser children run with no credential (`tests/test_restricted_process.py`) | | |
| 13.2.3 | 2 | Verified (review) | Compose needs operator-made secrets; no default password | | |
| 13.2.4 | 2 | Partial | Fixed provider hosts; user URLs restricted to public unicast | Exception E8 for user-named public image URLs; optional egress allowlist | #1788 |
| 13.2.5 | 2 | Partial | Same | Same | #1788 |
| 13.3.1 | 2 | Partial | Secrets by `*_FILE` and Compose secrets; secret scanning on the repository. Parser children get a minimal environment with no PRKS setting and cannot read `/proc` or files outside their inputs and the read-only Python code directories (`restricted_process.child_environment`, `tests/test_restricted_process.py`) | Secret files, not a secrets manager: rotation and destruction of the database passwords are manual steps (11.1.1) | #1789 |
| 13.3.2 | 2 | Verified | Compose gives the superuser and role passwords only to `db`, the schema owner's URL only to `migrate`, the runtime URL only to `web` and `worker` (`tests/test_postgres_compose_file.py`, `scripts/ci/test_postgres_compose.sh`); parser children hold no credential (`tests/test_restricted_process.py`) | | |
| 13.4.1 | 1 | Partial | Image: `.dockerignore` excludes `.git`. Release archive: built by `git archive` (`.github/workflows/release.yml`), so no `.git`. HTTP: static root is `frontend/` | A run from a Git checkout (`README.md`) keeps `.git` readable by the application process. Require the image or the release archive for a deployed instance, or propose an exception for checkout runs | #1789 |
| 13.4.2 | 2 | Verified | No debug mode; testing paths need `--testing` and a testing database (`web_start.py`, `testing_guard.py`) | | |
| 13.4.3 | 2 | Verified (review) | `static.serve_frontend` serves a file or the shell, never a listing | | |
| 13.4.4 | 2 | Verified | `TRACE` is not in `dispatch.METHODS`: 501 | | |
| 13.4.5 | 2 | Partial | `/api/docs`, `/api/diagnostics/jobs` owner-only; probes answer a status only | `/api/diagnostics/performance` readable by any member (T-AUTHZ-6) | #1780 |

### V14 Data Protection

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 14.1.1 | 2 | Verified | Classification in TM §4 | | |
| 14.1.2 | 2 | Partial | Requirements per class in TM §4 | Browser retention (#1784) and log retention policy (#1787) | #1784, #1787 |
| 14.2.1 | 1 | Partial | Tokens never in URLs. Search terms and remote image URLs travel in query strings; `no-referrer` and `safe_route` logging contain them | Exception E9 or move search terms to the body | #1786 |
| 14.2.2 | 2 | Partial | Most private responses `no-store` or `private` | Thumbnails `public, max-age=86400`; JSON without ETag has no `Cache-Control` (T-WEB-3) | #1786 |
| 14.2.3 | 2 | Verified | No trackers; CSP `connect-src 'self'` and YouTube only | | |
| 14.2.4 | 2 | Partial | Log privacy enforced (`log_safety.py`) | Depends on 14.1.2 | #1784, #1787 |
| 14.3.1 | 1 | Missing | Offline stores keep Library data after sign-out by design | Restricted-device mode with cleanup; exception E3 for trusted devices | #1784 |
| 14.3.2 | 2 | Partial | `no-store` on shell, PDFs, admission replies | ETag JSON `private, no-cache` stays in the browser cache | #1786 |
| 14.3.3 | 2 | Missing | IndexedDB holds Library content by design (offline-first) | Exception E3 for trusted devices; restricted-device policy | #1784 |

### V15 Secure Coding and Architecture

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 15.1.1 | 1 | Partial | `SECURITY.md` "Vulnerability Triage": decisions, 90-day exemptions, report response times | No fix time frames by severity for vulnerable components or for routine updates | #861 |
| 15.1.2 | 2 | Partial | Hashed lockfiles, `dependency-inventory.json`, SPDX SBOM per release; coverage table in `SECURITY.md` | npm code not in the image SBOM | #77 |
| 15.1.3 | 2 | Verified | TM §5.4 | | |
| 15.2.1 | 1 | Not verified | Depends on 15.1.1 time frames | | #861 |
| 15.2.2 | 2 | Partial | Wait queue, body limits, job queue; every document parse in a bounded restricted child, at most one per CPU per process (`tests/test_restricted_process.py`) | No per-user quotas | #1780 |
| 15.2.3 | 2 | Verified | Tests, `run_tests.py` and dev tools excluded from the image (`.dockerignore`); testing reset needs `--testing` | | |
| 15.3.1 | 1 | Verified (review) | Typed response DTOs; secrets never serialized | | |
| 15.3.2 | 2 | Partial | Lookups and portrait fetches refuse redirects | oEmbed follows redirects | #1788 |
| 15.3.3 | 2 | Verified (review) | Request DTOs and `*_rules.py` name the fields each action may set; 239 contract schemas set `additionalProperties: false` | | |
| 15.3.4 | 2 | Verified | Client address from `X-Forwarded-For` only through trusted proxies, walked from the right. `tests/pg/test_http_trust.py` | | |
| 15.3.5 | 2 | Partial | Python contracts check types; Pyright typed slice | No `eqeqeq` ESLint rule in the legacy JS | #1780 |
| 15.3.6 | 2 | Not verified | Payloads read through typed parsers; no audit of object merges in legacy JS | Audit `Object.assign`/spread of server or stored data into prototypes | #1780 |
| 15.3.7 | 2 | Verified | One source per parameter: JSON body, path params or query, never merged; duplicate security headers refused (`Host`, `Origin`, `Cookie`, epoch) | | |

### V16 Security Logging and Error Handling

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 16.1.1 | 2 | Missing | Logging rules in `backend/AGENTS.md`; no inventory of events, stores and retention | | #1787 |
| 16.2.1 | 2 | Partial | Request id, route, method, status, error type | No actor or outcome fields for security events | #1787 |
| 16.2.2 | 2 | Missing | File log uses local time without an offset (`log_config.py`) | UTC or explicit offset | #1787 |
| 16.2.3 | 2 | Partial | stderr and the optional rotated file | Documented in the #1787 inventory | #1787 |
| 16.2.4 | 2 | Partial | `key=value` lines | Common format for security events | #1787 |
| 16.2.5 | 2 | Verified | Tokens, passwords and content never logged (`log_safety.py`). `tests/test_logging_privacy.py` | | |
| 16.3.1 | 2 | Missing | Sign-in outcomes are not logged (`session.py`: "Nothing here logs") | | #1787 |
| 16.3.2 | 2 | Partial | Admission refusals logged with reason and request id | Route-level `AccessRefused` and actor | #1787 |
| 16.3.3 | 2 | Partial | Body and Host refusals logged | Limiter trips, Origin refusals with actor | #1787 |
| 16.3.4 | 2 | Partial | Unhandled errors logged by type and route | Security control failures (TLS to providers, RLS refusal) as events | #1787 |
| 16.4.1 | 2 | Verified | Labels restricted to `[A-Za-z0-9_-]`. `tests/test_logging_privacy.py` | | |
| 16.4.2 | 2 | Partial | Log file mode 0600 (`log_config.py`) | Integrity and access policy | #1787 |
| 16.4.3 | 2 | Missing | No forwarding | Operator-configured forwarding | #1787 |
| 16.5.1 | 2 | Verified | Fixed error bodies with request id. `tests/pg/test_http_route_failures.py` | | |
| 16.5.2 | 2 | Verified | Provider and image fetch failures answer 404 or an empty lookup; the database being down answers 503 | | |
| 16.5.3 | 2 | Partial | Fail-closed admission (503 without identity), refusal on parse errors; keyed routes refuse an unclaimed success | One config parse falls back instead of refusing (T-BAK-3) | #1780 |

### V17 WebRTC

All 7 L2 rows (17.1.1, 17.2.1 to 17.2.4, 17.3.1, 17.3.2) are N/A: PRKS has
no WebRTC, TURN or media server.

## 4. Proposed exceptions

Each exception is evaluated in the implementation task that owns its rows.
An exception MUST have documented justification, compensating controls, a
residual risk assessment and the maintainer's explicit acceptance. Until
then, the row stays Partial or Missing. An accepted exception is recorded as
"Partial (accepted exception)". It MUST NOT count as Verified.

| Id | Requirement | Proposal | Compensating controls |
| --- | --- | --- | --- |
| E1 | 3.3.1, 3.3.3, 12.2.1 | Allow plain HTTP and non-`Secure`, unprefixed cookies on a verified loopback-only direct run (D1, D2). **Accepted 2026-12-10 by the maintainer** (§4.1). Docker Compose (D3) is not covered: it serves HTTPS | Enforced at start and per request (§4.1) |
| E2 | 3.4.1 (`includeSubDomains`) | Do not send `includeSubDomains`: a self-hosted instance does not own the other hosts under its name | `max-age` one year on its own host |
| E3 | 14.3.1, 14.3.3 | On a device the user marks as trusted, keep the offline Library copy, pending operations and drafts after sign-out | Store scoping by instance, user, Library; restricted-device mode (#1784) |
| E4 | 3.5.3 | Two GET routes may fill a derived image cache | Idempotent; `SameSite=Strict`; reader never writes; only URLs that Library content names |
| E5 | 14.1.2 (encryption at rest) | No application-level encryption of the database, data root or backups | Operator disk and volume encryption; owner-only backups |
| E6 | 12.3.1, 13.2.1 | Plain database connection with a password role on the private Compose network | `db` not published; secrets files; `sslmode` for a remote database |
| E7 | Restore authenticity | A backup is trusted as the owner's choice; no signature | Owner-only restore; identity tables excluded; manifest hashes |
| E8 | 13.2.4, 13.2.5 | User-named public image URLs are a feature, so no host allowlist | Public unicast only, pinned address, no redirects, size, type and time limits |
| E9 | 14.2.1 | Search terms and remote image URLs may stay in query strings | `no-referrer`; routes logged as templates; no shared cache for those responses (after #1786) |
| E10 | 6.3.3 | Password-only sign-in on D1 to D3 if the maintainer decides MFA is optional there | Decided in #1782; D4 should not rely on it |
| E11 | 12.3.1 | Plain HTTP between the D4 proxy and PRKS on a private network | Dedicated Compose `edge` network or loopback; PRKS port not published; `PRKS_TRUSTED_PROXIES` limited to the proxy address |
| E12 | 12.3.1 | User-named `http` image URLs are fetched | Public unicast only, pinned address, no redirects, size, type and pixel limits, re-encode; the browser never loads the remote URL |
| E13 | 5.4.3 | Deployment-specific: a deployment that runs without `PRKS_MALWARE_SCAN=required` and a current clamd (D1 to D3 by default), including `on`, where a failed or skipped scan does not refuse the file. Never covers a deployment that sets `required`. **Accepted 2026-12-11 by the maintainer** (§4.1) | Every parse in a restricted child (TB10); images re-encoded; PDFs served as data with `nosniff`; members are invited, not anonymous; `required` available to any operator |

E13 evaluation. PRKS supports an operator's clamd as an optional scanner
(`docs/malware-scanning.md`); it does not ship ClamAV. ClamAV needs about
1.2 GiB of memory for its signatures, up to twice that while it reloads
them, and a daily signature download, so it is not a mandatory dependency.
Signatures find known malware; a crafted PDF that targets a reader is rarely
known in advance. The restricted child limits a parser exploit on the
server; a member's own PDF reader is outside PRKS. Residual risk on a
deployment without scanning: a member can pass a known malicious PDF to
another member of the same Library, who opens it in an outside reader.
The maintainer accepted E13 on 2026-12-11 for deployments that do not set
`required`; 5.4.3 is "Partial (accepted exception)". A VirusTotal hash lookup was
evaluated and not adopted (maintainer decision 2026-12-11): the public API
terms exclude workflows that contribute no files, and each lookup discloses
which documents a Library holds.

### 4.1 Accepted exceptions

**E1, rows 3.3.1, 3.3.3 and 12.2.1** (accepted by the maintainer,
2026-12-10, #1783): plain HTTP with bare, non-`Secure` cookies, strictly on
a verified loopback-only deployment.

- Scope: a direct run bound to a loopback literal (`--host 127.0.0.1` or
  `--host ::1`) with no `PRKS_PUBLIC_ORIGIN` and no `PRKS_TRUSTED_PROXIES`,
  and a `--testing` instance. LAN, VPN, remote and Internet access, and
  every Docker Compose deployment, MUST use HTTPS.
- Justification: browsers refuse `Secure` `__Host-` cookies over plain
  HTTP (Chrome also on `http://localhost`), so no prefix works there. A
  loopback connection never leaves the host.
- Verification, from facts of the process, never from `Host` or a client
  address alone: at start, password sign-in over plain HTTP refuses any bind
  that is not a loopback literal, any trusted proxy and any `http` public
  origin. A container binds every interface, so Compose cannot qualify. On
  each request, plain HTTP is answered only for a loopback TCP peer that
  sends none of `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`,
  `X-Forwarded-Proto` or `X-Real-IP`: forwarded headers can only take the
  exception away (403 `https_required`).
- Compensating controls: `Host` and `Origin` checks, authentication,
  authorization and the Library epoch fence stay on; `HttpOnly`,
  `SameSite=Strict`, `Path=/`, no `Domain`; server-side sessions with idle
  and maximum lifetimes.
- Residual risk: software on the same host can read traffic on loopback or
  plant the bare cookie; a same-host proxy that adds no forwarded header
  and forwards remote browsers to a loopback-bound PRKS defeats the
  per-request check (`SECURITY.md` excludes that setup).

**E13, row 5.4.3** (accepted by the maintainer, 2026-12-11, #1785): no
malware scan of stored PDFs on a deployment that does not set
`PRKS_MALWARE_SCAN=required` with a current clamd.

- Scope: deployment-specific. It never covers a deployment that sets
  `required`; there, any result except clean refuses the file.
- Justification, compensating controls and residual risk: the E13
  evaluation in §4.

## 5. Remaining work, ranked

Priority: P1 blocks the Level 2 target for an Internet-facing (D4) 1.0;
P2 is required for Level 2 but has a compensating control; P3 is
documentation or defense in depth. Verification work is listed apart from
implementation work.

### 5.1 Implementation

| Rank | Work | ASVS rows | Threats | Owner | Priority |
| --- | --- | --- | --- | --- | --- |
| 1 | Done: password policy (15 characters, bundled breached list, context words), change with the current password, operator reset, sessions ended on change | 6.1.2, 6.2.1 to 6.2.4, 6.2.11, 6.2.12, 6.4.3, 7.4.3 | T-AUTH-3, T-AUTH-7 | #1781 | P1 |
| 2 | Done: absolute lifetime, visible sign-out, session list and revocation, `__Host-` prefix, concurrency policy. 7.4.2 and 7.4.5 transferred to #1791 on 2026-12-11, not implemented | 3.3.1, 3.3.3, 7.1.1, 7.1.2, 7.3.1, 7.3.2, 7.4.4, 7.5.2 | T-SES-2 to T-SES-4 | #1783 | P1 |
| 3 | Done: restricted child for MuPDF, qpdf and Pillow (thumbnails out of the web process, minimal environment, Landlock, seccomp, limits, fail closed). Optional clamd scan with an `off`, `on` or `required` policy; E13 accepted 2026-12-11 for deployments without it. OCR and LaTeX MUST use the restricted child | 1.4.1, 5.2.1, 13.3.1, 15.2.2, 5.4.3 (E13) | T-DOC-1, T-DOC-2, T-DOC-7, T-OCR-1, T-TEX-* | #1785 | P1 |
| 4 | Done: database role separation (migration owner vs runtime). Open: explicit TLS pins, certificate key strength, verifying database TLS, Compose hardening, credential lifecycle | 8.4.1, 11.1.1, 11.2.3, 12.1.1, 12.1.2, 12.2.2, 12.3.1, 12.3.2, 13.2.1, 13.2.2, 13.3.2, 13.4.1 | T-AUTHZ-5, T-DB-3, T-DB-4, T-SUP-3 | #1789 | P1 |
| 5 | Account and membership administration with session revocation; owner ends another member's sessions (7.4.2 and 7.4.5, transferred from #1783) | 7.4.2, 7.4.5 | T-AUTHZ-4 | #1791 | P1 |
| 6 | MFA (WebAuthn first) | 6.3.3, 6.4.4, 6.5.1 to 6.5.3, 7.5.1 | T-AUTH-4 | #1782 | P1 |
| 7 | Response cache and file delivery policy: private thumbnails, default `Cache-Control` for JSON, `Content-Disposition` and `sandbox` for raw files, `charset`, HSTS and redirect proxy guidance with an end-to-end D4 check | 3.2.1, 3.4.1, 3.4.4, 3.4.6, 3.5.4, 4.1.1, 4.1.2, 4.2.1, 5.4.1, 12.2.1, 14.2.2, 14.3.2 | T-WEB-3, T-WEB-4 | #1786 | P2 |
| 8 | Security events: taxonomy, sign-in and refusal events, UTC, inventory, forwarding | 16.1.1 to 16.4.3 | T-LOG-2, T-LOG-4 | #1787 | P2 |
| 9 | Offline data protection: trusted and restricted device modes | 14.3.1, 14.3.3, 14.1.2 | T-OFF-1, T-OFF-4 | #1784 | P2 |
| 10 | oEmbed on the shared outbound client; boundary for Web ingestion | 1.3.6, 12.3.1 (E12), 13.2.4, 15.3.2 | T-OUT-3, T-OUT-4 | #1788 | P2 |
| 11 | Remediation time frames for vulnerable components | 15.1.1, 15.2.1 | T-SUP-1 | #861 | P3 |

### 5.2 Verification and guards

| Rank | Work | ASVS rows | Owner | Priority |
| --- | --- | --- | --- | --- |
| 1 | Inventory and guard HTML sinks (legacy `innerHTML`, `v-html`) and URL builders | 1.1.2, 1.2.1, 1.2.2, 3.2.2 | #1780 | P2 |
| 2 | Per-user bounds for expensive reads (search, thumbnails, fills, client error reports) | 2.4.1, 15.2.2 | #1780 | P2 |
| 3 | Owner-only performance diagnostics; config parse that falls back (`PRKS_BACKUP_MAX_UPLOAD_BYTES`) | 13.4.5, 16.5.3 | #1780 | P3 |
| 4 | Negative test for a CSL file with an entity declaration; prototype-pollution and `eqeqeq` review of legacy JS | 1.5.1, 15.3.5, 15.3.6 | #1780 | P3 |
| 5 | Index of combined-field validation rules | 2.1.2 | #1780 | P3 |

### 5.3 Recommended order

The order follows dependencies, not only rank. Independent items can run in
parallel; none of them waits for this whole list.

1. **#1781 password policy** first. It is small, has no dependency, and it
   defines the password rules that #1791 (new accounts) and #1782 (recovery)
   reuse.
2. **#1783 session lifecycle** in parallel with step 1. The sign-out control
   and the absolute lifetime are independent of MFA.
3. **#1785 restricted processor**, first slice: thumbnails out of the web
   process and a minimal child environment. OCR (#1704) and LaTeX (#1707)
   MUST land on this boundary, so it goes before them.
4. **#1789 database role separation**, before #1791. RLS is the last
   control when a query misses a Library predicate, so the runtime role
   MUST NOT be able to change it before many users share one instance.
   Done: the runtime role owns nothing (§2.3). TLS pins, Compose hardening
   and credential scope stay open in #1789.
5. **#1791 account administration**, after #1781 (password rules) and
   #1789. It emits events through #1787 once that exists; it does not wait
   for it.
6. **#1782 MFA**, after #1781 and #1783 (it needs re-authentication and
   session revocation).
7. **#1787 security events** can start at any time; early events (sign-in,
   refusals) help steps 5 and 6.
8. **#1786, #1784, #1788, #1780** in any order. #1788 goes before
   Web ingestion (#1705, #1706).

**Next task:** #1791 (account administration). #1781 (password
policy), #1783 (session lifecycle), #1785 (restricted document
processing) and the role separation of #1789 are done; #1791 and #1782 reuse the policy and the
re-authentication, and OCR (#1704) and LaTeX (#1707) MUST use the
restricted child.

## 6. Not tested, and limits of this assessment

- No browser was driven. Rows on the UI (6.2.6, 6.2.7, 3.2.2) come from
  code review; 7.4.4 has component tests, not a browser run.
- The reverse proxy chain (D4) and the operator's certificate were not
  tested (3.4.4, 3.4.6, 3.5.4, 4.1.2, 4.2.1, 11.2.3, 12.2.2). 12.2.2 stays
  Not verified; the others stay Partial. These rows stay Partial until a disposable
  D4 deployment is checked end to end.
- TLS results (§2.2) are from the build container's OpenSSL, not the
  release image.
- The 89 legacy `innerHTML` writes and 63 `v-html` slots were counted, not
  each reviewed. No exploitable case was found in the ones read; the rest
  are unverified (1.1.2, 1.2.1, 3.2.2).
- Native parser robustness (MuPDF, qpdf, Pillow) was not fuzzed here; the
  existing adversarial corpus is #1785's input.
- Planned features (OCR, LaTeX, Web ingestion, automation, MCP) have
  requirements only.
- Full E2E was not run for this documentation change.

## 7. Keeping the matrix current

- A PR that changes a control MUST update its rows here, and the threat
  ids in `threat-model.md`. Its **Security impact** names the rows.
- A PR that closes a row's gap changes its status to Verified and names the
  test that fails without the control.
- An exception becomes final only with the maintainer's decision, recorded
  in §4 with the date.
- Re-run §2 and update the assessed commit before each release candidate
  (#616).
