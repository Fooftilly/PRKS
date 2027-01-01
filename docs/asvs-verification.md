# ASVS 5.0.0 verification matrix

This document maps PRKS to every requirement of the OWASP Application
Security Verification Standard 5.0.0, Levels 1 to 3. It records the
evidence, the gaps, the proposed exceptions and the ranked remaining work.
The threats, trust boundaries and inventories are in
[`threat-model.md`](threat-model.md). The coding rules are in
[`secure-coding.md`](secure-coding.md).

**This is not a compliance claim.** PRKS does not meet ASVS Level 2 today,
and it claims no "Level 2+" and no Level 3. §2.4 gives the counts.

## 1. Baseline

| Item | Value |
| --- | --- |
| Standard | OWASP ASVS 5.0.0 (`OWASP_Application_Security_Verification_Standard_5.0.0_en.json`, release `v5.0.0_release`). Cite a row as `v5.0.0-<id>`, for example `v5.0.0-6.2.1`. |
| Target | Level 2, approved by the maintainer on 2026-12-10 as the PRKS 1.0 target. The Level 3 rows with the disposition **Adopt** (§1.3) are additional 1.0 scope (maintainer direction 2026-12-11, #1823); other Level 3 rows are not 1.0 blockers. An exception in §4 without a recorded acceptance is a proposal until the maintainer accepts it. |
| Supporting guidance | OWASP Cheat Sheet Series; NIST SP 800-218 (SSDF 1.1); NIST SP 800-63B-4 (identity and sessions); IBM Security and Privacy by Design (lifecycle). Cross-references to OpenCRE, CWE, WSTG and NIST: §8 and `asvs-crosswalk.json` |
| Assessed commit | Levels 1 and 2: `c52979e3d9692fdd8525cc6cb019be13829a90b6` (master, 2026-12-10, after #1790). Level 3 and the L3 conditions: `1c92d56911cf6abc0c79f0015fbcb3d365df2b9e` (#1825 head, 2026-12-14) |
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

### 1.3 Level 3 dispositions

Status says what holds today. Disposition says what PRKS will do. They are
independent: an Adopt row stays Partial or Missing until its test exists.
Every Level 3 row starts its Remaining column with one of these words,
unless it is Verified (it holds) or N/A. A lower-level row with an L3
condition writes `L3 condition (description):` in its Remaining column,
followed at once by one of these words, `holds` or `N/A`; the lower-level
work stays in the same cell.

| Disposition | Meaning |
| --- | --- |
| **Adopt** | Broadly valuable for personal, shared and institutional deployments. 1.0 scope in addition to Level 2, implemented in the owner issue. |
| **Optional** | Depends on the deployment. An operator capability, documented, off by default. Never counted as Verified unless it is on and tested in a named deployment. |
| **Deferred** | Not 1.0. §5.4 gives the reason, the enabling architecture, the owner and the trigger to reconsider. |

Owners live in the rows. The Owner column owns the row. An L3 condition
owned apart from its row names its owner last in its parentheses, such as
"L3 condition (nonces; owner #340)" or "(HSM; owner none)". The §5.4
tables repeat these owners; `tests/test_asvs_matrix.py` checks that they
agree.

N/A rows give their reason and, where one exists, the change that makes
them applicable.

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
| h11 framing with both `Content-Length` and `Transfer-Encoding: chunked` | h11 frames the message by `Transfer-Encoding`. PRKS closes the connection when body bytes stay unread (`dispatch.finalize`). PDF uploads and JSON bodies refuse `Transfer-Encoding`. |
| Sign-out control in the browser UI | At the assessed commit `browser-scope.js` had `signOut()` and no UI code called it. #1783 added the controls (row 7.4.4). |
| TLS 1.2 suites, Level 3 probe (2026-12-14; Uvicorn 0.54 `create_ssl_context` defaults, Python 3.14, OpenSSL 3.5.9; `openssl s_client -tls1_2` offering one suite at a time) | Accepted: ECDHE with AES-GCM, and ECDHE with AES-CBC-SHA256/384. Refused: RSA key exchange, DHE, CBC-SHA1, NULL and anonymous suites; TLS 1.1. So forward secrecy held, but CBC suites were accepted on this OpenSSL. The result depended on the OpenSSL build. Since #1789 the server context is pinned (next row) |
| D4 proxy check (#1786; `scripts/ci/test_proxy_compose.sh`, Caddy 2.11.9 from the `docs/https.md` Compose override and Caddyfile, local CA) | HSTS once on every HTTPS answer, none over plain HTTP; PRKS's headers on its answers and `refusal_headers` on Caddy's `308`, `403` and `502`; pages redirected over plain HTTP, every other request `403`; ambiguous framing refused or framed by `Transfer-Encoding`, no desynchronized follow-up; TLS 1.0 and 1.1 refused; TLS 1.2 ECDHE AEAD only, with CBC, static RSA, finite-field DHE, NULL and anonymous suites refused (3DES and RC4 are not probed: the client cannot offer them); TLS 1.3 accepted; ECDSA P-256 key; with the "Access logs" directive added, the access and error log hold no path or query. Go's own `400` and `501` must be the fixed plain-text answer with no other header (E20). |
| PRKS TLS pin (#1789; `settings.server_tls_context`) | Minimum TLS 1.2; TLS 1.2 suites `ECDHE+AESGCM:ECDHE+CHACHA20`; the server certificate's key needs 128-bit security (OpenSSL security level 3 on the leaf only). `tests/test_web_asgi.py`: a TLS 1.3 handshake, a TLS 1.2 handshake that picks an ECDHE AEAD suite, ECDHE CBC-SHA256/384 and CBC-SHA1 refused, RSA 2048 refused (self-signed and CA-signed), RSA 3072 and a P-256 leaf under an RSA 2048 CA accepted |
| Static search for dangerous sinks | `tests/test_frontend_html_sinks.py`: 126 HTML sinks (78 in `frontend/js`, 48 in `frontend-app/src`), each listed with what it takes and reviewed (1.1.2). `vue/no-v-html` is off; the test is the guard. No `eval` or `new Function` outside tests and vendored code. No `window` `message` listener. No user-built regular expression. |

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

| Status | L1 | L2 | L3 | Total |
| --- | --- | --- | --- | --- |
| Verified | 49 | 100 | 40 | 189 |
| Partial | 7 | 20 | 23 | 50 |
| Missing | 0 | 0 | 8 | 8 |
| N/A | 13 | 62 | 18 | 93 |
| Not verified | 1 | 0 | 3 | 4 |
| Planned | 0 | 1 | 0 | 1 |
| **Total** | **70** | **183** | **92** | **345** |

Verified includes 33 rows verified by review only, with no test (7 at
L1, 16 at L2, 10 at L3; §1.2). Of the 178 applicable Level 1 and 2 rows,
149 are verified (84%). Of the 74
applicable Level 3 rows, 40 are verified. N/A means only that the
requirement does not apply (§1.2); an applicable gap that PRKS defers
stays Partial, Missing or Not verified and carries its disposition.

Level 3 dispositions (§1.3) of the open Level 3 rows and of the L3
conditions on Level 1 and 2 rows:

| Disposition | Open L3 rows | L3 conditions |
| --- | --- | --- |
| Adopt | 21 | 0 |
| Optional | 5 | 1 |
| Deferred | 8 | 2 |
| holds | | 3 |
| N/A | | 1 |

`tests/test_asvs_matrix.py` checks both tables against the rows. The
counts include the
rows that later changes closed or reopened (§7); the evidence runs in §2.1
to §2.3 are from the assessed commit. No suspected
vulnerability was found that needs a private advisory. The gaps are missing
hardening and missing features, all in public issues.

## 3. Matrix

Columns: ASVS id, level, status, evidence (component and test), remaining
work, owner issue. "TM" points to `threat-model.md`. Level 3 rows and L3
conditions start Remaining with their disposition (§1.3).

### V1 Encoding and Sanitization

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 1.1.1 | 2 | Verified | URL decoded once (`dispatch._url_holds_nul`, `parse_qs`); JSON decoded once (`dispatch.decode_json`). `tests/pg/test_http_request_fuzz_regressions.py` | | |
| 1.1.2 | 2 | Verified (review) | Server: `json.dumps` at response time. Vue: template interpolation. `tests/test_frontend_html_sinks.py` lists all 126 HTML sinks (78 in `frontend/js`, 48 in `frontend-app/src`, Vue scripts and templates included, also Vue same-name bindings such as `:srcdoc` and the EasyMDE preview, which `previewRender` sanitizes) with what each takes, and fails on an unlisted sink and on a new caller of an option that carries markup (`messageHtml` of the dialogs, `extraHtml` of the research picker). Review: each of the 60 legacy builders escapes every value it adds, just before the sink (`prksEscapeHtml` and its aliases); the test keeps that count from changing except down | A sink is listed by its first line, so the value of a multi-line sink and the escaping inside a listed builder are kept by review (`docs/secure-coding.md` §4.3), not by the test | #1780 |
| 1.2.1 | 1 | Verified (review) | JSON and text responses typed; Vue escapes text; headers built from fixed values. CSP blocks inline script. HTML sinks listed and guarded (1.1.2). The legacy escapers (`prksEscapeHtml`, `prksEscapeAttr`, `prksEscapeDocTypeAttr` and their aliases) encode `&`, `<`, `>` and `"` (and `'` in `prksEscapeHtml`); every builder puts values in double-quoted attributes or element text, and ids in an `href` through `encodeURIComponent` | Same as 1.1.2 | #1780 |
| 1.2.2 | 1 | Verified (review) | Markdown links limited to `http`, `https`, `mailto`; images to `http`, `https` (`markdown-sanitize.js`, `tests/test_markdown_security.py`). oEmbed URL built with `quote`. Review of every `href` and `src` built from data outside Markdown: external addresses pass a scheme check (`safeHttpUrl` in `people.js`, `tests/test_frontend_people.py`; `httpUrl` in `people/projection.ts`, which uses it; `safeHttpUrl` in `panel-read.ts`, `panel-read.test.ts`; `safeLink` and `embedSrc` in `video-embed.ts`, `video-embed.test.ts`; `prksSafeHttpUrl`, `frontend-app/src/classic-panels.test.ts`; `prksSafeWorkThumbSrc`, `tests/browser/work_cards_selftest.js`). Internal links from data pass `safeInternalHref` (`PrksRelSummary.test.ts`) or `isSafeInternalHref` (`folder-library/tree.ts`). App routes take ids and query values through `encodeURIComponent` (`tests/test_frontend_research_links.py` for the wiki link) | No test finds a new URL builder; `docs/secure-coding.md` §4.3 names the helpers | #1780 |
| 1.2.3 | 1 | Verified | No server-generated JavaScript; JSON only through `json.dumps` (`backend/web/http.py`) | | |
| 1.2.4 | 1 | Verified | Bound parameters; `psycopg` query types enforced by Pyright typed slice (covers `backend/`); identifiers through `psycopg.sql`; `.agents/checks/library-row-scope.md` | | |
| 1.2.5 | 1 | Verified | Every `subprocess.run` uses a fixed argv, no shell (`pdf_text.py`, `pdf_facts.py`, `pdf_page_labels.py`, `pdf_details.py`, `pdf_linearize.py`, `root_binding.py`). `tests/test_pdf_text_bounded.py` | | |
| 1.2.6 | 2 | N/A | No LDAP | | |
| 1.2.7 | 2 | N/A | No XPath on untrusted input; CSL checks use fixed `ElementTree` paths | | |
| 1.2.8 | 2 | Planned | LaTeX not built | Secure processor configuration and an allowlist of commands: shell escape off with an empty restricted-command list, restricted file access (TM T-TEX-*). If the selected engine or a supported workflow cannot use a strict allowlist, the design gate MUST propose a justified exception under §4 | #1707, #51 |
| 1.2.9 | 2 | Verified (review) | No regular expression is built from user input (backend and frontend search: all `new RegExp` use constants) | | |
| 1.2.10 | 3 | Partial (accepted exception) | The only CSV PRKS writes is the backup interchange: PostgreSQL `COPY ... FORMAT csv` quotes per RFC 4180 (`backup.py`). No spreadsheet export exists | **Adopt:** a leading `=`, `+`, `-`, `@`, tab or NUL is not escaped: restore needs the exact value. E14, accepted 2026-12-14 (§4.1). Any CSV or spreadsheet export MUST escape | #1780 |
| 1.3.1 | 1 | Verified | Markdown preview through DOMPurify with tag, attribute and scheme allowlists (`frontend/js/markdown-sanitize.js`; Vue through `research-index/markdown.ts`). `tests/test_markdown_security.py` | | |
| 1.3.2 | 1 | Verified | CSP `script-src 'self' 'wasm-unsafe-eval'`: no `unsafe-eval`. No `eval`/`new Function` in PRKS code. `tests/test_frontend_csp.py` | | |
| 1.3.3 | 2 | Verified (review) | Log fields through `log_safety.py`; `Content-Disposition` names generated by the server; subprocess arguments are internal paths | | |
| 1.3.4 | 2 | Verified | No SVG accepted: uploads are PDF, or a JPEG, PNG, WebP or GIF portrait; portraits and remote images refuse `image/svg+xml` and re-encode to WebP or JPEG (`person_image.py`). `tests/test_person_image_fetch.py`, `tests/pg/test_server_api_people.py` `test_what_is_no_picture_changes_nothing` (SVG under its own type and as a PNG) | | |
| 1.3.5 | 2 | Verified (review) | Markdown sanitized (1.3.1). CSL styles are owner-only and validated; the page renders citeproc-js output as text runs without `v-html`; its HTML goes only to the clipboard (`features/citations/engine.ts`) | | |
| 1.3.6 | 2 | Partial (accepted exception) | Protocol and port allowlist for every outbound request: HTTPS on port 443 only. Fixed providers (lookup, oEmbed, Internet Archive, arXiv, Gallica, HathiTrust): one client with a host list per service (`backend/runtime/outbound.py` `fetch`, `download`). User image URLs: public unicast only, address resolved once and pinned, no redirects, no credentials in the URL, at most 2048 bytes (`person_image.py`). Player sites: only a host that the Owner named, public unicast on the address that is used, at most three redirects with the same check, a private network only for that one host (`outbound.visit`). Libraries with IIIF: any public host of a manifest that an Editor names, through `outbound.visit`, never a private network. `tests/test_outbound.py`, `tests/test_person_image_fetch.py`, `tests/test_portrait_url_parity.py` | No host allowlist for user-named image URLs: E8, accepted 2026-12-21 (§4.1). None for libraries with IIIF: E21, accepted 2027-01-01 (§4.1) | |
| 1.3.7 | 2 | Verified (review) | The server builds no template from input. CSL import is owner-only and parsed as XML (see 1.3.5) | | |
| 1.3.8 | 2 | N/A | No JNDI (Python) | | |
| 1.3.9 | 2 | N/A | No memcache | | |
| 1.3.10 | 2 | Verified (review) | Logging uses `%` arguments; no format string comes from input | | |
| 1.3.11 | 2 | N/A | PRKS sends no mail | | |
| 1.3.12 | 3 | Verified | CodeQL `security-extended` (`py/redos`, `py/polynomial-redos`, `js/redos`, `js/polynomial-redos`) on every PR that changes the language's files, and nightly on master (`.github/workflows/codeql.yml`); no regular expression is built from input (1.2.9) |  |  |
| 1.4.1 | 2 | Partial | Python and TypeScript are memory safe. MuPDF, qpdf and Pillow (C and C++) parse untrusted files only in restricted children: Landlock, seccomp, resource limits, minimal environment, fail closed (`backend/runtime/restricted_process.py`, TM TB10). `tests/test_restricted_process.py` | The parsers themselves stay memory-unsafe code; confinement limits what an overflow can reach, it does not prevent one | #1785 |
| 1.4.2 | 2 | Verified | Integer bounds at the boundary: JSON numbers finite, `Content-Length` 19 digits, epoch 1 to `bigint` max (`request_context.parse_epoch`). `tests/pg/test_http_request_fuzz_regressions.py` | | |
| 1.4.3 | 2 | N/A | Managed runtimes; native libraries are covered by 1.4.1 | | |
| 1.5.1 | 1 | Verified | CSL import refuses any document type or entity declaration before the parser runs; stdlib `ElementTree` resolves no external entity (`custom_citation_styles.py`). `tests/test_csl_declarations.py` `test_every_declaration_is_refused_and_never_parsed` (external, parameter and nested entities; the parser is not called), `tests/pg/test_citation_styles_api.py` | | |
| 1.5.2 | 2 | Verified | JSON only; no `pickle`, YAML or `marshal` on input; secret token types refuse pickling (`secret_tokens.py`) | | |
| 1.5.3 | 3 | Partial | One URL parse is both checked and used for outbound images (`person_image.py` pins the address it validated). JSON: Python `json`, the browser and `jsonb` all keep the last of duplicate keys | **Adopt:** refuse a JSON object with a duplicate key at the boundary (`dispatch.decode_json`), so no component can read another value | #1780 |

### V2 Validation and Business Logic

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 2.1.1 | 1 | Verified | Typed contracts in `backend/api_contract/`, published as `docs/api/openapi.json`; family rules in `*_rules.py` | | |
| 2.1.2 | 2 | Verified | `docs/api-contract-boundary.md` "Combined-field rules" defines the rules that relate two or more input values, with the refusal, the function that enforces it and its tests, and names what it leaves out. `tests/test_combined_field_rules.py` fails when a named function or test is gone, a refusal is not in the named code, or a test names none of the row's refusals. The same test collects every capital-letter refusal code in `backend/domain` and `backend/sync`, raised, returned or kept in a constant, and fails on a code that has no row and no excluded kind. Refusals that are only a message or a lower-case code rest on a review on 2026-12-24 of every `raise` in `backend/domain` with its condition; that review did not read `backend/sync` or returned refusals. The rules the index records as not checked (PDF page bounds, restore cycles outside Concept parents and Research questions, Argument targets among them) are named there. A new rule MUST get a row (secure-coding §4.3) | | |
| 2.1.3 | 2 | Verified | Limits listed in TM §5.4, `docs/configuration-reference.md`, field limits (#370) | | |
| 2.2.1 | 1 | Verified | Every route body parsed against its contract; Schemathesis fuzzing (`tests/test_schemathesis_*`) and `tests/pg/test_http_request_fuzz_regressions.py` | | |
| 2.2.2 | 1 | Verified | Validation is server-side in contracts and rules; the browser repeats it only for feedback | | |
| 2.2.3 | 2 | Verified (review) | Domain rules check combinations (revisions, epoch, filing, roles) inside the command | | |
| 2.3.1 | 1 | Verified | Setup token flow, restore stages R0 to commit, processing import order. `tests/pg/test_web_setup.py`, `test_restore_*` | | |
| 2.3.2 | 2 | Verified | Limits enforced (field limits, 50 styles, upload sizes). `tests/pg/test_http_processing.py` | | |
| 2.3.3 | 2 | Verified | One transaction per command (`library_command`); keyed outcomes; `INV-DURABILITY-*` | | |
| 2.3.4 | 2 | Verified | Advisory and row locks, epoch fence. `tests/pg/test_http_concurrency.py` | | |
| 2.3.5 | 3 | Missing | No multi-user approval. Restore replaces a Library and needs the owner and host access; membership changes need the owner. One person can do either alone | **Deferred:** two-person approval for restore and membership changes (§5.4) | #1791 |
| 2.4.1 | 2 | Verified | Login and setup limits; bounded wait queue; body size limits; idle timeouts and absolute rate deadlines for JSON and upload bodies (`dispatch.read_json_body`, `TimedBody`, `tests/test_web_routing.py`). Per session, at most half the threads (two to six) of image fetches and of PDF reads (thumbnails, page labels, PDF writes), and two searches, two metadata lookups and two pasted pictures, run at a time; the others wait without a thread, with 4 or more threads one session's image fetches leave an outbound place for its lookup, and a session that holds the server's places less a reserve for other sessions (a quarter, at least two) gets 429 (`session_share.py`; `tests/test_web_asgi.py`, `tests/test_session_share.py`). Error reports: 30 per account in 10 minutes (`tests/pg/test_server_api_core.py`). TM §5.4, T-API-4 | The bounds are per session and per web process | #1780 |
| 2.4.2 | 3 | Partial | Sign-in attempts are rate limited (6.3.1). Other flows have no minimum human timing: offline sync replays queued operations at machine speed by design (`docs/local-first-sync.md`) | **Deferred:** per-flow timing limits (§5.4) | #59 |

### V3 Web Frontend Security

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 3.1.1 | 3 | Verified | `docs/https.md` ("Browser features") lists each browser security feature PRKS relies on (secure context, HSTS, CSP, `SameSite`, `__Host-`, `HttpOnly`, `nosniff`, `Referrer-Policy`, `Origin`, Fetch Metadata, COOP and CORP, WebAuthn, service worker, IndexedDB), what PRKS uses it for, and the behaviour without it. `tests/test_browser_features_doc.py` fails when a feature row, its use or its behaviour without it is missing, or when the storage rows stop naming the notice text the page shows | | #1786 |
| 3.2.1 | 1 | Verified | `nosniff` and a declared type on every response. Every answer except an HTML page or a frontend file (JSON, errors, PDFs, images, backups) carries the CSP `sandbox` directive, so opened directly it runs no script, form or plugin and has no same-origin access; file bytes are sent `Content-Disposition: attachment` (5.4.1). `dispatch.finalize`; `tests/test_web_routing.py` (`test_every_private_answer_is_sent_no_store_whatever_its_handler_set`), `tests/pg/test_server_api_freshness.py` (`ShellTests`), and the live contract check on every answer seen through the PostgreSQL HTTP test clients, refusals and unmatched `/api/` paths included (`tests/contract_check.py` `check_private_sent`, run by `tests/pg/http_fixtures.py` and `tests/pg/test_web_setup.py`) | | #1786 |
| 3.2.2 | 1 | Partial | Vue text interpolation; `sign-in.js` builds nodes with text. Every HTML sink is listed by what it takes (`tests/test_frontend_html_sinks.py`, 1.1.2) | The 60 legacy builders escape text into HTML strings, not text nodes. The test keeps them from growing; they go as the Vue migration replaces their pages | #1780 |
| 3.2.3 | 3 | Partial | Vue components and ES modules; DOMPurify with `SANITIZE_DOM` for Markdown (`markdown-sanitize.js`); no global stored on `document` | **Adopt:** Legacy classic scripts share `window.prks*` globals and read DOM nodes by id; ESLint has no `no-implicit-globals` rule for them | #1780 |
| 3.3.1 | 1 | Partial (accepted exception) | Under HTTPS (an `https` public origin or PRKS's own TLS) both cookies are `Secure` with the `__Host-` prefix, and only prefixed names are read (`backend/api/session.py`). `tests/pg/test_http_session.py`, `tests/pg/test_http_admission.py` | Plain HTTP on loopback keeps bare, non-`Secure` cookies: E1, accepted 2026-12-10 (§4.1) | |
| 3.3.2 | 2 | Verified | `SameSite=Strict` on both cookies (`session._set_cookie`). `tests/pg/test_http_session.py` | | |
| 3.3.3 | 2 | Partial (accepted exception) | Under HTTPS: `__Host-prks_session` and `__Host-prks_login_device`, both `Path=/`, no `Domain`, `Secure`; a bare name is ignored. Only the sign-in handler reads the device cookie. `tests/pg/test_http_session.py` | Plain HTTP on loopback: E1, accepted 2026-12-10 (§4.1) | |
| 3.3.4 | 2 | Verified | `HttpOnly`; tokens only in `Set-Cookie`, never in a body. `tests/pg/test_http_session.py` | | |
| 3.3.5 | 3 | Verified (review) | Two cookies, each a fixed name and a 43-character token with fixed attributes (`session.set_cookie`, `secret_tokens.py`), far below 4096 bytes |  |  |
| 3.4.1 | 1 | Partial (accepted exception) | `max-age=31536000; includeSubDomains` on every response over PRKS's own TLS (`dispatch.HSTS_VALUE`), the busy `503`, the `400` for a request the parser refuses and the `500` for a request that fails before its answer included (`asgi._own_answer_headers`; `tests/pg/test_http_session.py`, `tests/test_web_asgi.py`). D4: the `docs/https.md` Caddyfile sends it once on every HTTPS answer, PRKS's and Caddy's own `502`, and never over plain HTTP; "Host name and HSTS" states what `includeSubDomains` requires of the names below the PRKS host. `scripts/ci/test_proxy_compose.sh` (deployment validation) runs the `docs/https.md` Compose override and Caddyfile with the PRKS image; only the issuer is Caddy's local CA | Go's HTTP server inside Caddy answers a request it cannot parse (`400`, `501`) before any configuration runs, without HSTS: E20, accepted 2026-12-19 (§4.1) | #1786 |
| 3.4.2 | 1 | Verified (review) | No `Access-Control-Allow-*` header anywhere; cross-origin calls are refused by Origin checks | | |
| 3.4.3 | 2 | Verified | Global CSP: `object-src 'none'`, `base-uri 'none'`, allowlist (`dispatch.CONTENT_SECURITY_POLICY`). `tests/test_frontend_csp.py` | L3 condition (per-response nonces or hashes; owner #340): **Deferred:** no inline script exists; hash every classic script once the legacy script distribution is retired (#340) | |
| 3.4.4 | 2 | Partial (accepted exception) | `nosniff` on every response PRKS sends: those `finalize` writes, and the busy `503`, the parser's `400` and the `500` for a request that fails before its answer (`asgi._own_answer_headers`). D4: the Caddyfile's `refusal_headers` gives the answers Caddy writes (the plain-HTTP `308` and `403`, the `502` while PRKS is unreachable) the same headers. `tests/pg/test_server_api_freshness.py`, `tests/test_web_asgi.py`, `scripts/ci/proxy_check.py` | Go's own `400` and `501` in Caddy carry no header: E20, accepted 2026-12-19 (§4.1) | #1786 |
| 3.4.5 | 2 | Verified | `Referrer-Policy: no-referrer`. `tests/pg/test_server_api_freshness.py` | | |
| 3.4.6 | 2 | Partial (accepted exception) | `frame-ancestors 'none'` on every response PRKS sends and every answer Caddy writes, as 3.4.4; the page that holds one player of a site the Owner allowed has `frame-ancestors 'self'` (`tests/pg/test_player_sites_api.py`) | As 3.4.4: E20, accepted 2026-12-19 (§4.1) | #1786 |
| 3.4.7 | 3 | Verified | Every response names a report location: CSP `report-uri /csp-report` and `report-to csp` with `Reporting-Endpoints` (`dispatch.CONTENT_SECURITY_POLICY`). `POST /csp-report` is public, reads at most 16 KiB, records one `csp.violation` event with the directive name only, and records at most 60 per hour per process (`tests/test_csp_reports.py`) | | #1787 |
| 3.4.8 | 3 | Verified | `Cross-Origin-Opener-Policy: same-origin` on every page and frontend file (`dispatch.security_headers`); sandboxed answers omit it, since browsers refuse a sandboxed document with COOP. A video player is a frame, not a popup, and the PDF viewer is same-origin, so neither depends on an opener. `tests/pg/test_server_api_freshness.py` (`test_every_kind_of_response_carries_the_security_headers`) | | #1786 |
| 3.5.1 | 1 | Verified | Origin and `Sec-Fetch-Site` check on every `/api/` mutation, sign-in included (`session.origin_allowed`). `tests/pg/test_http_admission.py`, `test_http_trust.py` | | |
| 3.5.2 | 1 | N/A | PRKS does not rely on CORS preflight; 3.5.1 applies | | |
| 3.5.3 | 1 | Verified | Mutations use POST, PUT, PATCH, DELETE. The two GET routes that may fill a derived image cache (`/api/remote-images`, Person `profile-image`) write only for a request the browser marks `Sec-Fetch-Site: same-origin` (`Request.same_origin_fetch`). A miss fetches only for exactly one `Sec-Fetch-Site` of `same-origin` or `none` (the user's own navigation) (`Request.page_or_user_fetch`). Any other miss, a `cross-site` or `same-site` one, one with no header or more than one included, is a `404` and fetches nothing. The maintainer chose this on 2026-12-18: a browser without Fetch Metadata and a script client that sends no `Sec-Fetch-Site` see only saved copies. A `none` GET never fills the cache: a saved copy is still served, and a miss serves the fetched bytes without saving them. `SameSite=Strict` also keeps cross-site loads unauthenticated. `tests/pg/test_server_api_remote_images.py` (`test_only_a_request_from_the_prks_page_saves`), `tests/pg/test_server_api_people.py` (`test_only_a_request_from_the_prks_page_fills_the_cache`) | | #1786 |
| 3.5.4 | 2 | Verified | PRKS serves from the origin root and has no sub-path mode. `docs/https.md` ("Host name and HSTS") requires a host name of its own and forbids routing other paths of it to another application. The documented Caddy site sends every path to PRKS: the D4 check gets PRKS's page at `/`, PRKS's `404` for a missing file and PRKS's API answers through it (`scripts/ci/test_proxy_compose.sh` (deployment validation) runs the `docs/https.md` Compose override and Caddyfile with the PRKS image; only the issuer is Caddy's local CA) | | #1786 |
| 3.5.5 | 2 | Verified (review) | Only `BroadcastChannel`, `MessageChannel` and the service worker (same origin); handlers check message shape | | |
| 3.5.6 | 3 | Verified (review) | No JSONP: JSON responses are `application/json` and no route reads a callback parameter (`backend/web/http.py`) |  |  |
| 3.5.7 | 3 | Verified (review) | The server builds no JavaScript (1.2.3); every script is a static file of the frontend directory |  |  |
| 3.5.8 | 3 | Verified | `Cross-Origin-Resource-Policy: same-origin` on every answer PRKS writes (`dispatch.security_headers`, the busy `503`, the parser's `400` and the fallback `500` included), so no other origin, same-site included, can load a PDF, thumbnail, image or JSON answer as a subresource. `SameSite=Strict` cookies also keep a cross-site embed unauthenticated. `tests/pg/test_server_api_freshness.py` (`test_every_kind_of_response_carries_the_security_headers`) | | #1786 |
| 3.6.1 | 3 | Verified | Every script, style and font is served from the origin; CSP `default-src 'self'` (`tests/test_frontend_csp.py`). A video player is a frame, not an asset |  |  |
| 3.7.1 | 2 | Verified | No plugins or deprecated client technology | | |
| 3.7.2 | 2 | Verified (review) | The server sends no `Location` to another host | | |
| 3.7.3 | 3 | Missing | The server sends no off-site redirect (3.7.2). Links in Library content open the target directly, with `rel=noopener noreferrer` | **Deferred:** members are invited and see the link target. Reassess for Web ingestion (#42) or any public sharing, which bring third-party links | #42 |
| 3.7.4 | 3 | Not verified | Preload is a property of the operator's domain (D4, D5). PRKS sends HSTS under HTTPS (3.4.1) but cannot submit a domain | **Optional:** `docs/https.md` MAY describe HSTS preload for an Internet-facing deployment with a dedicated domain | #1786 |
| 3.7.5 | 3 | Verified | As `docs/https.md` ("Browser features") documents, and as the maintainer chose on 2026-12-19 (warn, never block): on load the page checks for a service worker (a refused registration counts as none) for an IndexedDB that opens a database (`prksIndexedDBUsable` in `local-store.js`), and for a secure context. Each missing one shows a lasting top-bar notice with its effect: "Address not secure" with the address to use, "Opens online only", or "Edits cannot be saved" while reading still works. A tap, a click or the keyboard on the notices opens their full sentences, also where only the icons show, and Settings → Diagnostics repeats the sentences. `tests/browser/run_sw_selftest.js` (probe outcomes; a worker whose `indexedDB` getter throws still sends PDF and note-figure reads to the server), `frontend-app/src/app-shell/chrome.test.ts` (notices), `tests/e2e/test_offline.py` in Chromium: `test_online_prks_works_with_indexeddb_disabled` (no IndexedDB, loopback owner) and `..._denied` (reading `indexedDB` throws `SecurityError`, session sign-in: the page starts signed out, shows the sign-in dialog, signs in by password and passkey) and `test_online_prks_works_with_all_site_storage_denied` (`indexedDB` and `localStorage` both throw), and `test_signed_out_page_signs_in_when_storage_and_the_service_worker_are_denied` (`indexedDB` and `navigator.serviceWorker` throw; sign-in opens, both notices show) each read the Library, show the notice and refuse metadata saves; `test_feature_notices_keep_the_ribbon_controls_in_a_narrow_main_column` (service worker API removed) shows the service-worker notice, and `test_feature_notices_and_reconnecting_leave_new_file_tappable_on_a_phone` (320 px touch) taps each icon-only notice and reads both sentences; `test_diagnostics_keeps_unsent_changes_when_only_the_offline_cache_fails` (the offline cache database has a newer version, IndexedDB works) shows no notice, and Diagnostics names only the cache and still counts the changes that wait on the device | | #1786 |

### V4 API and Web Service

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 4.1.1 | 1 | Verified | JSON `application/json; charset=utf-8`; errors, probes and BibTeX `text/plain; charset=utf-8`; backup progress `application/x-ndjson; charset=utf-8`. Static files take their type only from `static.STATIC_CONTENT_TYPES`, each text type with `charset=utf-8` (`tests/test_web_asgi.py` `test_static_files_carry_type_length_cache_and_last_modified`, `test_static_shell_and_spa_fallback`) | | #1786 |
| 4.1.2 | 2 | Verified | PRKS sends no HTTP-to-HTTPS redirect; its own TLS does not listen on plain HTTP. In D4 the proxy owns it: the `docs/https.md` Caddyfile turns off Caddy's redirect of every path, redirects only page loads (`GET` or `HEAD` outside `/api/`) and refuses every other plain-HTTP request (403) ("Redirects"). The D4 check: `GET` and `HEAD` pages get `308` to the same path and query over HTTPS; `/api`, `/api/...`, `POST` and `PUT` get `403` with no `Location` (`scripts/ci/test_proxy_compose.sh` (deployment validation) runs the `docs/https.md` Compose override and Caddyfile with the PRKS image; only the issuer is Caddy's local CA) | | #1786 |
| 4.1.3 | 2 | Verified | `proxy_headers=False`; `X-Forwarded-Host`/`Proto`/`Forwarded` never read; `X-Forwarded-For` only from `PRKS_TRUSTED_PROXIES`. `tests/pg/test_http_trust.py` | | |
| 4.1.4 | 3 | Verified | `dispatch.METHODS` allows only GET, HEAD, POST, PUT, PATCH, DELETE; others answer 501; a known path with another method answers 405 with `Allow`; no OPTIONS preflight is served (3.5.2). `tests/test_web_routing.py` |  |  |
| 4.1.5 | 3 | Missing | No per-message signatures. Restore and account changes travel over TLS only; behind a D4 proxy they cross two hops | **Deferred:** signed requests for restore and delegated agent actions (§5.4) | #47 |
| 4.2.1 | 2 | Verified | PRKS: h11 frames by `Transfer-Encoding`; unread body closes the connection; uploads refuse `Transfer-Encoding` (§2.2, `tests/test_web_asgi.py`). D4 chain: Caddy refuses two `Content-Length` values, a space before the colon, an unknown or listed `Transfer-Encoding` and a CR in a field value (`400` or `501`, connection closed); with both `Content-Length` and `Transfer-Encoding: chunked` it frames by `Transfer-Encoding` and sends PRKS that framing only (PRKS answers the report `411 Length Required`, then `404` for the next request), and the next requests on other connections each get their own answer (`scripts/ci/proxy_check.py`, `framing`; `scripts/ci/test_proxy_compose.sh` (deployment validation) runs the `docs/https.md` Compose override and Caddyfile with the PRKS image; only the issuer is Caddy's local CA) | | #1786 |
| 4.2.2 | 3 | Partial | PRKS component: h11 refuses a response body longer or shorter than its `Content-Length` (`asgi.py`) | **Adopt:** a disposable D4 check of the messages each hop generates, separate from the request check of 4.2.1: fixed-length responses (`Content-Length`) and streamed responses (chunked in HTTP/1.1, no `Content-Length`) from PRKS through the proxy, over HTTP/1.1, HTTP/2 and HTTP/3 (or a verified statement that HTTP/3 is off); for each, check that the client receives exactly the bytes the framing states, and that no hop sends a `Content-Length` that differs from the framed length. Add a PRKS-side test for a streamed response that carries no `Content-Length` | #1786 |
| 4.2.3 | 3 | Not verified | PRKS speaks HTTP/1.1 only (h11, `asgi.py`), so it sends and accepts no HTTP/2 or HTTP/3 message (D1 to D3, D5). In D4 the proxy translates HTTP/2 or 3; the documented Caddy example publishes `443/udp` and leaves HTTP/3 on (`docs/https.md`) | **Adopt:** a disposable D4 check, for each protocol the supported proxy configuration enables (HTTP/2 and HTTP/3, or a verified statement that HTTP/3 is off): send requests with connection-specific header fields and check that the proxy refuses or strips them before PRKS; check that responses PRKS generates reach the client in HTTP/2 and HTTP/3 without connection-specific fields | #1786 |
| 4.2.4 | 3 | Not verified | As 4.2.3; h11 refuses CR or LF in header fields | **Adopt:** the same D4 check, for every protocol the supported proxy configuration enables (HTTP/2 and HTTP/3, or a verified statement that HTTP/3 is off), sends CR, LF and CRLF in header names and in header values, and checks that the proxy refuses them and PRKS never receives a split header | #1786 |
| 4.2.5 | 3 | Partial | Outbound (backend side done): every outbound request sends a URL of at most 2048 bytes (`outbound.MAX_URL_BYTES`; fixed providers refuse a longer one, user image URLs are refused when saved) and only fixed header fields (TM §5.2; `tests/test_outbound.py`, `tests/test_portrait_url_parity.py`). The server refuses a request line over 65 536 bytes (414) and a head over 65 536 bytes (431, `backend/web/asgi.py`) | **Adopt:** two sides, both needed before Verified. Frontend (#1780): the browser builds request targets with no byte budget. The command palette input has no length limit, `fetchSearch` (`frontend/js/api.js`) URL-encodes the query and `request-coordinator.js` sends it unchecked, so 11 000 `é` characters give a target over 66 000 bytes and the server answers 414. Set request-target and header budgets for browser requests to PRKS that count bytes after encoding and fit the receiver and documented proxy limits; refuse or bound the input before the request. Regression through a real browser request-construction path | #1780 |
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
| 5.2.1 | 1 | Verified | Size limits on every upload. Every parse of an untrusted file runs in a restricted child with wall time, CPU time, address-space, file-size, open-file and total scratch-space limits (text 300 s, marked text 120 s, page labels 30 s, thumbnail 20 s, image 20 s, qpdf 120 s, PDF repair 120 s; 2 GiB address space), at most one child per CPU per process. `tests/test_restricted_process.py` (limit probes and caller bounds), `tests/test_pdf_text_bounded.py`, `tests/test_pdf_linearize_durability.py` | | |
| 5.2.2 | 1 | Verified | Upload and fetch: PDF `application/pdf` and `%PDF-`, then parsed. Images (fetched, and an uploaded portrait of at most 8 MB): content type, Pillow format allowlist, re-encode. Pictures as sources: content type, first bytes, then decoded in full. CSL: XML parse. Backups: ZIP structure and manifest. Restore: before any object is written, every object must be the type its namespace and name declare (`asset-objects`: `.pdf` and `%PDF-`; `portraits` and `remote-images`: `.webp` or `.jpg` and that signature), else the restore is refused (`object_type`). `tests/pg/test_http_processing.py`, `tests/test_person_image_fetch.py`, `tests/pg/test_server_api_people.py` `test_what_is_no_picture_changes_nothing`, `tests/pg/test_restore_staging.py` `test_an_object_that_is_not_the_type_its_name_declares_is_refused` (HTML as a PDF, a PDF as a WebP, a JPEG under a WebP name, SVG as a JPEG; a valid backup stages) | | |
| 5.2.3 | 2 | Verified | Entry count, declared uncompressed size, ratio and free space checked before any read (`archive.py` `Limits`). `tests/pg/test_restore_staging.py`, `INV-BACKUP-001` | | |
| 5.2.4 | 3 | Missing | Per-upload limits only (TM §5.4) | **Adopt:** per-user storage quota and file count, with 15.2.2 | #1780 |
| 5.2.5 | 3 | Verified | Backups are the only archive; a link or special entry is refused before any read and nothing is extracted (`archive.py` `_is_regular`). `tests/pg/test_restore_staging.py` `test_links_and_special_entries_are_refused` |  |  |
| 5.2.6 | 3 | Partial | Pictures as sources: at most 200 Mpx and 65 535 px per edge before decode (`picture_tiles.py`, `tests/pg/test_pictures.py`). Remote fetch and uploaded portraits: at most 25 Mpx and 12 000 px per edge before decode, Pillow's bomb check fails closed (`person_image.py`). `tests/test_person_image_fetch.py` `test_dimension_and_pixel_limits`, `test_decompression_bomb_fail_closed`. Not covered: a restored backup brings portrait and remote-image objects that staging checks by recorded size, SHA-256, name and file signature (5.2.2), not by pixel size; no pixel limit applies to them | **Adopt:** apply the same pixel and edge limits to image objects that restore accepts, keep valid backup contents, and add a synthetic restore regression with an oversized image; the same restore regression covers image metadata (row 14.2.8, #1801). The archive byte limits are not a pixel limit | #1780 |
| 5.3.1 | 1 | Verified | Managed files live in the data root, outside the static root; served only as data with `nosniff` | | |
| 5.3.2 | 1 | Verified | `StorageKey` and `resolved_child_path`; user file names never build a path. `INV-STORAGE-*` | | |
| 5.3.3 | 3 | Verified | Member names never build a path: R0 refuses unsafe names and staging streams members into `COPY` or the storage backend (`archive.py`). `tests/pg/test_restore_staging.py` `test_unsafe_member_names_are_refused` |  |  |
| 5.4.1 | 2 | Verified | Every file answer of the API is `Content-Disposition: attachment` with a name the server makes (`http.attachment`): backups by the Library name without control, format and file-system characters, and the time (`format.backup_file_name`), PDFs `document.pdf`, thumbnails `thumbnail.<type>`, portraits and saved remote images `image.<type>`. No client file name reaches the header. Frontend files are PRKS's own code and assets, not user files, and are served inline. The OpenAPI document requires the header on each, in the form `attachment; filename="<name>"` with a nonempty name (`contract.ATTACHMENT`); `tests/test_contract_check.py` (`test_a_file_answer_must_name_its_attachment`, `test_a_file_answer_names_a_file_to_save`), `tests/pg/test_server_api_freshness.py`, `tests/pg/test_server_api_remote_images.py` | | #1786 |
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
| 6.3.3 | 2 | Verified | Every account of every instance with accounts signs in with its password and then a passkey with user verification, or a one-time recovery code in place of the passkey (`login.py` two-step sign-in, `passkeys.py`). An account without a passkey cannot sign in; only a one-time code adds the first one (maintainer, 2026-12-15: "every account, everywhere"; E10 withdrawn). `loopback-owner` has no sign-in (E1). `tests/pg/test_passkeys.py`, `tests/e2e/test_browser_scope.py` (`test_the_owner_adds_a_member_and_resets_a_forgotten_password_with_one_time_codes`, Chromium virtual authenticator), `tests/e2e/test_first_run.py` | L3 condition (hardware-backed, phishing-resistant factor): **Optional:** a policy that requires WebAuthn security keys | #1782 |
| 6.3.4 | 2 | Verified | Every `/api/` request through `session.handle`; route families registered in the authorization matrix. `tests/pg/test_http_authorization_matrix.py` | | |
| 6.3.5 | 3 | Verified | In-app security notices (`account_notices.py`; PRKS sends no mail): failed sign-ins at the password step, the right password with a refused, late or missing second step (partial authentication), and a finished sign-in from a browser without a known login device. The second step answers the notices from before the sign-in and the sign-in dialog shows them; Settings > Account lists them until dismissed, or for 90 days after their last event (`docs/login-security.md` "Security notices"). `tests/pg/test_account_notices.py`, `tests/pg/test_http_account_factors.py`, `tests/e2e/test_browser_scope.py` (`test_a_browser_without_a_session_signs_in_on_the_page`), `frontend-app/src/features/settings/SettingsAccountNotices.test.ts` | An attacker who signs in first can dismiss the notices (T-AUTH-10) | #1787 |
| 6.3.6 | 3 | Verified (review) | PRKS sends no mail (1.3.11); no factor uses email |  |  |
| 6.3.7 | 3 | Verified | A notice in the transaction of each change: password change, password set with a one-time code, passkey added after the first or removed, new recovery codes, operator passkey reset (`admin reset-passkeys`). A login name never changes. Shown at the next sign-in and in Settings > Account, as 6.3.5. `tests/pg/test_account_notices.py` (`AccountChangeNoticeTests`) | | #1787 |
| 6.3.8 | 3 | Verified | Unknown, wrong, disabled and passwordless accounts answer alike and cost the same (dummy Argon2id hash, `login.py`); unknown accounts are rate limited like real ones. No registration or self-service reset. `tests/pg/test_login.py` |  |  |
| 6.4.1 | 1 | Verified | Setup and bootstrap tokens: 256-bit, expiring, single use, never a password. An account a Library owner creates has no password: the owner gets a 256-bit setup code (72 h, single use, replaced by a new one, only its SHA-256 stored) and only the holder chooses the password (`setup_codes.py`). `tests/pg/test_web_setup.py`, `tests/pg/test_members.py` (`SetupCodeTests`), `tests/pg/test_http_members.py` | | |
| 6.4.2 | 1 | Verified | No hints or secret questions | | |
| 6.4.3 | 2 | Verified | A forgotten password is reset with a one-time code from the Library owner or the host operator (`admin reset-password`); its holder chooses the new password, the policy applies, and every session and login device ends and the account limit clears (`setup_codes.set_password`). A reset keeps every passkey, so it never bypasses the second factor. `tests/pg/test_admin_reset_password.py`, `tests/pg/test_members.py`, `tests/pg/test_http_members.py`, `tests/pg/test_passkeys.py` (`test_a_reset_code_keeps_the_passkeys`) | | |
| 6.4.4 | 2 | Verified | A first passkey is enrolled only with a one-time code from the Library owner or the host operator. Whoever lost every passkey and recovery code gets a new one only from the host operator (`admin reset-passkeys`): the same or a stronger proof than at enrolment. The reset deletes the passkeys and recovery codes, ends every session and login device and issues a code; a Library owner cannot remove a factor. `tests/pg/test_admin_reset_password.py` (`test_reset_passkeys_forgets_them_signs_out_and_prints_a_code`), `tests/pg/test_passkeys.py` (`test_the_operator_resets_passkeys_and_the_holder_registers_a_new_one`) | | |
| 6.4.5 | 3 | N/A | No authenticator expires: passwords do not (6.2.10), passkeys and recovery codes do not; setup tokens and codes are single-use and issued by an owner or the operator | | |
| 6.4.6 | 3 | Partial | An administrator starts a reset and never chooses the password: the Library owner (Settings > Members, `members.new_setup_code`) or the host operator (`admin reset-password`, `members.operator_issue_code`) gets a one-time code (256 bits, 72 h, single use), and only the code holder chooses the password at `POST /api/account/setup`; issuing changes nothing until the code is spent. `tests/pg/test_http_members.py` (`test_the_owner_resets_a_forgotten_password_and_only_the_member_chooses_the_new_one`), `tests/pg/test_admin_reset_password.py` | **Adopt:** the code reaches the account holder only. The issuer can read the code and could spend it until SMTP delivery sends it to the account holder: an accepted residual risk (T-AUTHZ-7; maintainer 2026-12-14 for setup, 2026-12-15 for resets). An owner issues codes only for accounts of their Library alone | #1791 |
| 6.5.1 | 2 | Verified | A recovery code is deleted in the transaction that spends it, under the account row lock; a second use is refused (`recovery_codes.spend`). `tests/pg/test_passkeys.py` (`test_a_recovery_code_signs_in_once`, `test_a_consumed_device_undoes_the_counter_and_the_recovery_code`) | | |
| 6.5.2 | 2 | Verified | Recovery codes have 120 bits of entropy and are stored as SHA-256 of the normalized code only (`prks.recovery_codes`); no other lookup secret exists | | |
| 6.5.3 | 2 | Verified | Recovery codes come from `secrets.choice` (CSPRNG); WebAuthn challenges from `secrets.token_bytes` (`recovery_codes.py`, `passkeys.new_challenge`). No TOTP or out-of-band code | | |
| 6.5.4 | 2 | Verified | Recovery codes: 24 Crockford base32 characters, 120 bits (`recovery_codes.py`). No out-of-band code | | |
| 6.5.5 | 2 | N/A | No out-of-band or TOTP today; applicable if #1782 adds TOTP | | #1782 |
| 6.5.6 | 3 | Verified | Password: change and reset; sessions and login devices: revocable (7.4.3, 7.5.2). The holder removes a lost passkey and replaces every recovery code in Settings > Account after a step-up with another passkey (`account_factors.remove_passkey`, `new_recovery_codes`); the last passkey stays until another is added, and whoever lost every passkey signs in with a recovery code and adds one. The host operator revokes every passkey and recovery code of an account (`admin reset-passkeys`). `tests/pg/test_account_factors.py`, `tests/pg/test_http_account_factors.py`, `tests/pg/test_admin_reset_password.py`, `tests/e2e/test_browser_scope.py` (`test_the_owner_manages_passkeys_and_proves_one_before_a_member_change`) | | |
| 6.5.7 | 3 | N/A | No biometric factor |  |  |
| 6.5.8 | 3 | N/A | No TOTP today | If #1782 adds TOTP: server clock only | #1782 |
| 6.6.1 | 2 | N/A | No phone or SMS factor (#1782 excludes SMS) | L3 condition (no phone or SMS): holds | |
| 6.6.2 | 2 | N/A | No out-of-band mechanism | | |
| 6.6.3 | 2 | N/A | No out-of-band mechanism | | |
| 6.6.4 | 3 | N/A | No push factor |  |  |
| 6.7.1 | 3 | Verified | Attestation is `none`, so PRKS keeps no attestation certificates. Each passkey's COSE public key is a server-owned row of `prks.passkeys`, written once at registration; the runtime role can update only `sign_count` and `last_used_at` (`850_runtime_privileges.sql`). `tests/pg/test_runtime_privileges.py` (`test_a_passkey_keeps_its_key_and_owner`) | | |
| 6.7.2 | 3 | Verified | 256-bit challenges from `secrets.token_bytes`. A sign-in challenge lives in one waiting sign-in that the answer deletes before it is checked; a registration challenge lives on the code row and is cleared by the answer. `tests/pg/test_passkeys.py` (`test_a_waiting_sign_in_takes_one_answer`, `test_a_refused_registration_clears_the_challenge_and_keeps_the_code`) | | |
| 6.8.1 | 2 | N/A | No identity provider | | |
| 6.8.2 | 2 | N/A | No identity provider | | |
| 6.8.3 | 2 | N/A | No SAML | | |
| 6.8.4 | 2 | N/A | No identity provider | | |

### V7 Session Management

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 7.1.1 | 2 | Verified | Idle (1 hour) and maximum (24 hours) lifetimes and their NIST SP 800-63B-4 AAL2 justification documented (`docs/login-security.md` "Session lifetime"); settings capped at these values. `tests/pg/test_sessions.py` | | |
| 7.1.2 | 2 | Verified | Concurrency policy documented: any number of sessions, one for each browser (`docs/login-security.md` "Concurrent sessions"). Listing and ending one session is 7.5.2 (#1798) | | |
| 7.1.3 | 2 | N/A | No federation | | |
| 7.2.1 | 1 | Verified | `sessions.resolve_session` in PostgreSQL. `tests/pg/test_sessions.py` | | |
| 7.2.2 | 1 | Verified | Dynamic reference tokens | | |
| 7.2.3 | 1 | Verified | 256-bit `secrets` tokens (`secret_tokens.py`) | | |
| 7.2.4 | 1 | Verified | New token at login; earlier browser session revoked (`session._signed_in`). `tests/pg/test_http_session.py` | | |
| 7.3.1 | 2 | Verified | Sliding idle timeout, default 60 minutes, 1 to 60 (`PRKS_SESSION_IDLE_MINUTES`); every lookup applies the process's idle limit to the stored last use, so a session made under a longer limit ends and is not revived. `tests/pg/test_sessions.py` | | |
| 7.3.2 | 2 | Verified | Maximum lifetime from sign-in, default 24 hours, 1 to 24 (`PRKS_SESSION_MAX_HOURS`); renewal never passes it; a web start stores both limits in every live session, so a lower value ends older sessions and a later higher value does not revive them. `tests/pg/test_sessions.py`, `tests/pg/test_web_start.py` | | |
| 7.4.1 | 1 | Verified | `revoked_at` and expiry checked on every request; renewal locks and re-checks. `tests/pg/test_sessions.py` | | |
| 7.4.2 | 1 | Verified | `members.py`: a disable revokes every session of the account and deletes its login devices and setup code; a removal deletes the membership and its sessions (and the devices when no Library is left); a demotion revokes the member's sessions in that Library; all in the transaction that shrinks access. Re-enabling revives no session. `tests/pg/test_members.py` (`RemoveAndDisableTests`, `test_a_change_waits_for_the_members_command_in_flight_and_refuses_the_next`), `tests/pg/test_http_members.py` (`assert_signed_out`: session read, write and queued sync operation answer 401 with nothing written) | | |
| 7.4.3 | 2 | Verified | A password change or reset ends every session and login device of the user in the same transaction; the changing browser gets a new session. The first passkey is added by spending a code, which does the same; `admin reset-passkeys` ends every session and login device. Adding or removing a passkey and new recovery codes in Settings > Account keep the sessions and give the option on the same page: **Sign out other sessions**, and the notice after a removal points to it. `tests/pg/test_password_change.py`, `tests/pg/test_admin_reset_password.py`, `tests/pg/test_account_sessions.py`, `frontend-app/src/features/settings/SettingsAccountPasskeys.test.ts` | | |
| 7.4.4 | 2 | Verified | Sign out icon button in the sidebar header on every page of a password sign-in (in the drawer on narrow screens), and Sign out of this browser in Settings > Account; both call `prksBrowserScope.signOut()`, which ends the server session and retires every page of the scope. `frontend-app/src/app-shell/chrome.test.ts`, `SettingsAccountSessions.test.ts`, `tests/browser/run_browser_scope_selftest.js` | | |
| 7.4.5 | 2 | Verified | The Library owner lists a member's live sessions in this Library and signs out one or all of them after the owner's current password (`credentials.list_member_sessions`, `end_member_sessions`; `GET /api/members/{id}/sessions`, `POST …/sessions/end`; Settings > Members). Editors and readers are refused before the password check; a wrong password ends nothing and counts against the owner's reauthentication limit; the owner's asking session and the member's sessions in other Libraries stay. The host operator: `prks admin end-sessions LOGIN` or `--all`. `tests/pg/test_http_members.py` (`MemberSessionsTests`), `tests/pg/test_admin_end_sessions.py`, `frontend-app/src/features/settings/SettingsMembers.test.ts` | | |
| 7.5.1 | 2 | Verified | A password change requires the current password (`credentials.change_password`). Adding or removing a passkey and new recovery codes require a step-up in the last five minutes, checked again under the session lock (`account_factors.py`): in a running session a passkey with user verification (a multi-factor cryptographic authenticator); or a fresh sign-in, which is the password and then a passkey or a recovery code (the documented route for a holder who lost every passkey). A recovery code never steps up a running session. `tests/pg/test_password_change.py`, `tests/pg/test_account_factors.py`, `tests/pg/test_http_account_factors.py`, `tests/e2e/test_browser_scope.py` | | |
| 7.5.2 | 2 | Verified | Settings > Account lists the user's live sessions (`GET /api/account/sessions`) and signs out one or every other one after the current password (`POST /api/account/sessions/end`, `reauth:` limiter key, session rechecked in the write). `tests/pg/test_account_sessions.py`, `SettingsAccountSessions.test.ts` | | |
| 7.5.3 | 3 | Verified | Password change and ending sessions need the current password (`credentials._reauthenticate`). Backup download and restore, every membership change and every factor change need a step-up in the last five minutes: a passkey proved again in the running session, or a fresh sign-in (password, then a passkey or a recovery code) (`route(..., step_up=True)`; `authorize` refuses with 403 `step_up_required` after the capability check, in the transaction that does the work; a restore checks it again when its run starts). `tests/test_web_routing.py` (step-up route pin), `tests/pg/test_http_account_factors.py`, `tests/pg/test_account_factors.py` (`test_the_transaction_that_does_the_work_checks_the_step_up_again`), `tests/pg/test_restore_commit.py` (`test_a_step_up_that_ran_out_before_the_run_starts_refuses_it`, `test_a_step_up_that_runs_out_while_the_run_waits_for_the_session_lock_refuses_it`), `tests/pg/test_password_change.py`, `tests/pg/test_account_sessions.py`, `tests/e2e/test_browser_scope.py` | | |
| 7.6.1 | 2 | N/A | No federation | | |
| 7.6.2 | 2 | N/A | No federation | | |

### V8 Authorization

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 8.1.1 | 1 | Verified | `docs/postgresql-architecture.md` §9.4; `docs/login-security.md` "What every other route needs" | | |
| 8.1.2 | 2 | Verified | Rule: no field-level difference; every Library member reads every Library field, roles decide writes; account secrets are never serialized (TM §4) | | |
| 8.1.3 | 3 | Partial | Attributes in use: client address (limiter, loopback, trusted proxies), login-device cookie, `Origin` and `Sec-Fetch-Site`, time (session lifetimes). Each is described where it is used (`docs/login-security.md`, `docs/https.md`) | **Adopt:** one list in `docs/login-security.md` | #1780 |
| 8.1.4 | 3 | Partial | Thresholds and actions documented per control: attempt limits and lockout avoidance (`docs/login-security.md`), refusal of plain HTTP and foreign origins | **Adopt:** same list, with each attribute, threshold and action (allow, deny); no risk scoring | #1780 |
| 8.2.1 | 1 | Verified | `route_capability` and `authorize()`; `/api/members` is `ADMIN_LIBRARY`. `tests/pg/test_http_authorization_matrix.py` (members rows; refusals leave members, accounts and setup codes unchanged), `test_authorization.py`, `tests/pg/test_members.py` (`test_editors_and_readers_are_refused_with_no_side_effect`) | | |
| 8.2.2 | 1 | Verified | Forced RLS and `library_id` predicates. An owner acts only on members of their own Library and never disables or issues a code for an account that also belongs to another Library. `tests/pg/test_library_isolation.py`, `INV-RLS-001`, cross-Library tests per command (`tests/pg/test_members.py` `CrossLibraryTests`) | | |
| 8.2.3 | 2 | Verified (review) | Typed response DTOs; no password hash or token in any response | | |
| 8.2.4 | 3 | Partial | Attempt limits by account, address and login device; transport and origin checks. No location, time-of-day or device-posture decisions | **Deferred:** no mandatory risk scoring (maintainer direction, #1823). Reassess for Internet-facing institutional deployments once MFA exists (#1782) | #1782 |
| 8.3.1 | 1 | Verified | Server decides from `RequestContext` in the transaction | | |
| 8.3.2 | 3 | Partial | Server: every request reads membership and role in its transaction; a demotion refuses the next write, a removal the next request. The owner's role, removal and disable commands revoke the affected sessions in the same transaction, wait for a command in flight and refuse its next one. `tests/pg/test_authorization.py`, `tests/pg/test_http_route_failures.py`, `tests/pg/test_members.py` | **Adopt:** Offline copies stay readable on the device after a removal (14.3.x) | #1784 |
| 8.3.3 | 3 | Verified | Browser requests act with the user's own current role. Derivation jobs (text extraction, search rebuild and repair, page-label materialization, object cleanup and sweep) only finish state that a user's command already committed (`authorization._worker_capabilities`); their results are read through the reader's own authorization. The one delegated job that reads the Library with more authority than a job has, `backup.create`, acts for `created_by`: `backup.write_backup` checks at the start of the run and in the transaction that publishes it that this account is still an enabled owner (`authorization.ORIGINATOR_ROLE_SQL`, shared row locks, so a demotion waits for the publish or refuses it), else the run fails with `originator_refused` and no archive; a job without an originator runs nothing. `tests/pg/test_backup_entry_points.py` (`test_an_originator_who_lost_ownership_before_the_claim_gets_no_archive`: demoted, disabled or removed while queued, owner of another Library; `test_an_originator_who_loses_ownership_during_the_backup_gets_no_archive`: demoted, disabled or removed between the start check and publication, through the job runner: failed job, no published result; `test_a_backup_job_without_an_originator_runs_nothing`) | A new job that reads or exports Library state with more authority, or applies a new user intent (#62), MUST check its originator the same way | |
| 8.4.1 | 2 | Verified | Library = tenant: forced RLS, `refuse_privileged_role`, one served Library per process. The runtime role owns nothing and cannot alter RLS or policies; the start check refuses an owner (`refuse_schema_owner`). `tests/pg/test_library_isolation.py`, `tests/pg/test_runtime_privileges.py`, `tests/pg/test_migrate.py` | | |
| 8.4.2 | 3 | Partial | Two layers: the host CLI needs a host account and the database credential; owner-only routes need a live session, and password and session changes need the current password. No device posture or contextual risk analysis | **Deferred:** device posture and contextual risk (§5.4) |  |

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

All rows are N/A until MCP (#47, after 1.0) or an identity provider is
added; reassess them then.

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 10.1.1 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.1.2 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.2.1 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.2.2 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.2.3 | 3 | N/A | No OAuth | Reassess with #47 (MCP may use OAuth 2.1) |  |
| 10.3.1 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.3.2 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.3.3 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.3.4 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.3.5 | 3 | N/A | No OAuth | Same |  |
| 10.4.1 | 1 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.2 | 1 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.3 | 1 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider | L3 condition (1-minute code): N/A | |
| 10.4.4 | 1 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.5 | 1 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.6 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.7 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.8 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.9 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.10 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.11 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.4.12 | 3 | N/A | No authorization server | Same |  |
| 10.4.13 | 3 | N/A | No authorization server | Same |  |
| 10.4.14 | 3 | N/A | No authorization server | Same |  |
| 10.4.15 | 3 | N/A | No authorization server | Same |  |
| 10.4.16 | 3 | N/A | No authorization server | Same |  |
| 10.5.1 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.5.2 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.5.3 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.5.4 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.5.5 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.6.1 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.6.2 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.7.1 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.7.2 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |
| 10.7.3 | 2 | N/A | PRKS is not an OAuth client, resource server, authorization server or OpenID provider |  | |

### V11 Cryptography

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 11.1.1 | 2 | Verified | Key handling in TM §5.3: PRKS generates no long-term key. Lifecycle of each operator secret (generation, per-service distribution, rotation schedule, deletion of the old value) in `docs/wiki/Configuration-and-Operations.md` "Rotating secrets"; Compose gives each secret only to the services that use it (13.3.2); the runtime password rotation runs in `scripts/ci/test_postgres_compose.sh` | | |
| 11.1.2 | 2 | Verified | Inventory in TM §5.3 | | |
| 11.1.3 | 3 | Partial | Inventory by review (TM §5.3); CodeQL flags weak hashing and TLS settings | **Adopt:** a guard test that fails on a cryptographic import or call outside the inventoried modules | #1780 |
| 11.1.4 | 3 | Partial | TM §5.3 inventory by purpose (secrecy and authentication, signing, integrity, identifiers) with migration paths, post-quantum included | **Adopt:** the inventory is kept by review. The 11.1.3 discovery guard (#1780) must fail on a cryptographic call outside it before this row is Verified | #1780 |
| 11.2.1 | 2 | Verified | `argon2-cffi`, `hashlib`, `secrets`, `hmac`, OpenSSL through `ssl` | | |
| 11.2.2 | 2 | Partial | Argon2id parameters in each hash; rehash on login. A parameter change needs the timing review in `docs/login-security.md` "Before changing the Argon2id parameters" | Token digests (SHA-256) carry no algorithm tag, so changing the digest needs a migration | #1780 |
| 11.2.3 | 2 | Verified | 256-bit tokens, SHA-256. D5: TLS 1.2 limited to ECDHE AEAD suites, and a server certificate key below 128 bits (such as RSA 2048) refuses to start (§2.2 TLS pin, `tests/test_web_asgi.py`). D4: Caddy serves an ECDSA P-256 key (its default `key_type` for every issuer) and only ECDHE AEAD suites in TLS 1.2 (`scripts/ci/test_proxy_compose.sh` (deployment validation) runs the `docs/https.md` Compose override and Caddyfile with the PRKS image; only the issuer is Caddy's local CA) | | #1786 |
| 11.2.4 | 3 | Verified (review) | Token checks compare SHA-256 digests (`hmac.compare_digest` in `secret_tokens.py`, `bootstrap_tokens.py`; database lookups by digest, which reveals nothing of the token); Argon2id verification is constant-time in libargon2 |  |  |
| 11.2.5 | 3 | Verified (review) | A malformed token parses to `None`; an Argon2 error is a failed sign-in; TLS errors refuse the connection. No application encryption, so no padding oracle (11.3.x) |  |  |
| 11.3.1 | 1 | N/A | No application-level encryption; TLS is OpenSSL's | | |
| 11.3.2 | 1 | N/A | Same | | |
| 11.3.3 | 2 | N/A | Same | | |
| 11.3.4 | 3 | N/A | No application-level encryption (11.3.1) |  |  |
| 11.3.5 | 3 | N/A | Same |  |  |
| 11.4.1 | 1 | Verified | SHA-256 for tokens and integrity. One SQL `md5()` is an index key, not cryptographic (`wiki_links.py`) | | |
| 11.4.2 | 2 | Verified | Argon2id, 64 MiB, t=3, p=4 (above the OWASP minimum). `tests/pg/test_identity_passwords.py` | | |
| 11.4.3 | 2 | Verified | SHA-256 for backup manifests and object hashes | | |
| 11.4.4 | 2 | N/A | No key derived from a password | | |
| 11.5.1 | 2 | Verified | Secrets from `secrets` with 256 bits. UUIDs are identifiers, not secrets | | |
| 11.5.2 | 3 | Verified (review) | `secrets` reads the kernel CSPRNG (`getrandom`), which does not block or degrade under load once seeded |  |  |
| 11.6.1 | 2 | N/A | PRKS generates no key pairs and signs nothing; TLS keys come from the operator | | |
| 11.6.2 | 3 | Partial | D5: TLS 1.2 key exchange pinned to ECDHE; TLS 1.3 uses OpenSSL's default groups (§2.2 TLS pin, `tests/test_web_asgi.py`). D4: TLS 1.2 RSA and finite-field DHE key exchange refused (`scripts/ci/proxy_check.py`) | **Adopt:** check the TLS 1.3 groups Caddy accepts on the D4 chain | #1786 |
| 11.7.1 | 3 | Missing | PRKS does not require memory encryption. Parser children run isolated (TB10), but the web and worker processes hold Library data in plain memory | **Deferred:** confidential-computing hardware (§5.4) |  |
| 11.7.2 | 3 | Partial | Each parser child gets only its inputs and returns only its result (TB10); logs carry metadata only (16.2.5) | **Deferred:** encryption at rest is E5. Reassess with E5 | #1784 |

### V12 Secure Communication

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 12.1.1 | 1 | Verified | D5: minimum TLS 1.2 pinned in `settings.server_tls_context`; a client that offers TLS 1.3 gets it (§2.2 TLS pin, `tests/test_web_asgi.py`). D4: Caddy refuses TLS 1.0 and 1.1 with a protocol alert and accepts TLS 1.2 and 1.3 (`scripts/ci/test_proxy_compose.sh` (deployment validation) runs the `docs/https.md` Compose override and Caddyfile with the PRKS image; only the issuer is Caddy's local CA) | | #1786 |
| 12.1.2 | 2 | Verified | D5: TLS 1.2 suites pinned to ECDHE with AES-GCM or ChaCha20-Poly1305, server order; CBC suites refused; with an RSA-3072 certificate, static RSA key exchange refused and ECDHE-RSA served (§2.2 TLS pin, `tests/test_web_asgi.py` `TlsTransportTests`). D4: TLS 1.2 negotiates an ECDHE AEAD suite; ECDHE CBC, static RSA, finite-field DHE, NULL and anonymous suites refused (the client cannot offer 3DES or RC4, so they are not probed) (`scripts/ci/test_proxy_compose.sh` (deployment validation) runs the `docs/https.md` Compose override and Caddyfile with the PRKS image; only the issuer is Caddy's local CA) | L3 condition (forward secrecy only): holds: D5 and D4 accept only ECDHE in TLS 1.2, and TLS 1.3 key exchange is always ephemeral | #1786 |
| 12.1.3 | 2 | N/A | No mTLS | | |
| 12.1.4 | 3 | Missing | PRKS's own TLS (D5) has no OCSP stapling: Uvicorn offers none. In D4 revocation is the proxy's. Let's Encrypt ended OCSP in 2025 and relies on short-lived certificates and CRLs | **Optional:** `docs/https.md` MAY describe stapling at the D4 proxy for a CA that offers OCSP | #1786 |
| 12.1.5 | 3 | Missing | PRKS's own TLS (D5) has no ECH: Uvicorn offers none. In D4 ECH is a proxy setting (Caddy supports it) | **Optional:** document ECH for Internet-facing D4 | #1786 |
| 12.2.1 | 1 | Partial | Password sign-in starts only over HTTPS (PRKS's own TLS, or an https public origin with a trusted proxy), or over plain HTTP on a loopback bind with no proxy; each request is checked again, and forwarded headers only refuse (`web_start._check_transport`, `session.transport_allowed`). `tests/pg/test_web_start.py`, `tests/pg/test_http_admission.py`, `scripts/ci/test_postgres_compose.sh` | Loopback plain HTTP: E1, accepted 2026-12-10 (§4.1). Plain HTTP from the proxy to PRKS: proposed E11 | #1786 |
| 12.2.2 | 1 | Verified (review) | Operator supplies the certificate. `docs/https.md`: an Internet-facing instance MUST use a publicly trusted CA; a private network or VPN MAY use an internal CA. The D4 Caddyfile names no issuer, so Caddy obtains its certificate from its default public ACME issuers (Let's Encrypt, then ZeroSSL); the D4 check runs the same file with only `local_certs` added. D5 takes any PEM of at least 128-bit strength | | #1786 |
| 12.3.1 | 2 | Partial | Outbound HTTPS only: lookups and oEmbed (`outbound.fetch`), user image URLs (`http` never fetched, maintainer 2026-12-21; E12 withdrawn; a copy saved from `http` before is still served), clamd over `tls://` beyond loopback. Database: every role refuses a host other than `db`, loopback or a Unix socket without `sslmode=verify-full` (`backend/db/config.py`, `tests/pg/test_db_config.py`); the plain connection to those hosts is E6, accepted 2026-12-14 (§4.1) | One plain connection without an accepted exception: the D4 proxy-to-PRKS hop (E11) | #1786 |
| 12.3.2 | 2 | Partial (accepted exception) | HTTP clients: `ssl.create_default_context()` and urllib defaults verify certificates and host names. `tests/test_person_image_fetch.py`. Database: `backend/db/config.py` refuses, before it connects, a URL whose host is not `db`, loopback or a Unix socket unless `sslmode=verify-full`; it reads libpq's `PG*` defaults too, refuses a connection service, and sets `gssencmode=disable` for such a host so GSSAPI encryption cannot replace the verified TLS (`gssencmode=require` is refused). `tests/pg/test_db_config.py`. `scripts/ci/test_postgres_compose.sh` connects with `verify-full` on a disposable TLS PostgreSQL: TLS with the right CA, refused with a wrong CA or a wrong host name | `db`, loopback and Unix sockets may connect without certificate verification: E6, accepted 2026-12-14 (§4.1) | |
| 12.3.3 | 2 | N/A | No internal HTTP services (GROBID #1705 would add one) | | |
| 12.3.4 | 2 | N/A | Same | | |
| 12.3.5 | 3 | Partial | Database: password (SCRAM) over a Compose network or a socket; clamd: socket, loopback TCP or TLS with server verification | **Optional:** document certificate client authentication (`sslcert`, `sslmode=verify-full`) for a remote database | #1789 |

### V13 Configuration

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 13.1.1 | 2 | Verified | TM §5.2 | | |
| 13.1.2 | 3 | Verified | One table for every service: PostgreSQL pool limits, wait and 503 (`docs/postgresql-architecture.md` §4.3); HTTP threads and wait queue (`docs/http-server.md`); restricted-child slots and memory budget (TM TB10); outbound lookups, oEmbed, images and clamd: slots per process, behavior at the limit (TM §5.2 "Limits of each outbound service") | | |
| 13.1.3 | 3 | Verified | Same documents: release, timeouts, failure handling, bounded retries for SERIALIZABLE and jobs (exponential backoff). Outbound HTTP: a total deadline per request, the connection closed after each answer, the slot given back on failure, no retry (TM §5.2) | | |
| 13.1.4 | 3 | Verified | Schedule and procedure per secret (database passwords, TLS key, clamd CA, tokens, sessions) in `docs/wiki/Configuration-and-Operations.md` "Rotating secrets". Database passwords rotate with `scripts/rotate-db-password` (staged files, the effective Compose secret paths, the password only on standard input and as a SCRAM verifier, URL parameters kept, the Compose `db` service only, each URL checked in the service that uses it, `--valid-until` renewed in the password's transaction, or by `--finish --valid-until` when the date passed after the change). `scripts/ci/test_postgres_compose.sh` rotates the runtime role over a `verify-full` URL, an expired runtime role, and the schema owner over a URL whose CA only `migrate` mounts: web, worker and migrate start with the new passwords, the URLs keep their TLS settings, and the old password is refused with "password authentication failed" | | |
| 13.2.1 | 2 | Partial (accepted exception) | Database password roles (SCRAM-SHA-256 verifiers, network logins asked for SCRAM) from secrets files; separate owner and runtime roles; the Compose role passwords expire after 365 days by default (13.3.4); rotation procedure in `docs/wiki/Configuration-and-Operations.md` ("Rotating secrets"). `scripts/ci/test_postgres_compose.sh` | E16 (accepted 2026-12-16) covers the long-lived password in its scope (§4.1). Client certificate authentication stays a future option, never mandatory for self-hosting | #1789 |
| 13.2.2 | 2 | Verified | Database: `migrate` connects as the schema owner; `serve`, `worker` and the admin commands as a `prks_runtime` member with DML only, no DDL, no RLS change, read-only migration ledger; restore staging through two owner `SECURITY DEFINER` functions; each start check refuses the wrong role, including effective grants beyond DML from any source (§2.3). `tests/pg/test_runtime_privileges.py`, `tests/pg/test_migrate.py`, `scripts/ci/test_postgres_compose.sh`. Parser children run with no credential (`tests/test_restricted_process.py`) | | |
| 13.2.3 | 2 | Verified (review) | Compose needs operator-made secrets; no default password | | |
| 13.2.4 | 2 | Partial (accepted exception) | Fixed provider hosts per service (`outbound.Service.hosts`); user image URLs restricted to public unicast HTTPS; only two modules import an HTTP client (`tests/test_outbound.py` `OutboundOwnerTests`) | E8 (any public host for user-named image URLs), accepted 2026-12-21 (§4.1); E21 (any public host for a library with IIIF), accepted 2027-01-01 (§4.1) | |
| 13.2.5 | 2 | Partial (accepted exception) | Same | Same | |
| 13.2.6 | 3 | Verified | PostgreSQL and HTTP follow the documented configuration (tests pin pool exhaustion as 503). Outbound services follow TM §5.2: slots, a bounded slot wait and a deadline that starts once the slot is held (`test_the_deadline_starts_when_the_slot_is_held`, `tests/pg/test_server_api_remote_images.py` dead-hosts test), a share of at most three in four HTTP threads, `Busy` sends nothing, no retry (`tests/test_outbound.py` `SlotTests`), a fetching route's request waits for its share place before it takes a thread (`ShareTests`, `tests/test_web_asgi.py`, `tests/pg/test_server_api_remote_images.py` burst test), deadline over name lookup and every connection attempt (`DeadlineTests`), content type, deadline and body bound (`FetchTests`, `tests/test_person_image_fetch.py`), clamd timeout (`tests/test_malware_scan.py`) | | |
| 13.3.1 | 2 | Partial (accepted exception) | Secrets by `*_FILE` and Compose secrets; secret scanning and push protection on the repository. Each Compose secret only in the services that use it (13.3.2). systemd credentials, plain and encrypted, through `PRKS_DATABASE_URL_FILE` (`tests/pg/test_systemd_credentials.py`, required in CI). No secret in start errors, the Settings deployment view, Git or the build context (`tests/test_secret_exposure.py`). Creation, storage, distribution, rotation, revocation and destruction per secret in `docs/wiki/Configuration-and-Operations.md` "Secrets". Parser children get a minimal environment with no PRKS setting and cannot read `/proc` or files outside their inputs and the read-only Python code directories (`restricted_process.child_environment`, `tests/test_restricted_process.py`) | Secret files, not a secrets manager: E17 (§4.1). An external manager is optional and works through the same files. L3 condition (HSM-backed secrets; owner none): **Deferred:** reassess with 13.3.3 | #1789 |
| 13.3.2 | 2 | Verified | Compose gives the superuser and role passwords only to `db`, the schema owner's URL only to `migrate`, the runtime URL only to `web` and `worker` (`tests/test_postgres_compose_file.py`, `scripts/ci/test_postgres_compose.sh`); parser children hold no credential (`tests/test_restricted_process.py`) | | |
| 13.3.3 | 3 | Missing | No security module. PRKS's own TLS (D5) loads the key into the process; password and token hashing run in the process | **Optional:** a D4 proxy MAY keep its TLS key in an HSM or KMS. Reassess if PRKS signs or encrypts with long-term keys |  |
| 13.3.4 | 3 | Verified | The schedule per secret is in `docs/wiki/Configuration-and-Operations.md` "Rotating secrets" (13.1.4). Compose gives `prks` and `prks_owner` a `VALID UNTIL` time `PRKS_DB_ROLE_VALID_DAYS` days ahead (default 365, checked before `initdb` by `docker/postgres/entrypoint.sh`, set by `docker/postgres/initdb/10-prks-role.sh`); the role split of a pre-split volume (README) sets both, rehearsed by `scripts/release/upgrade_check.sh`; each rotation sets a new one in the password's transaction (`scripts/rotate-db-password`). `postgres` is the recovery role: it never expires and rotates on the documented schedule. `serve`, `worker` and `migrate` report the expiry of their role at start, warn within 30 days and check once a day while they run; `serve` and `worker` also report the login role that owns the database (the migration role between deployments); a role without expiry on an operator-managed database is reported, never changed; the TLS certificate and every certificate the TLS loader takes from the clamd CA file warn within 30 days of `notAfter` (`backend/runtime/credential_expiry.py`). A login that PostgreSQL ends after the password, or a failure on every address of a multi-address connection string, names expiry as one possible cause. `scripts/rotate-db-password` accepts the same lifetime format as the entrypoint. Setup, bootstrap and reset codes and sessions expire by themselves. `scripts/ci/test_postgres_compose.sh` (expiry on a new volume, start report, refused expired role, renewal by rotation, 10-day warning), `tests/test_credential_expiry.py`, `tests/pg/test_role_expiry.py`, `tests/test_rotate_db_password.py` | | |
| 13.4.1 | 1 | Verified | Image: `.dockerignore` excludes `.git`. Release archive: built by `git archive` (`.github/workflows/image.yml`), so no `.git`. HTTP: static root is `frontend/`. `serve`, `worker` and `migrate` refuse to start without `--testing` when `.git` sits beside `prks_app.py` (`refuse_source_checkout`, maintainer decision 2026-12-14). `prks_app.py` is their only start: `backend.jobs.worker` and `backend.db.migrate` have no module entry point. `admin` is an operator command outside that decision. `tests/test_prks_app_roles.py` (`SourceCheckoutTests`, including the entry-point allowlist) | | |
| 13.4.2 | 2 | Verified | No debug mode; testing paths need `--testing` and a testing database (`web_start.py`, `testing_guard.py`) | | |
| 13.4.3 | 2 | Verified (review) | `static.serve_frontend` serves a file or the shell, never a listing | | |
| 13.4.4 | 2 | Verified | `TRACE` is not in `dispatch.METHODS`: 501 | | |
| 13.4.5 | 2 | Verified | `/api/docs`, `/api/diagnostics/jobs` and `/api/diagnostics/performance` owner-only (`tests/pg/test_http_authorization_matrix.py`); probes answer a status only. `/api/openapi.json` stays readable by members: it is the public `docs/api/openapi.json`. Settings > Diagnostics tells another member that the server measurements are the owner's (`PerformanceDiagnostics.test.ts`) | | |
| 13.4.6 | 3 | Verified | No `Server` header (`server_header=False`); probes answer a status only; error bodies are fixed text. `tests/test_web_asgi.py` |  |  |
| 13.4.7 | 3 | Verified | Static root is the built `frontend/`; the image keeps only its build output (`.dockerignore`). Only the file types in `static.STATIC_CONTENT_TYPES` are served; any other file (`.md`, licence files, `.py`, archives) is 404 (`tests/test_web_asgi.py` `test_only_the_file_types_the_frontend_ships_are_served`) | | #1786 |

### V14 Data Protection

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 14.1.1 | 2 | Verified | Classification in TM §4 | | |
| 14.1.2 | 2 | Partial | Requirements per class in TM §4; server retention per data class in TM §4.1 (security log, error log, sessions, codes, jobs, staged uploads, backup archives 24 h: `tests/pg/test_backup_entry_points.py`) | Browser retention (#1784) | #1784 |
| 14.2.1 | 1 | Partial (accepted exception) | PRKS sessions, tokens and credentials never travel in URLs. The backup download names its run by id (`GET /api/backups/download?token=<run id>`): the id grants nothing without a signed-in administrator of that Library with a recent step-up (`archive_for_download`), so it is not a credential. Search terms and remote image URLs travel in query strings; `no-referrer`, `safe_route` logging and `no-store` contain them, and `docs/https.md` ("Access logs") requires a proxy access log without the query string or raw path | Accepted exception E9 (§4.1) | #1786 |
| 14.2.2 | 2 | Verified | Every answer except a frontend file is sent `Cache-Control: no-store`; `dispatch.finalize` replaces any value a handler set, so no shared cache stores private Library content. Frontend files hold no Library data (T-WEB-3). `tests/test_web_routing.py` (`test_every_private_answer_is_sent_no_store_whatever_its_handler_set`, `test_a_frontend_file_keeps_its_own_cache_policy_and_page_policy`), the live contract check on every answer seen through the PostgreSQL HTTP test clients (`check_private_sent`) | | #1786 |
| 14.2.3 | 2 | Verified | No trackers; CSP `connect-src 'self'` only; a video site is asked for nothing in the browser before Play | | |
| 14.2.4 | 2 | Partial | Log privacy enforced (`log_safety.py`) | Depends on 14.1.2 | #1784 |
| 14.2.5 | 3 | Verified | Private answers are `no-store` (14.2.2). A static file is served only with the type of its extension (13.4.7). An unknown path whose last segment has any extension (`/x.css`, `/vendor/missing.pdf`) is 404 `no-store`, never the application shell, so the service worker never caches the shell under a file's name; an unknown path without an extension is an application route and answers the shell `no-store` (`tests/test_web_asgi.py` `test_an_unknown_path_named_like_a_file_is_404_not_the_shell`, `test_the_service_worker_never_caches_the_shell_under_a_missing_file_name`) | | #1786 |
| 14.2.6 | 3 | Partial | No response carries a secret or hash (8.2.3); diagnostics are owner-only (13.4.5) | **Adopt:** a DTO review for account and member data (who sees login names, session addresses) | #1780 |
| 14.2.7 | 3 | Partial | One server retention table per data class (TM §4.1): error log 7 rotated copies, security log 90 daily copies by default; staged uploads 1 hour after verification and Settings archives 24 hours after the backup finished, removed by the worker; ended sessions, waiting sign-ins, login devices and limiter windows deleted by the hourly `sessions.prune` job (`tests/pg/test_sessions.py`, `tests/pg/test_jobs_worker.py`); research never pruned; a saved remote image that no content names is dropped by the weekly `remote_images.prune` (not within 1 day of its save) and its bytes by object cleanup, so a backup taken before that still holds it | **Adopt:** browser stores (#1784), and the sync ledger (#66; request outcomes, which can hold research text, are kept while the Library exists) | #1784 |
| 14.2.8 | 3 | Partial (accepted exception) | Remote fetch and uploaded portraits: images are re-encoded without metadata, and the file sent is not kept (`tests/pg/test_server_api_people.py` `test_an_uploaded_picture_is_kept_as_a_small_copy_without_metadata`). Pictures as sources: the original keeps its metadata; when it holds or can hold the place where it was taken, members can download a copy of its first picture that is written again without metadata (`picture_tiles.py`, `tests/pg/test_pictures.py` `test_a_photo_that_holds_its_place_has_a_copy_without_it`). Not covered: a picture too long for that copy, and the original, which every member can download; restore accepts portrait and remote-image objects byte for byte, checked by namespace, name, size, SHA-256 and file signature (5.2.2), not for metadata, so their metadata is kept unchecked. PDFs are kept byte for byte, metadata included, as immutable originals | **Adopt** (#1801 Level 3 scope): identify sensitive embedded metadata; for image objects that restore accepts, remove or validate their metadata, or record a justified retention policy, with a synthetic restore regression that covers metadata (beside the pixel-limit regression of 5.2.6, #1780); an explicit retention policy and uploader consent for preservation originals; a safe metadata-removal choice for derived, shared and exported copies that never changes the original, its provenance, annotations or page labels; regression tests for each and for image re-encoding. E15 covers only that the original bytes keep their metadata (§4.1) | #1801 |
| 14.3.1 | 1 | Partial (accepted exception) | Each account that signs in is a shared device unless the person ticks **Trusted device** at sign-in (loopback-owner mode, which has no sign-in, is trusted). On a shared device, sign-out removes every store of the account after it shows the unsent work (`prksRemoveScopeStores`); a start that finds nobody signed in removes the caches and autosaved layout of every shared account and keeps its unsent work and saved workspaces, which the server has no copy of; the sign-out question names both; an offline start opens no account (`browser-scope.js` "Device trust"; browser scope selftest, `SettingsRemoveBrowserData.test.ts`, `SettingsAccountSessions.test.ts`, E2E `test_browser_scope.py`). A removal counts up the account's removal generation first, so a recovery writer of a tab of the ended session stores nothing after it, also after the account signed in again (`editor-recovery/retire.test.ts`, `editor-recovery-entry.test.ts`). Settings > Account **Sign out and remove this account's data** also removes it on a trusted device | E3 (a trusted device keeps the data after sign-out), accepted 2026-12-24 (§4.1). On a shared device, a session that ends without a sign-out leaves the data until the next start of PRKS in that browser, and the unsent work and the saved workspaces (their names and layouts) of that account until it signs in again | #1784 |
| 14.3.2 | 2 | Verified | `no-store` on every answer except a frontend file (14.2.2), so the browser HTTP cache keeps no JSON, PDF, thumbnail, portrait or saved image (maintainer decision 2026-12-18). The service worker's account-scoped offline copies are 14.3.1 and 14.3.3 (#1784) | | #1786 |
| 14.3.3 | 2 | Partial (accepted exception) | IndexedDB holds Library content by design (offline-first). Every browser store that holds Library content or layouts is named per account (instance, Library, user), workspace layouts included, so another account on the same browser never reads it (T-OFF-3). On a shared device the account's stores go at sign-out and its caches when its session ended, and nothing opens without the server (14.3.1). Display preferences and per-Work view marks hold ids or settings only and stay unscoped. Route states are not scoped: `prks.routeStates.v1` holds route addresses, which can carry a search, and Back labels, which can carry a title. It is in `sessionStorage` under a fixed name and lasts for the browser tab. A removal clears it in its tab, so every sign-out on a shared device and a start without a session on a shared device do; a sign-out on a trusted device leaves it for the next account in the same tab (remaining work, 5.1 rank 9) | As 14.3.1: E3, accepted 2026-12-24 (§4.1) | #1784 |

### V15 Secure Coding and Architecture

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 15.1.1 | 1 | Partial | `SECURITY.md` "Vulnerability Triage": decisions, 90-day exemptions, report response times | No fix time frames by severity for vulnerable components or for routine updates | #861 |
| 15.1.2 | 2 | Partial | Hashed lockfiles, `dependency-inventory.json`, SPDX SBOM per release; coverage table in `SECURITY.md` | npm code not in the image SBOM | #77 |
| 15.1.3 | 2 | Verified | TM §5.4 | | |
| 15.1.4 | 3 | Verified (review) | TM §5.5 names the risky components and why |  |  |
| 15.1.5 | 3 | Verified (review) | TM §5.5 names the dangerous functionality and its owners |  |  |
| 15.2.1 | 1 | Not verified | Depends on 15.1.1 time frames | | #861 |
| 15.2.2 | 2 | Verified | Wait queue, body limits, job queue; every document parse in a bounded restricted child, at most one per CPU per process (`tests/test_restricted_process.py`). Costly routes (search, PDF reads in a restricted child, fetches) bounded per session before a thread (2.4.1); `tests/test_session_share.py` lists every call that can start a child and the routes that reach one; the labels of a stored object, or its failure to open, come from one child however large the file and however many requests ask at once (`materialize._read`; `tests/pg/test_server_api_page_labels.py` over HTTP); waiters for a busy read fail with it after one wait; a timeout or a busy host is asked again | Storage quotas are 5.2.4 (Level 3) | #1780 |
| 15.2.3 | 2 | Verified | Tests, `run_tests.py` and dev tools excluded from the image (`.dockerignore`); testing reset needs `--testing` | | |
| 15.2.4 | 3 | Verified | Python from PyPI only, `--require-hashes` (`Dockerfile`, enforced by `scripts/dependency_gate.py`); npm from `registry.npmjs.org` with lockfile integrity; Actions pinned by SHA (`tests/test_workflow_supply_chain.py`). PRKS publishes no package, so no internal name to confuse |  |  |
| 15.2.5 | 3 | Partial | Native parsers in restricted children (TB10); restore DDL only through two owner functions (#1789). Outbound: one client for fixed providers (lookup, oEmbed) and one for user image URLs, the only two modules that import an HTTP client (`tests/test_outbound.py`); both refuse redirects and bound body, time and slots; remote images use a pinned public-unicast address (T-OUT-3). Legacy `innerHTML` writers: every HTML sink listed by what it takes, and the escaped builders cannot grow (1.1.2) | **Adopt:** the escaping inside the 60 legacy builders is checked by review only; they go as the Vue migration replaces their pages | #1780 |
| 15.3.1 | 1 | Verified (review) | Typed response DTOs; secrets never serialized | | |
| 15.3.2 | 2 | Verified | No outbound client follows a redirect to a host that PRKS did not allow: lookups, oEmbed, Internet Archive, arXiv, Gallica and HathiTrust records and arXiv downloads follow none (`outbound.fetch`, `tests/test_outbound.py` `test_a_redirect_is_not_followed`), portraits and saved remote images (`tests/test_person_image_fetch.py` `test_redirect_not_followed`, `test_public_redirect_not_followed`); a download from the Internet Archive follows at most two, over HTTPS to a host of `archive.org` (`outbound.download`, `test_a_download_follows_only_the_redirects_of_its_service`); a player site that the Owner named follows at most three, each to a checked address (`outbound.visit`, `VisitTests`), and so does the server of a library (`backend/domain/works/iiif_images.py`) | | |
| 15.3.3 | 2 | Verified (review) | Request DTOs and `*_rules.py` name the fields each action may set; 239 contract schemas set `additionalProperties: false` | | |
| 15.3.4 | 2 | Verified | Client address from `X-Forwarded-For` only through trusted proxies, walked from the right. `tests/pg/test_http_trust.py` | | |
| 15.3.5 | 2 | Verified (review) | Strict equality in both JavaScript trees: ESLint `eqeqeq` (only `== null` kept, which matches `null` and `undefined` and nothing else) in `eslint.config.mjs` and `frontend-app/eslint.config.js`, a CI step; TypeScript `strict`; server rules refuse a boolean where a number is expected (`metadata_rules.py`, `processing/commands.py`, `projects/rules.py`); Pyright typed slice | | |
| 15.3.6 | 2 | Verified (review) | Review of `frontend/js` and `frontend-app/src` (not vendor code, built bundles or tests): every `x[k] = …` write into a plain object (175), the computed keys in object literals, and `Object.assign` of outside data. Most keys are code constants, server ids or header names. No deep merge, and no nested write with a data key. Member text that names a key is kept off the prototype: Work titles for `[[…]]` links (null-prototype map, own-key read), concept names and aliases and argument ids (`Map`), PDF annotation tombstone ids (null-prototype object wherever the tombstone map is built: the ACK in `reconcile.ts` `tombstones()` and the merge of two passes), and annotation geometry keys (`__proto__` skipped). `tests/test_frontend_object_keys.py`, `tests/browser/run_pdf_annotation_reconcile_selftest.js` `aReplacedProjectionKeepsADeletionSeedNamedLikeAPrototypeKey`, `reconcile.annotations.test.ts` (deletion ACK of id `__proto__`). ESLint `no-proto`, `no-extend-native`, `no-prototype-builtins` in both trees (secure-coding §4.3) | | |
| 15.3.7 | 2 | Verified | One source per parameter: JSON body, path params or query, never merged; duplicate security headers refused (`Host`, `Origin`, `Cookie`, epoch) | | |
| 15.4.1 | 3 | Verified (review) | Process caches read by request threads have a lock each (`_DUMMY_LOCK`, `_SEMANTICS_GUARD`, `_READS_LOCK`, the child memory budget); registries are filled at import; shared state lives in PostgreSQL (PG13) |  |  |
| 15.4.2 | 3 | Verified | Authorization runs in the transaction that acts, under row locks (`authorize`, `FOR SHARE`); files are published with `O_NOFOLLOW` and `fstat`. `tests/pg/test_authorization.py` `test_a_demotion_waits_for_an_authorized_write_in_flight`, `tests/pg/test_http_concurrency.py` |  |  |
| 15.4.3 | 3 | Verified | `lock_timeout` 5 s on every pooled connection; documented lock orders (sessions before the user row, id order); bounded retries (`docs/postgresql-architecture.md` §4.3, §7). `tests/pg/test_http_concurrency.py`, `tests/pg/test_account_sessions.py` |  |  |
| 15.4.4 | 3 | Partial | Bounded thread pool and wait queue (`PRKS_HTTP_THREADS`); one child slot per CPU. Job claims take the highest priority, then the oldest (`jobs/queue.py` `_CLAIM_SQL`) with no aging, so steady priority-0 work can hold back the priority -10 prune job without bound | **Adopt:** a bounded wait for lower-priority jobs and a test that fails on starvation | #1780 |

### V16 Security Logging and Error Handling

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 16.1.1 | 2 | Verified | `docs/security-events.md`: every log store (security events, error log, process log, diagnostics), its content, place, access and retention, and the event inventory. `tests/test_security_events.py` checks that every event and outcome is documented | | |
| 16.2.1 | 2 | Verified | Security events: UTC time, event, outcome, process, actor, target, Library, request id (`backend/runtime/security_events.py`). `tests/test_security_events.py`, `tests/pg/test_security_event_wiring.py`. Operational lines (`log_config.OperationalFormatter`): UTC time, level, logger, process, request id, and the account and Library of the request (once authorized) or of the running job, then a fixed message name with the metadata its call supplies (route, method, status and error type for a request failure). `tests/test_log_config.py`, `tests/pg/test_http_route_failures.py` (`test_a_logged_500_names_the_request_account_and_library`), `tests/pg/test_jobs_worker.py` (`test_a_job_run_names_its_account_and_library_on_every_operational_line`, `test_a_worker_names_the_job_account_and_library_when_it_cannot_record_or_releases_it`), `tests/test_web_asgi.py` (`test_a_failed_stream_is_logged_with_its_request_account_and_the_next_request_starts_clean`) | | |
| 16.2.2 | 2 | Verified | Error, process and security logs write UTC with `Z` (`log_config.py`, `security_events.py`). `tests/test_log_config.py` (`test_times_are_utc_with_a_zone`), `tests/test_security_events.py` | | |
| 16.2.3 | 2 | Verified | The stores are listed in `docs/security-events.md`; PRKS writes nowhere else (stderr, `PRKS_LOG_FILE`, `<data root>/prks-security.log`, memory-only diagnostics) | | |
| 16.2.4 | 2 | Verified | Every PRKS log line is one JSON object, also the stderr notice of a failed error log write (`docs/security-events.md`, "Event format" and "Operational line format"): security events and operational lines share `time`, `process`, `request_id`, `actor` and `library`, so one processor joins them; a line break in a message or traceback stays escaped inside the line. A security event write or rollover first cuts a line left incomplete, only after a complete read; a rollover is one rename, so a retry never repeats a line. `tests/test_security_events.py` (`TornWriteTests`, rollover tests), `tests/test_log_config.py` | | |
| 16.2.5 | 2 | Verified | Tokens, passwords and content never logged (`log_safety.py`). `tests/test_logging_privacy.py` | | |
| 16.3.1 | 2 | Verified | `auth.sign_in` for every sign-in outcome (success, failure, throttled), `auth.password_change`, `account.setup_code` (the host operator's code has reason `operator`; an owner's code has reason `reset` for an account with a password and no reason for a first password; `auth.password_setup` records the spend), `auth.sessions_end`, `auth.login_unlock`, `auth.sign_out`, `auth.password_setup`, the account and membership changes (`account.*`, `member.*`: success, refusal including invalid input, and `failure`/`unavailable`, with only the ids the command found; `tests/pg/test_members.py` `AuditTests`), setup token refusals (malformed ones too, in the browser and in `admin bootstrap`, a malformed or foreign default token file in headless `issue-token`, and `already_ready`), and operator commands and setup steps whose database call failed (`failure`/`unavailable`). `tests/pg/test_security_event_wiring.py`, `tests/pg/test_web_setup.py`, `tests/pg/test_bootstrap_tokens.py` (`SetupOutcomeTests`), `tests/pg/test_admin_*.py` (`test_cli_credential_refusals_are_recorded_once`, `test_headless_token_file_refusals_are_recorded_once`), `tests/pg/test_admin_members.py` | | |
| 16.3.2 | 2 | Verified | `access.refused` with actor and Library for every `forbidden` or `not_authenticated` admission refusal of a signed-in request (`backend/api/session.py`), for a refusal inside a route after admission (`session.route_failure`, a concurrent membership change) and for a refused item of a batch import (`processing/commands.py`) and for a reader's image cache fill, served uncached (`api/remote_images.py`, `api/persons.py`); `step_up_required` too. `access.granted` for every admitted request, every identity route that authorizes a session, every image cache fill (`edit_library`) and every Library job attempt (`backend/jobs/runner.py`, once per attempt), every backup job before it reads the Library (`admin_library`, `backend/domain/maintenance/backup.py`), with its capability, actor and Library: about 15 to 80 µs per request, and the file collapses repeats (`tests/pg/test_security_event_wiring.py` `test_every_admitted_request_is_one_grant_with_its_capability`, `test_an_image_cache_fill_records_its_own_edit_decision_once`, `tests/pg/test_http_account_factors.py`, `tests/pg/test_jobs_runner.py` `GrantEventTests`, `tests/pg/test_http_search.py` `test_a_rebuild_queued_by_a_signed_in_request_runs_for_that_account`, `tests/pg/test_restore_jobs.py` `RestoreActorTests`, `tests/pg/test_backup_entry_points.py` originator tests) | L3 condition (log every authorization decision and sensitive access): holds | |
| 16.3.3 | 2 | Verified | Throttled sign-ins and re-authentications are `refused` events. `request.refused` for a request target with NUL, a bad or foreign `Host`, a refused `Origin` or `Sec-Fetch-Site`, plain HTTP where HTTPS is required, and a body no PRKS client sends (media type, length, size, JSON) (`dispatch.py`, `upload_body.body_refused`, `session.refused_request`). Every other `400` answer is `request.refused` with `invalid_input`, unless the request already recorded a refusal or failure other than `control.refused` (a refused CSP report body records nothing: the public endpoint only feeds `csp.violation`), with the actor an authorization of the request named (`dispatch.finalize`, `security_events.record_input_refusal`). Repeats collapse to one `repeated` line in the file (`docs/security-events.md`). `tests/pg/test_security_event_wiring.py`, `tests/test_security_events.py` (`RepeatTests`, `InputRefusalTests`) | | |
| 16.3.4 | 2 | Verified | Unhandled errors logged by type and route. `control.refused` for a provider certificate that fails verification (`lookup_tls`, `oembed_tls`, `source_tls`, `image_tls`), a clamd address or TLS refusal (`clamd_address`, `clamd_tls`), a statement PostgreSQL refuses for privilege (`database_privilege`, SQLSTATE 42501) and a PostgreSQL connection that libpq refuses for TLS: the server refuses TLS, its certificate fails verification, revocation or the host name, or the TLS protocol negotiation fails, not a peer that hangs up (`database_tls`, once per start wait reason, listener outage or backup run). The pool, the session lock, the worker listener, migrate, root pairing, maintenance, backup, restore and the testing tools connect through `backend/db/tls_check.py`, which matches libpq's untranslated refusal reason for each address it tries (a refused address counts when a later one connects or when libpq retries it without TLS under `sslmode=prefer`; `sslcertmode=require` and ALPN refusals included; a server message, database name or file path never matches); only the login probe after a pool that did not open connects directly, after the pool's checked connections. Backup and restore events name the account and Library, once per backup run; a request-key lock connection names the request's account and Library; from web routes, the worker (every job handler and its heartbeat, in the job runner, and every worker step), the start check and `admin` commands. `tests/test_control_refusals.py`, `tests/test_database_tls_check.py` (refusals of the bundled libpq against fake servers), `tests/pg/test_security_event_wiring.py`, `tests/pg/test_admin_unlock_login.py`, `tests/pg/test_jobs_worker.py`, `tests/pg/test_jobs_runner.py` | | |
| 16.4.1 | 2 | Verified | Labels restricted to `[A-Za-z0-9_-]`. `tests/test_logging_privacy.py` | | |
| 16.4.2 | 2 | Partial (accepted exception) | Log file mode 0600 (`log_config.py`). The security log opens only as a regular file with one name that the PRKS user owns, owner-only before any write or rollover (no symlink, hard link, FIFO or other user's file), joins a root only after the start check paired it, and `PRKS_LOG_FILE` cannot name it. One retention and budget policy holds per root: the web service stores it, every writer applies it, and a writer with a conflicting explicit setting records to stderr only. A file kept from a process by a passing failure is tried again on later events, with a growing delay (`tests/test_security_events.py` `DestinationTests`, `PolicyTests`, `RetryTests`, `tests/pg/test_admin_bootstrap.py`, `tests/test_storage_root_binding.py`) | E18 (accepted 2026-12-16) covers the file in the data root, which the PRKS user can change (§4.1). A copy the PRKS user cannot change exists only when the operator forwards the events (16.4.3) | #1787 |
| 16.4.3 | 2 | Partial (accepted exception) | Security events go to stderr; the Compose block in `docs/security-events.md` ("Forwarding") sends `migrate`, `web` and `worker` output through Docker's syslog driver as RFC 5424 over TLS with a verified server certificate. `admin` commands run with `docker compose exec`, so their stderr goes to the operator's terminal: the `admin-events` service of the same block follows `prks-security.log` and forwards only its `"process":"admin"` lines and the `log.capacity` line of every process, never command results. It passes on a line only when the line is complete, reads under a shared lock on the writer's lock file, and follows a rotation (`tests/test_security_log_follow.py`). `scripts/ci/test_postgres_compose.sh` checks delivery of a `request.refused` event and of the `account.setup_code` event of an `admin reset-password` run with `docker compose exec` to a disposable TLS syslog server, that the command's one-time code does not reach it, and that an untrusted server, or a trusted one whose certificate names another host, gets no lines and fails the TLS handshake. The systemd path (journald plus the operator's collector) has no PRKS test | E19 (accepted 2026-12-17) covers a deployment without forwarding: it keeps events on the host only, and no separate system receives them (§4.1) | #1787 |
| 16.5.1 | 2 | Verified | Fixed error bodies with request id. `tests/pg/test_http_route_failures.py` | | |
| 16.5.2 | 2 | Verified | Provider and image fetch failures answer 404 or an empty lookup; the database being down answers 503 | | |
| 16.5.3 | 2 | Verified | Fail-closed admission (503 without identity), refusal on parse errors; keyed routes refuse an unclaimed success. A start refuses every invalid setting (`refuse_invalid_environment`, `tests/test_config_reference.py`); the restore upload limit raises on a value set later instead of using its default (`tests/test_backup_upload_stream.py`) | | |
| 16.5.4 | 3 | Verified | `dispatch` turns any exception into a logged 500 with a request id; the ASGI adapter keeps its threads alive; the embedded worker keeps the web process serving. `tests/pg/test_http_route_failures.py` `test_an_unmapped_database_error_stays_a_logged_500` |  |  |

### V17 WebRTC

| Id | L | Status | Evidence | Remaining | Owner |
| --- | --- | --- | --- | --- | --- |
| 17.1.1 | 2 | N/A | No WebRTC, TURN or media server | | |
| 17.1.2 | 3 | N/A | No WebRTC, TURN or media server |  |  |
| 17.2.1 | 2 | N/A | No WebRTC, TURN or media server | | |
| 17.2.2 | 2 | N/A | No WebRTC, TURN or media server | | |
| 17.2.3 | 2 | N/A | No WebRTC, TURN or media server | | |
| 17.2.4 | 2 | N/A | No WebRTC, TURN or media server | | |
| 17.2.5 | 3 | N/A | Same |  |  |
| 17.2.6 | 3 | N/A | Same |  |  |
| 17.2.7 | 3 | N/A | Same |  |  |
| 17.2.8 | 3 | N/A | Same |  |  |
| 17.3.1 | 2 | N/A | No WebRTC, TURN or media server | | |
| 17.3.2 | 2 | N/A | No WebRTC, TURN or media server | | |

## 4. Proposed exceptions

Each exception is evaluated in the implementation task that owns its rows.
An exception MUST have documented justification, compensating controls, a
residual risk assessment and the maintainer's explicit acceptance. Until
then, the row stays Partial or Missing. An accepted exception is recorded as
"Partial (accepted exception)". It MUST NOT count as Verified.

| Id | Requirement | Proposal | Compensating controls |
| --- | --- | --- | --- |
| E1 | 3.3.1, 3.3.3, 12.2.1 | Allow plain HTTP and non-`Secure`, unprefixed cookies on a verified loopback-only direct run (D1, D2). **Accepted 2026-12-10 by the maintainer** (§4.1). Docker Compose (D3) is not covered: it serves HTTPS | Enforced at start and per request (§4.1) |
| E2 | 3.4.1 (`includeSubDomains`) | Withdrawn: the maintainer chose to send `includeSubDomains` (2026-12-18, #1786). 3.4.1 is Partial (accepted exception) for E20 | |
| E3 | 14.3.1, 14.3.3 | On a device the user marks as trusted at sign-in, keep the offline Library copy, pending operations and drafts after sign-out, and open them without a connection while the account is signed in. **Accepted 2026-12-24 by the maintainer** (§4.1) | Shared device by default; store scoping by instance, user, Library; removal at sign-out and session end on a shared device (#1784) |
| E4 | 3.5.3 | Withdrawn: the two GET routes fill the image cache only for a `Sec-Fetch-Site: same-origin` request (2026-12-18, #1786); 3.5.3 is Verified | |
| E5 | 14.1.2 (encryption at rest) | No application-level encryption of the database, data root or backups | Operator disk and volume encryption; owner-only backups |
| E6 | 12.3.1, 12.3.2 | Plain or unverified database connection to the Compose service `db`, a loopback address or a Unix socket. **Accepted 2026-12-14 by the maintainer** (§4.1) | `db` not published, on its own bridge network; SCRAM password from a secrets file; every other host refused without `sslmode=verify-full` |
| E7 | Restore authenticity | A backup is trusted as the owner's choice; no signature | Owner-only restore; identity tables excluded; manifest hashes |
| E8 | 1.3.6, 13.2.4, 13.2.5 | User-named public image URLs are a feature, so no host allowlist. **Accepted 2026-12-21 by the maintainer** (§4.1) | HTTPS only, public unicast only, pinned address, no redirects, no credentials, URL, size, type, time and slot limits, re-encode in a restricted child |
| E9 | 14.2.1 | Search terms and remote image URLs may stay in query strings. **Accepted 2026-12-18 by the maintainer** (§4.1) | `no-referrer`; routes logged as templates; `no-store`; proxy access log without the query string |
| E10 | 6.3.3 | Password-only sign-in on D1 to D3 if the maintainer decides MFA is optional there | Withdrawn: the maintainer requires a passkey for every account on every instance with accounts (2026-12-15, #1782) |
| E11 | 12.3.1 | Plain HTTP between the D4 proxy and PRKS on a private network | Dedicated Compose `edge` network or loopback; PRKS port not published; `PRKS_TRUSTED_PROXIES` limited to the proxy address |
| E12 | 12.3.1 | Withdrawn: the maintainer chose to refuse `http` image URLs (2026-12-21, #1788) | |
| E13 | 5.4.3 | Deployment-specific: a deployment that runs without `PRKS_MALWARE_SCAN=required` and a current clamd (D1 to D3 by default), including `on`, where a failed or skipped scan does not refuse the file. Never covers a deployment that sets `required`. **Accepted 2026-12-11 by the maintainer** (§4.1) | Every parse in a restricted child (TB10); images re-encoded; PDFs served as data with `nosniff`; members are invited, not anonymous; `required` available to any operator |
| E14 | 1.2.10 | The backup's `db/*.csv` members keep a leading `=`, `+`, `-`, `@`, tab or NUL: restore needs the exact value, and the archive is a restore format, not a spreadsheet export. **Accepted 2026-12-14 by the maintainer** (§4.1) | RFC 4180 quoting by PostgreSQL `COPY`; the archive is an owner download; the backup guide says not to open its CSV files in a spreadsheet; any future CSV or spreadsheet export MUST escape |
| E15 | 14.2.8 | Stored PDFs keep their metadata: the original file is kept byte for byte for preservation and provenance (#1801). **Accepted 2026-12-14 by the maintainer** (§4.1) | Only Library members read the file; fetched images are re-encoded without metadata (restored image objects are not, row 14.2.8). Retention consent and removal for derived and export copies stay #1801 work (row 14.2.8) |
| E16 | 13.2.1 | The PRKS database roles sign in with long-lived SCRAM passwords, not certificates or short-lived credentials. **Accepted 2026-12-16 by the maintainer** (§4.1) | SCRAM-SHA-256; separate owner and runtime roles; `verify-full` beyond `db`, loopback and sockets (E6); Compose passwords expire after 365 days with a 30-day warning; rotation with recovery after a failed or expired rotation |
| E17 | 13.3.1 | Backend secrets are files (`*_FILE`, Compose secrets), not a secrets manager. External managers stay optional and write the same files. **Accepted 2026-12-16 by the maintainer** (§4.1) | Owner-only files per service; secrets out of logs, Settings, Git and build artifacts (tested); systemd credentials integration tested in CI; documented lifecycle per secret; rotation tooling for database passwords |
| E18 | 16.4.2 | The security event file in the data root stays changeable by the PRKS user; a copy it cannot change exists only when the operator forwards the events. **Accepted 2026-12-16 by the maintainer** (§4.1) | Owner-only regular file, opened without links; one retention and budget policy per root; tested TLS forwarding reference for Compose (16.4.3); operator duties for the log server in `docs/security-events.md` "Forwarding" |
| E19 | 16.4.3 | Forwarding to a separate log server is optional: a deployment without it keeps security events on the host only. **Accepted 2026-12-17 by the maintainer** (§4.1) | Tested TLS forwarding reference for Compose (`migrate`, `web`, `worker`, `admin` lines); events on stderr for Docker or journald; owner-only local file (E18); operator duties in `docs/security-events.md` "Forwarding" |
| E20 | 3.4.1, 3.4.4, 3.4.6 (D4) | Go's HTTP server inside Caddy answers a request it cannot parse (a malformed head, two `Content-Length` values, an unknown `Transfer-Encoding`, a CR in a field) with a fixed plain-text `400` or `501` before any Caddy configuration runs, so it carries no security header and no HSTS. **Accepted 2026-12-19 by the maintainer** (§4.1) | `text/plain; charset=utf-8` with a fixed message and no request data: no attacker-controlled or active content; `Connection: close`; a browser that holds HSTS keeps it; PRKS's own parser refusals carry every header (`asgi._own_answer_headers`); `scripts/ci/proxy_check.py` fails if such an answer has any other status, body or header |
| E21 | 1.3.6, 13.2.4, 13.2.5 | The server of a library with IIIF may be any public host, because hundreds of libraries have one. **Accepted 2027-01-01 by the maintainer** (§4.1) | HTTPS only, public unicast only, each address checked and then used, at most three redirects with the same check, no credentials, only an Editor names a manifest, URL, size, type, time and slot limits |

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

**E6, rows 12.3.1 and 12.3.2** (accepted by the maintainer, 2026-12-14,
#1789): the database connection may be plain or unverified when its host is
the Compose service `db`, a loopback address or a Unix socket.

- Scope: those hosts only. Every role refuses any other host unless the URL
  sets `sslmode=verify-full` (`backend/db/config.py`). The check reads the
  `PG*` defaults libpq would use and refuses a connection service.
- Justification: `db` is not published and sits on a private bridge
  network; loopback and socket traffic stays on the host. TLS there needs a
  CA to generate, distribute and rotate.
- Compensating controls: SCRAM password from a secrets file; separate owner
  and runtime roles (#1789); the PostgreSQL port is not published.
- Residual risk: root on the host, or a process that joins the Compose
  network, can read database traffic. The name `db` is trusted wherever it
  resolves: a direct run whose DNS answers `db` with a remote host connects
  without verification.

**E14, row 1.2.10** (accepted by the maintainer, 2026-12-14, #1823): the
backup archive's `db/*.csv` files are not escaped for spreadsheets.

- Scope: the `.prks-backup` restore format only. Any CSV or spreadsheet
  export MUST escape a leading `=`, `+`, `-`, `@`, tab or NUL.
- Justification: restore MUST give back each value byte for byte; an
  escape prefix would change Library content.
- Compensating controls: RFC 4180 quoting by PostgreSQL `COPY`; only the
  Library owner downloads a backup; the backup guide says not to open the
  CSV files in a spreadsheet.
- Residual risk: an owner who opens a CSV file in a spreadsheet program can
  run a formula that a Library member wrote into a field.

**E15, row 14.2.8** (accepted by the maintainer, 2026-12-14, #1823): stored
PDF originals keep their metadata.

- Scope: only that the original PDF as uploaded keeps its metadata. E15
  does not establish consent. The retention policy and uploader consent for
  originals, and the metadata-removal choice for derived, shared and
  exported copies, stay Adopt work in #1801 with regression tests
  (row 14.2.8).
- Justification: the original is kept byte for byte for preservation and
  provenance; removing metadata changes the file and its hash.
- Compensating controls: only members of the Library can read the file;
  fetched images are re-encoded without metadata. Restored image objects
  keep theirs until #1801 handles them (row 14.2.8).
- Residual risk: author names, software versions or edit history in the PDF
  reach the other members. Until #1801 adds the consent step, an uploader
  is not told this at upload time.

**E16, row 13.2.1** (accepted by the maintainer, 2026-12-16, #1789): the
PRKS database roles authenticate with long-lived passwords.

- Scope: the login roles that PRKS processes use, `prks_owner` (`migrate`)
  and `prks` (`serve`, `worker`, `admin`). On a PRKS-managed Compose
  database they are SCRAM-SHA-256 verifiers that expire. On an
  operator-managed database PRKS reports a missing or near expiry and never
  changes the role or the server configuration. E16 does not cover user
  passwords: they never expire periodically, and sign-in needs a passkey
  too (#1782).
- Justification: client certificates or short-lived tokens need a CA or an
  identity service that an ordinary self-hosted instance does not have.
  Client certificate authentication stays a future supported option; it
  MUST NOT become mandatory for self-hosting.
- Compensating controls: SCRAM-SHA-256, so the server holds no reusable
  password and the password never crosses the network; network logins on
  the Compose `db` must use SCRAM; separate owner and runtime roles with
  least privilege (13.2.2); `verify-full` for every host beyond `db`,
  loopback and sockets (E6); each password only in the services that use
  it (13.3.2); Compose role passwords expire after `PRKS_DB_ROLE_VALID_DAYS`
  (default 365) days; a warning at start and once a day from 30 days before
  the time; `scripts/rotate-db-password` with staged files, a durable
  change, `--finish` after a failed rotation and `--finish --valid-until`
  after an expiry during one; an expired role is renewed by the next
  rotation; `postgres` never expires and stays the recovery role.
- Residual risk: a leaked password works until it is rotated or expires,
  up to 365 days by default, from any host that reaches the server. The
  `postgres` recovery password has no expiry. A missed rotation stops PRKS
  at the expiry time. On an operator-managed database without `VALID
  UNTIL`, only the operator's own rotation limits a password's life.
- Review conditions: review E16 when PRKS supports client certificate
  authentication, when a deployment connects to a database another party
  hosts, when a hosted PRKS offering is planned, or when ASVS raises 13.2.1
  for Level 2 deployments like these.

**E17, row 13.3.1** (accepted by the maintainer, 2026-12-16, #1789): PRKS
reads its backend secrets from files and uses no secrets manager.

- Scope: the database URLs (`PRKS_DATABASE_URL_FILE`), the Compose role
  passwords (`PRKS_DB_*_PASSWORD_FILE`), the TLS private key
  (`PRKS_TLS_KEY_FILE`) and the bootstrap token file, on every deployment.
  File and Compose secrets stay the default. An external secrets manager
  (systemd credentials, Vault Agent, OpenBao Agent) stays optional and
  writes the same files. PRKS has no code for a manager and depends on none.
  E17 does not cover the L3 condition of 13.3.1 (hardware-backed secrets):
  that stays deferred with 13.3.3.
- Justification: a self-hosted instance has no secrets manager, and the
  file interface lets any manager supply the files. A mandatory vault would
  add infrastructure that an ordinary self-hosted deployment does not have.
- Compensating controls: one owner-only file per secret, given only to the
  services that use it (13.3.2); a bootstrap token file that others can read
  is refused; systemd credentials, plain and encrypted, work through
  `PRKS_DATABASE_URL_FILE` (`tests/pg/test_systemd_credentials.py`, required
  in CI); no secret in start errors, the Settings deployment view, Git or
  the Docker build context (`tests/test_secret_exposure.py`); database
  passwords rotate with `scripts/rotate-db-password` and expire (E16,
  13.3.4); secret scanning and push protection on the repository; parser
  children get no PRKS setting (T-DOC-2); creation, storage, distribution,
  rotation, revocation and destruction are documented per secret
  (`docs/wiki/Configuration-and-Operations.md`, "Secrets").
- Residual risk: root on the host, or the service user, can read a secret
  file. Without a manager, there is no central access audit and no
  automatic revocation: a leaked secret works until it is rotated or, for
  the Compose database roles, expires. A deleted file can remain readable
  on an unencrypted SSD or a copy-on-write file system. A secret file
  changes nothing until the service restarts.
- Review conditions: review E17 when a hosted PRKS offering is planned,
  when PRKS gets a secret that it must renew while it runs (an API key of an
  outside service), when an operator asks for central secret audit, or when
  ASVS raises 13.3.1 for Level 2 deployments like these.

**E18, row 16.4.2** (accepted by the maintainer, 2026-12-16, #1787): the
security event file in the data root can be changed by the PRKS user.

- Scope: `prks-security.log`, its daily copies and its policy file in the
  data root, on every deployment. E18 does not cover the copy on a log
  server: when the operator forwards the events, that copy is outside the
  PRKS user's control.
- Justification: PRKS writes the file as the PRKS user. A process with that
  user's rights can change or delete what that user wrote. A hash chain or
  a signature with a key on the same host does not stop this: the attacker
  can compute it again. A copy that PRKS cannot change needs a second
  system, which an ordinary self-hosted instance does not always have.
  Forwarding stays optional, with a tested reference and no sender in PRKS.
- Compensating controls: the file opens only as a regular file that the
  PRKS user owns, owner-only before any write, with no symlink, hard link
  or FIFO; it joins a root only after the start check; `PRKS_LOG_FILE`
  cannot name it; one retention and budget policy per root, with
  `config.change` when it changes; every event of `migrate`, `web` and
  `worker` also goes to stderr, where Docker or journald keeps its own copy
  (an `admin` command writes its stderr to the operator's terminal); the
  Compose block in `docs/security-events.md` ("Forwarding") sends the
  output of `migrate`, `web` and `worker`, and the `admin` lines of the file,
  over verified TLS to a separate server, tested in the Compose acceptance
  run (16.4.3); the same section lists the operator duties for that server.
- Residual risk: without forwarding, an attacker who runs code as the PRKS
  user, or a host administrator, can change or delete local events, and
  nothing shows the change. Events written before the change are lost
  unless the container runtime or journald kept them. With forwarding, the
  events the syslog driver had not sent yet can be lost: its buffer holds
  4 MiB, and while the server stays slow or unreachable, every later line
  is dropped, so a long outage loses more. An
  `admin` event reaches the server only through the file: an event that
  the file did not keep (budget full), or that the command recorded before
  it proved the data root, stays on the operator's terminal. An attacker
  with the PRKS user's rights can change an `admin` line in the short time
  before `admin-events` reads it.
- Review conditions: review E18 when a hosted PRKS offering is planned,
  when PRKS gains a component that runs under other credentials than the
  PRKS user, when a deployment class must prove log integrity to a third
  party, or when ASVS changes 16.4.2.

**E19, row 16.4.3** (accepted by the maintainer, 2026-12-17, #1787): a
deployment that does not forward its security events keeps them on the
host only.

- Scope: every deployment that does not apply the forwarding block of
  `docs/security-events.md` ("Forwarding") or an equal collector. A
  deployment that forwards is outside E19: its events reach a separate
  system over verified TLS.
- Justification: a separate log server is a second system with its own
  operation. Most self-hosted instances run on one host for one person or
  a small group. A mandatory log server would block those installs.
  PRKS ships a tested reference instead and keeps it optional.
- Compensating controls: the Compose forwarding block sends the output of
  `migrate`, `web` and `worker`, and the `admin` lines of the file, as RFC
  5424 over TLS with a verified server certificate; the Compose acceptance
  run checks delivery, that a one-time code does not reach the server, and
  that an untrusted server or a wrong host name gets no lines; every event
  of `migrate`, `web` and `worker` also goes to stderr, where Docker or
  journald keeps its own copy; the local file is owner-only with one
  retention and budget policy per root (E18).
- Residual risk: without forwarding, an attacker who controls the host, or
  runs code as the PRKS user, can change or delete events, and a lost host
  loses its events. The systemd path (journald plus the operator's
  collector) has no PRKS test.
- Review conditions: review E19 when a hosted PRKS offering is planned,
  when a deployment class must keep events off the host, or when ASVS
  changes 16.4.3.

**E9, row 14.2.1** (accepted by the maintainer, 2026-12-18, #1786): search
terms and the address of a remote image may travel in a query string
(`GET /api/search?q=`, `GET /api/remote-images?url=`).

- Scope: those query parameters only. No PRKS session, token or credential
  travels in a URL. The backup run id in `GET /api/backups/download?token=`
  is not a credential: it grants nothing without that Library's signed-in
  administrator and a recent step-up. A remote image address is the Library's own content: any
  query it holds, a token of the remote site included, travels in `url=`.
- Justification: a search and an `<img>` load are reads. A query string lets
  the browser, the service worker and the HTTP cache rules treat them as
  reads. An image element cannot send a body.
- Compensating controls: `Referrer-Policy: no-referrer`, so no URL leaves in
  `Referer`; PRKS logs routes as templates without the query string
  (`safe_route`); every API answer is `no-store` (14.2.2), so no HTTP cache
  keeps one; `docs/https.md` ("Access logs") requires a proxy access log
  without the query string or raw path and gives the Caddy filter.
- Residual risk: the browser history and a proxy that logs full URLs
  against that guidance keep the terms and addresses. The service worker
  keeps a saved note figure for offline use in that account's own Cache
  Storage, under its request URL, so the remote address stays in that
  browser profile with the account's other offline copies.
- Review conditions: review E9 when a search can hold data more sensitive
  than Library content, or when ASVS changes 14.2.1.

**E3, rows 14.3.1 and 14.3.3** (accepted by the maintainer, 2026-12-24,
#1784): on a device the person marks as trusted, PRKS keeps the account's
offline Library copy, PDF caches, layouts, pending operations and recovery
drafts after sign-out, and opens them without a connection while the
account is signed in. After a sign-out, the account opens again only after
a sign-in that reaches the server.

- Scope: the browser profile where the person ticked **Trusted device** in
  the sign-in dialog for that account. The choice is per account and per
  browser; the next sign-in records it again. Loopback-owner mode (no
  sign-in, one local owner) is trusted. Every other device is shared.
- Justification: offline research is a core feature (local-first sync).
  Removing the copy at each sign-out on the person's own device makes the
  Library unusable offline until it downloads again.
- Compensating controls: shared is the default. On a shared device:
  sign-out removes every store of the account after it shows the unsent
  work, which the person sends, copies or discards on purpose (never
  silently); a start that finds nobody signed in removes the caches and
  layouts of every shared account; an offline start opens no account, and
  reloads once the server answers (`browser-scope.js` "Device trust"). The choice is recorded only for the
  account the sign-in answer names, also when the session read after it
  fails. A shared choice whose answer did not arrive is held: the next
  confirmed start records it, and no account opens offline before that.
  An account with no choice recorded is shared. Settings reads the choice
  again before a sign-out that keeps the data. On every device: stores named per
  account, so another account never opens them (T-OFF-3); every private
  answer `no-store` (14.3.2); Settings > Account shows the device mode and
  offers **Sign out and remove this account's data**; the owner can sign a
  lost device's session out from another browser (Settings > Account,
  Sessions).
- Residual risk: on a trusted device, a person with access to the browser
  profile reads the account's offline copy after sign-out, and a lost
  device keeps it; revoking the session stops sync, not local reads. On a
  shared device, a session that ends without a sign-out leaves the data
  until PRKS next starts in that browser and reaches the server, and the
  unsent work of that account stays until it signs in again. Before then,
  an offline start in a tab that already showed that account (also one the
  browser restored after a restart) shows its saved tabs (titles included) until its session read
  fails, and then reloads without them; a new tab shows none. A script in the PRKS origin reads
  every store of the origin. A database another tab keeps open is reported
  as kept, not removed.
- Review conditions: review E3 when PRKS adds local encryption with an
  unlock key, a remote wipe, or another kind of browser store, or when
  ASVS changes 14.3.1 or 14.3.3.

**E8, rows 1.3.6, 13.2.4 and 13.2.5** (accepted by the maintainer,
2026-12-21, #1788): a user-named image URL (a Person portrait, a video
File's thumbnail, a figure in a note) may name any public host. There is no
host allowlist for these fetches.

- Scope: the remote image client (`backend/media/person_image.py`) only.
  Fixed providers (DOI and ISBN lookup, oEmbed of video sites, Internet Archive, arXiv, Gallica, HathiTrust)
  keep a host list per service (`outbound.Service.hosts`). New outbound features need their
  own decision.
- Justification: figures and portraits from any site are a core feature of
  research notes. A host list would refuse most of them, and the address
  rule already refuses every internal target.
- Compensating controls: HTTPS only with certificate and host name
  verification; port 443 only; no credentials in the URL; a URL of at most
  2048 bytes; the host resolved once, every address public unicast, the
  connection pinned to a checked address; no redirects; a 6 s total
  deadline, 8 MiB body, content type and format allowlist; at most 8
  fetches at once per process; decode and re-encode in a restricted child
  (TB10); only URLs that the Library's own content names, fetched only on a
  same-origin or user-initiated request (3.5.3); the browser never loads the
  remote URL (CSP `img-src 'self'`).
- Residual risk: PRKS sends requests to hosts that an editor names, so the
  remote host learns the PRKS server's address and when an editor's view
  saved a copy. An editor can make PRKS fetch any public HTTPS URL that
  returns an image, which costs bounded network and CPU time.
- Review conditions: review E8 when Web ingestion (#1705, #1706) adds a new
  kind of user URL fetch, when the image client changes, or when ASVS
  changes 1.3.6, 13.2.4 or 13.2.5.

**E21, rows 1.3.6, 13.2.4 and 13.2.5** (accepted by the maintainer,
2027-01-01, #2373): the manifest of a source at a library (IIIF), and the
addresses for pictures and search in it, may name any public host.

- Scope: `backend/domain/works/iiif_images.py` only, through
  `outbound.visit`.
- Justification: hundreds of libraries have such a server, and PRKS keeps no
  list of them. A host list would refuse most of them.
- Compensating controls: HTTPS on port 443 only; every address public
  unicast, checked and then used, also after each of at most three
  redirects; never a private network; no credentials and no proxy; only an
  Editor can name a manifest, and a reader reaches only addresses that a
  stored manifest names; the size, time and slot limits of §5.2 of the
  threat model. A picture passes on only as JPEG, PNG or WebP by its first
  bytes, and a page that is saved takes the path of an upload.
- Residual risk: the library learns the PRKS server's address, which parts of
  which pages are looked at, and the words of a search. An Editor can make
  PRKS ask any public HTTPS host, which costs bounded network and CPU time.
- Review conditions: review E21 when `outbound.visit` or the use of a
  manifest changes, or when ASVS changes 1.3.6, 13.2.4 or 13.2.5.

**E20, rows 3.4.1, 3.4.4 and 3.4.6** (accepted by the maintainer,
2026-12-19, #1786): on a D4 deployment behind the documented Caddy proxy,
Go's HTTP server inside Caddy answers a request it cannot parse without
security headers and without HSTS.

- Scope: the `400` and `501` that Go's HTTP server writes before any Caddy
  configuration runs (a malformed head, two `Content-Length` values, an
  unknown `Transfer-Encoding`, a CR in a field). Every other answer, from
  PRKS or from Caddy's configuration, carries the security headers, and
  every HTTPS answer also carries HSTS.
- Justification: no Caddy directive reaches these answers. A fix needs a
  patched Caddy build or another proxy in front of it, which PRKS would then
  have to maintain.
- Compensating controls: the answer is `text/plain; charset=utf-8` with a
  fixed message and no request data: it holds no attacker-controlled or
  active content; the connection closes after it; a browser that already holds
  HSTS for the host keeps it; a browser sends no such request itself; PRKS's
  own parser refusals carry every header (`asgi._own_answer_headers`);
  `scripts/ci/proxy_check.py` fails deployment validation if such an answer
  has another status, body or header.
- Residual risk: a client that sends a malformed request gets one answer
  without HSTS. That answer cannot set or clear HSTS, and holds nothing to
  attack.
- Review conditions: review E20 when the documented proxy changes, when
  Caddy can add headers to these answers, or when ASVS changes 3.4.1, 3.4.4
  or 3.4.6.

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
| 4 | Done: database role separation (migration owner vs runtime), TLS pins and certificate key strength for D5, Compose capabilities, secret rotation, `verify-full` enforced beyond `db`, loopback and sockets (E6 accepted 2026-12-14), checkout runs refused (13.4.1), database password expiry with start reports and warnings (13.3.4), long-lived database passwords (E16 accepted 2026-12-16, 13.2.1), secret files with optional external managers (E17 accepted 2026-12-16, 13.3.1) | 8.4.1, 11.1.1, 11.2.3, 12.1.1, 12.1.2, 12.2.2, 12.3.1, 12.3.2, 13.2.1, 13.2.2, 13.3.1, 13.3.2, 13.3.4, 13.4.1 | T-AUTHZ-5, T-DB-3, T-DB-4, T-DB-5, T-SEC-1, T-SUP-3 | #1789 | P1 |
| 5 | Done: account and membership commands, routes and CLI with session revocation (7.4.2), one-time setup codes, owner reset of a forgotten password with the same code (6.4.6 Partial), Settings > Members and the sign-in code form, owner ends a member's sessions (7.4.5). the operator reset prints a one-time code (6.4.6 Partial: the issuer can read it until SMTP), `backup.create` rechecks its originator at start and publish (8.3.3) | 7.4.2, 7.4.5, 6.4.6, 8.3.3 | T-AUTHZ-4, T-AUTHZ-7 | #1791 | P1 |
| 6 | Done: a passkey after the password for every account, recovery codes, the first passkey only with a one-time code, operator passkey reset, passkey and recovery-code changes in Settings after a step-up (7.5.1, 6.5.6), step-up for backup download, restore and membership changes (7.5.3) | 6.3.3, 6.4.4, 6.5.1 to 6.5.4, 6.5.6, 6.7.1, 6.7.2, 7.5.1, 7.5.3 | T-AUTH-4, T-AUTH-8, T-AUTH-9, T-SES-7 | #1782 | P1 |
| 7 | Response cache and file delivery policy. Done: `no-store` on every private answer (14.2.2, 14.3.2), `sandbox` and `attachment` for data and raw files (3.2.1, 5.4.1), `charset` (4.1.1), served file types and 404 for unknown file paths (13.4.7, 14.2.5), HSTS `includeSubDomains` (3.4.1), COOP and CORP (3.4.8, 3.5.8), image cache filled only by same-origin requests (3.5.3), host name, redirect and access log guidance for the proxy, security headers and HSTS on the answers the server writes before or without dispatch (3.4.1, 3.4.4, 3.4.6), a disposable D4 check of the documented Caddy proxy in deployment validation (3.5.4, 4.1.2, 4.2.1, 11.2.3, 12.1.1, 12.1.2, 12.2.2). Caddy's own parser refusals without headers (E20 accepted 2026-12-19, 3.4.1, 3.4.4, 3.4.6), the browser feature list with the behaviour without each and a lasting notice without a service worker or IndexedDB (3.1.1, 3.7.5) | 3.1.1, 3.4.1, 3.4.4, 3.4.6, 3.5.4, 3.7.5, 4.1.2, 4.2.1, 12.2.1 | T-WEB-3, T-WEB-4, T-OFF-5 | #1786 | P2 |
| 8 | Security events. Done: one interface, inventory, UTC, sign-in, account, membership, refusal, operator, setup, backup and restore events (web and `admin`), Host, Origin and body refusals, provider TLS, clamd and database privilege failures, repeat collapsing, server retention per data class, tested TLS forwarding (Compose), a local file the PRKS user can change (E18 accepted 2026-12-16, 16.4.2), every authorization grant (`access.granted`, L3 16.3.2), CSP violation reports (3.4.7), in-app security notices to the account holder (6.3.5, 6.3.7). field validation refusals (`invalid_input`, 16.3.3), PostgreSQL TLS failures (`database_tls`, 16.3.4), a deployment without forwarding (E19 accepted 2026-12-17, 16.4.3), operational lines as JSON with the request or job account and Library (16.2.1, 16.2.4) | 16.2.1, 16.2.4, 16.3.2 to 16.4.3 | T-LOG-2 | #1787 | P2 |
| 9 | Offline data protection. Done: every browser store named per account, layouts included (T-OFF-3); **Sign out and remove this account's data**; a device choice at sign-in, shared by default, where sign-out removes the account's data, a start without a session drops shared accounts' caches and an offline start opens nothing. Trusted devices keep the data: E3 accepted 2026-12-24 (14.3.1, 14.3.3). Open: browser data classes and retention (14.1.2); scope or clear at sign-out the unscoped route states in `sessionStorage` (14.3.3); the Level 3 rows 8.3.2 and 14.2.7 | 14.3.1, 14.3.3, 14.1.2 | T-OFF-1, T-OFF-4 | #1784 | P2 |
| 10 | Outbound requests. Done: one client for fixed providers (lookup, oEmbed: no redirects, body bound, total deadline), HTTPS-only image URLs (E12 withdrawn), a URL bound, slots per service and a documented limits table (TM §5.2), a guard on HTTP client imports. Any public image host: E8 accepted 2026-12-21 (1.3.6, 13.2.4, 13.2.5). Web ingestion (#1705, #1706) MUST reuse the image client | 1.3.6, 4.2.5, 12.3.1, 13.1.2, 13.1.3, 13.2.4 to 13.2.6, 15.2.5, 15.3.2 | T-OUT-3, T-OUT-4, T-OUT-5 | #1788 | P2 |
| 11 | Remediation time frames for vulnerable components | 15.1.1, 15.2.1 | T-SUP-1 | #861 | P3 |

### 5.2 Verification and guards

| Rank | Work | ASVS rows | Owner | Priority |
| --- | --- | --- | --- | --- |
| 1 | Done: inventory and guard of HTML sinks (`tests/test_frontend_html_sinks.py`) and review of URL builders (1.1.2, 1.2.1, 1.2.2 Verified by review). Open: 3.2.2, the 60 legacy builders that escape text into HTML strings | 3.2.2 | #1780 | P3 |
| 2 | Done: per-session bounds for search, PDF reads and fetches; per-account error report window (TM §5.4) | 2.4.1, 15.2.2 | #1780 | P2 |
| 3 | Done: owner-only performance diagnostics; the restore upload limit refuses instead of falling back | 13.4.5, 16.5.3 | #1780 | P3 |
| 4 | Done: negative test for a CSL file with an entity declaration; `eqeqeq` and prototype rules in both JavaScript trees; user-text maps without a prototype | 1.5.1, 15.3.5, 15.3.6 | #1780 | P3 |
| 5 | Done: index of combined-field validation rules, with a guard test | 2.1.2 | #1780 | P3 |
| 6 | Done: type check of every object that restore accepts, with a synthetic restore regression | 5.2.2 | #1780 | P2 |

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
   Done: the runtime role owns nothing (§2.3); TLS pins, certificate key
   strength, Compose capabilities, secret rotation, `verify-full` beyond
   `db`, loopback and sockets (E6), checkout runs refused (13.4.1),
   password expiry (13.3.4), the long-lived password (E16, 13.2.1) and
   secret files with optional external managers (E17, 13.3.1).
5. **#1791 account administration**, after #1781 (password rules) and
   #1789. It records its events through `security_events.record`
   (#1787).
6. **#1782 MFA**, after #1781 and #1783 (it needs re-authentication and
   session revocation). Done: a passkey after the password for every
   account, recovery codes, the operator passkey reset, Settings passkey
   management and step-up.
7. **#1787 security events**: done (closed 2026-12-18).
8. **#1786, #1784, #1788, #1780** in any order. #1788 goes before
   Web ingestion (#1705, #1706).

**Next task:** #1786 (response cache and file delivery), then #1784,
#1788 and #1780. #1781 (password
policy), #1783 (session lifecycle), #1785 (restricted document
processing) and the role separation of #1789 are done; #1791 and #1782 reuse the policy and the
re-authentication, and OCR (#1704) and LaTeX (#1707) MUST use the
restricted child.

### 5.4 Level 3

**Adopt** rows by owner. Each owner issue carries the rows as acceptance
criteria with negative tests. Where an owner is already in the order of
§5.3, the Level 3 rows go into that same work, so nothing is built twice.

| Owner | Rows |
| --- | --- |
| #1780 | 1.2.10 (E14), 1.5.3, 3.2.3, 4.2.5, 5.2.4, 5.2.6, 8.1.3, 8.1.4, 11.1.3, 11.1.4, 14.2.6, 15.2.5, 15.4.4 |
| #1784 | 8.3.2, 14.2.7 |
| #1786 | 4.2.2, 4.2.3, 4.2.4, 11.6.2 (D4) |
| #1788 | Done: 13.1.2, 13.1.3, 13.2.6 Verified; the outbound side of 4.2.5 and 15.2.5 (both stay Partial for #1780) |
| #1791 | 6.4.6 |
| #1801 | 14.2.8 (E15) |

**Optional** capabilities. None is counted as Verified.

| Row | Capability | Owner |
| --- | --- | --- |
| 3.7.4 | HSTS preload for a dedicated Internet-facing domain | #1786 |
| 6.3.3 (L3) | A policy that requires WebAuthn security keys | #1782 |
| 12.1.4 | OCSP stapling where the CA offers OCSP | #1786 |
| 12.1.5 | Encrypted Client Hello at the D4 proxy | #1786 |
| 12.3.5 | Certificate client authentication to a remote database | #1789 |
| 13.3.3 | Proxy key in an HSM or KMS | none (operator) |

**Deferred** rows: the complete future Level 3 gap list.

| Row | Why not 1.0 | Enabling architecture today | Trigger to reconsider | Owner |
| --- | --- | --- | --- | --- |
| 2.3.5 | No high-value transaction; restore already needs owner and host | One command per change; owner-only restore | An institution asks for two-person approval | #1791 |
| 2.4.2 | Offline sync replays at machine speed by design | Per-route limits (#1780) | Public submission (#59) | #59 |
| 3.4.3 (L3) | Classic scripts have no build step to hash | No inline script; CSP without `unsafe-inline` | Legacy script distribution retired | #340 |
| 3.7.3 | Members are invited; links show their target | Links open with `noopener noreferrer` | Web ingestion (#42) or public sharing | #42 |
| 4.1.5 | One TLS hop; no multi-system transaction | Typed requests, idempotency keys | Delegated agent tokens (#47) | #47 |
| 8.2.4 | No mandatory risk scoring (maintainer direction) | Limiter by account, address and device | MFA (#1782) on Internet-facing institutional deployments | #1782 |
| 8.4.2 | Device posture needs enterprise tooling | Admin is host CLI or owner role | A hosted multi-tenant offering | none |
| 11.7.1 | Needs confidential-computing hardware | Parser children isolated (TB10) | Hosting on untrusted infrastructure | none |
| 11.7.2 | Encryption at rest is E5 | Children get only their inputs | E5 revisited | #1784 |
| 13.3.1 (L3) | An HSM is enterprise infrastructure; PRKS signs nothing | Secrets by file; narrow consumers (13.3.2) | PRKS signs or encrypts with its own keys | none |

No row was deferred only because it is Level 3 or because a deployment is
personal.

## 6. Not tested, and limits of this assessment

- No browser was driven. Rows on the UI (6.2.6, 6.2.7, 3.2.2) come from
  code review; 7.4.4 has component tests, not a browser run.
- The reverse proxy chain (D4) is checked on a disposable Compose
  deployment with Caddy's local CA (`scripts/ci/test_proxy_compose.sh`). A
  public certificate is not issued in CI: 12.2.2 rests on review of the
  documented configuration. HTTP/2 and HTTP/3 through the proxy are not
  checked (4.2.2 to 4.2.4).
- TLS results (§2.2) are from the build container's OpenSSL, not the
  release image. The pin tests run in CI on the runner's OpenSSL.
- The escaping inside the 60 legacy builders (1.1.2, 1.2.1) was reviewed
  by hand, not tested. A builder that is edited later is kept by
  `docs/secure-coding.md` §4.3 and by review. 3.2.2 stays Partial: these
  builders escape text into HTML strings, not text nodes.
- Native parser robustness (MuPDF, qpdf, Pillow) was not fuzzed here; the
  existing adversarial corpus is #1785's input.
- Planned features (OCR, LaTeX, Web ingestion, automation, MCP) have
  requirements only.
- Level 3: rows marked "review" were read, not tested. The TLS probe
  (§2.2) ran on the development host, not the release image. For 3.7.5,
  a missing or denied IndexedDB and a missing service worker API run in
  real Chromium (`tests/e2e/test_offline.py`). A refused registration and
  a failed first install run only against fake browser APIs (Node).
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
- A new feature checks the rows of all three levels that govern it, not
  only Level 1 and 2. A Level 3 row it touches gets its disposition
  confirmed or changed in the same PR.
- `tests/test_asvs_matrix.py` fails when a row of ASVS 5.0.0 is missing,
  has the wrong level, an unknown status, a Level 3 row without a
  disposition, when §2.4 does not match the rows, or when the §5.4 owner
  tables do not state exactly the open Level 3 rows and conditions with
  their dispositions and owners.

## 8. Cross-references (OpenCRE)

OpenCRE links requirements of many standards through common requirement
ids (CREs). PRKS uses it to find related guidance and test ideas, not as
evidence. A mapping is never a status: a requirement is **mapped** when a
cross-reference exists, **implemented** when the code has the control,
**tested** when a test fails without it, and **verified** only when its row
above says Verified.

### 8.1 Data and versions

`docs/asvs-crosswalk.json` is generated by `scripts/asvs_crosswalk.py`. It
holds identifiers and links only, no requirement text.

| Source | Version | Notes |
| --- | --- | --- |
| ASVS | 5.0.0, tag `v5.0.0_release`, JSON SHA-256 pinned | The 345 ids and levels |
| ASVS bridge | `5.0/mappings/mapping_v5.0.0_to_v4.0.3.yml` at the same tag, SHA-256 pinned | The ASVS project's own 5.0.0 to 4.0.3 mapping |
| OpenCRE | REST API, retrieved 2026-12-14; data CC0-1.0 | **Maps ASVS 4.0.3 only** (277 entries). No 5.0.0 mapping exists there. Only curated links (`Linked To`) are kept, from ASVS to CRE and from CRE to a standard; similarity links (`Automatically linked to`) are dropped |
| Linked standards | As OpenCRE records them | CWE; WSTG v4.2; OWASP Cheat Sheets (current site); NIST SP 800-63 (section numbers of the 800-63B edition that ASVS 4.0.3 cited, not 800-63B-4); NIST SP 800-53 r5; NIST SSDF; ISO/IEC 27001:2022 Annex A ids; OWASP Proactive Controls 2018 |

So every ASVS 5.0.0 row reaches a CRE only through a 4.0.3 row. Each entry
keeps the full bridge tag (the YAML parser joins folded lines), each 4.0.3
predecessor with its own link (`moved`, `split`, `merged`, `covers`,
`deprecates`) and the CREs reached through that predecessor, the union of
those CREs, and a relation for the row as a whole: `same` (moved, wording
only, 24 rows), `modified` (90), `narrower` (split from a 4.0.3 row, 29),
`broader` (merges or covers 4.0.3 rows, 36), `deprecates` (makes a 4.0.3 row
obsolete without folding it in, 1), `mixed` (split from one row and merges or
covers others, 10) and `unmapped` (added in 5.0.0, 155). A
relation is a lead for the semantic check, never a statement of
equivalence. 190 of 345
rows reach at least one CRE; 34 of the 92 Level 3 rows do. An unmapped row
is not lower risk: most new 5.0.0 rows, including the safe-concurrency
and data-minimization rows, have no CRE yet.

Refresh: run the script, review the diff, and check every changed entry
that a row above cites. A missing or stale mapping never blocks a row and
is never a pass. Development, tests and releases use the committed file
and need no network.

### 8.2 Pilot: four requirements against the sources and the code

| Row | Bridge and CRE | Semantic check | Value for PRKS |
| --- | --- | --- | --- |
| 7.2.4 (session token renewed at sign-in) | `modified` from 4.0.3 3.2.1; CRE 002-630 | Close match. 5.0.0 adds the termination of the current session; the CRE text predates that | WSTG-SESS-03 (session fixation) and CWE-384 match the existing test `tests/pg/test_http_session.py`; no gap |
| 8.2.2 (data-specific access) | `broader` (4.0.3 4.2.1 and 13.1.4); CREs 304-667, 664-080 | Partial. 304-667 (IDOR) fits; 664-080 also links the SSRF cheat sheet, which is not about this row | WSTG-ATHZ-04 and CWE-639 match the cross-Library tests; the SSRF link is noise |
| 15.4.2 (atomic check and use) | `narrower` (split from 4.0.3 11.1.6); CRE 134-412 | Narrower. The CRE covers race conditions in sensitive functions; the row also covers file checks | CWE-367 (TOCTOU) names the file-publish case; `restricted_process` already opens with `O_NOFOLLOW` and `fstat` |
| 5.2.2 (file type check) | `modified` from 4.0.3 12.2.1; CRE 175-235 | Partial. The 4.0.3 row checked content only; 5.0.0 adds the extension match and, at L2, every accepted file. The CRE also links the third-party JavaScript cheat sheet, unrelated | File Upload Cheat Sheet and CWE-434 match the upload and fetch checks. Restore checks each object's name and first bytes against its declared type (#1780) |

Result: the crosswalk found one gap in these four: 5.2.2 did not cover
objects that restore accepts (closed by #1780). Its value is the review prompt and the
test vocabulary (WSTG ids, CWE classes) for focused negative tests. Its
limits: one in two 5.0.0 rows has no mapping, and links can be broader than
the row. No other mapped standard was taken as satisfied.

### 8.3 Optional report

`python scripts/asvs_report.py [--standard WSTG] [--open] [--trace ROW]`
prints status by level, open rows by owner and disposition, open L3
conditions with their own owner, and, for one linked standard, which
references reach open rows. `--trace` shows, for one row, which 4.0.3 row
and CRE bring each reference. It reads this file and the crosswalk,
keeps no data of its own, runs offline and is no CI gate (#651). A
reference counts as covered only through the status of the rows that link
it. OpenCRE data has some odd ids (such as `WSTG-BUSL-$$`); the report
shows them as recorded.
