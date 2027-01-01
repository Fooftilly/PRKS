# Security and Operations

PRKS is primarily a local/self-hosted application. Its default deployment assumptions are part of the security model.

## Network and browser security

Every PRKS web process authenticates requests. `PRKS_AUTH` chooses how:

- `session` (the default): every request needs a signed-in session. Accounts sign in with a password; the owner and Library are created with [admin bootstrap](https://github.com/Fooftilly/PRKS/blob/master/docs/admin-bootstrap.md). The password policy, password change and reset, attempt limits, login devices and sessions are described in [login security](https://github.com/Fooftilly/PRKS/blob/master/docs/login-security.md).
- `loopback-owner` (the default of `--testing`): every request acts as the testing database's single owner. It is refused outside testing mode and unless the server is bound to a loopback address.

Direct runs bind **127.0.0.1** by default. Docker Compose publishes the host port on **127.0.0.1** by default. Plain HTTP is allowed only on a direct run bound to a loopback address with no proxy. Any other address, and every Docker Compose deployment, needs HTTPS, and PRKS refuses to start without it. Either put an HTTPS reverse proxy such as Caddy in front of it (recommended for the internet; set `PRKS_PUBLIC_ORIGIN` and `PRKS_TRUSTED_PROXIES`), or let PRKS serve HTTPS itself with `PRKS_TLS_CERT_FILE` and `PRKS_TLS_KEY_FILE`. With its own TLS, PRKS sets `Secure` on its cookies, sends `Strict-Transport-Security` and expects an `https` origin; it does not obtain or renew certificates, and a renewed certificate takes effect only after a restart. [HTTPS](https://github.com/Fooftilly/PRKS/blob/master/docs/https.md) has the settings and a Compose example of each.

Local browser use through `http://localhost:8080` works without extra Host configuration. Every account signs in with a passkey, and browsers refuse a passkey on an IP literal such as `http://127.0.0.1:8080`, so reach PRKS by a host name. LAN access needs a DNS name for the server (listed in `PRKS_TRUSTED_HOSTS`, with a certificate for it).

Custom LAN DNS names must be listed exactly:

```bash
PRKS_PUBLISH_HOST=0.0.0.0 \
PRKS_TRUSTED_HOSTS=prks.home.arpa \
docker compose up -d
```

Malformed `PRKS_TRUSTED_HOSTS` entries refuse to start the server. This variable is for extra DNS hostnames when PRKS serves HTTPS itself. Behind an HTTPS reverse proxy, set `PRKS_PUBLIC_ORIGIN` instead; its host is accepted without listing it here.

The HTTP adapter validates `Host` on every request and requires `application/json` for JSON POST/PATCH bodies. Every state-changing `/api/` request, sign-in included, must come from the PRKS page itself: a `Sec-Fetch-Site` header, when sent, must be `same-origin`, and `Origin` must be the expected origin (`Origin: null` is refused) or, when there is no `Origin`, `Sec-Fetch-Site: same-origin` must be present. A script or other non-browser client that sends neither is refused. The expected origin is `PRKS_PUBLIC_ORIGIN` when set, otherwise the request's own origin (`https` with PRKS's own TLS, `http` otherwise) ([login security](https://github.com/Fooftilly/PRKS/blob/master/docs/login-security.md), "Cross-site requests"). PRKS does not send CORS headers and does not allow cross-origin API access.

Every response refuses framing (`X-Frame-Options: DENY` and CSP `frame-ancestors 'none'`), except the page that holds one player of a site the Owner added, which only PRKS can frame. Every response sends `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and `Cross-Origin-Resource-Policy: same-origin` (no other site can load it), and carries a Content-Security-Policy. Pages and the frontend's own files also send `Cross-Origin-Opener-Policy: same-origin`. The policy lets the page run only PRKS's own script files: no inline scripts, inline event handlers or `eval`. It allows no inline styles either: per-element CSS values are applied through CSSOM. It allows WebAssembly and `blob:` workers for the PDF viewer. Images come only from PRKS itself (`img-src 'self' data: blob:`): a video thumbnail or a Markdown figure on another site is shown from a saved copy (`GET /api/remote-images?url=`). PRKS fetches the image once, with the same limits as Person portraits (public `https` URLs only, no redirects, no private or local addresses, bounded size and time, decoded and re-encoded), and only for a URL the Library itself names: a video File's thumbnail, or Markdown in a Work's notes or a Concept, Position or Argument. An editor's first view from the PRKS page (`Sec-Fetch-Site: same-origin`) saves the copy, which is backed up with the Library and kept if the site disappears; a reader is shown the image but saves nothing. A miss fetches only when the browser marks the PRKS page or the user as the sender (`Sec-Fetch-Site: same-origin` or `none`); any other miss is a `404` and fetches nothing. A browser without Fetch Metadata therefore shows only saved copies, for readers and editors alike. Every other resource comes from PRKS itself, except the players of YouTube, Vimeo, Dailymotion, TED and the Internet Archive (`frame-src`), which load after the user presses Play. A switch in **Settings → Players** turns the videos of one of these sites into links; it does not take the host out of the policy. A site that the Owner adds there never enters this policy: its player stands in a page of its own (`/api/player-sites/{id}/frame`), whose policy names that one host, so a change works at once and without a restart. The policy names `/csp-report` as its report location (`report-uri`, and `report-to` with `Reporting-Endpoints`; browsers send `report-to` reports only over HTTPS). Each report becomes a `csp.violation` security event that names the blocked directive and nothing else, at most 60 per hour per process. An API answer or raw file that is not an HTML page gets the same policy with `sandbox` added, so a browser that opens it runs nothing. The frontend's own files keep the page policy. The headers are set in `backend/web/dispatch.py`: `security_headers()` builds them, and `finalize` chooses the page or sandboxed policy for each answer.

The DOI and ISBN lookup (`POST /api/works/lookup`) is sent by the server, once per click by someone who may edit: a DOI to `https://api.crossref.org`, an ISBN to `https://openlibrary.org`. It goes to those two hosts only, over HTTPS, with no redirects, an 8-second timeout and a 2 MiB answer limit. It carries the identifier and nothing else from the Library, and it saves nothing (`backend/domain/works/lookup.py`).

The barcode scan of New File reads the camera in the browser. The picture is never sent or stored: only the ISBN goes to the lookup above. A browser without a barcode reader of its own loads one from PRKS (`frontend/vendor/barcode-detector/`), not from another host.

These controls reduce accidental/cross-origin access and DNS-rebinding risk; they complement sign-in rather than replace it. Exposure to the public Internet without HTTPS is still unsafe.

File notes (`works.text_content`) are stored as raw Markdown, including literal `[[concept:Name]]` and `[[argument:A-ID|Label]]` markup. A preprocessor turns recognized references into internal hash links, then Marked renders Markdown, then a pinned local DOMPurify allowlist sanitizes the preview (`frontend/vendor/dompurify`, `frontend/js/markdown-sanitize.js`). After the sanitizer PRKS adds its own elements: task boxes, footnote buttons and formulas. KaTeX (`frontend/vendor/katex`) draws formulas with `trust` off, so a formula cannot make a link or load a file. Markup inside code spans/fences or escaped as `\[[` is not a semantic reference. Arbitrary or active HTML is not a supported contract: unsafe tags, attributes, and URL schemes are stripped from the preview only. Sanitization never rewrites saved Markdown. Formatted text from the clipboard is untrusted: the browser parses it in an inert document, PRKS writes Markdown from a fixed list of elements, keeps only `http`, `https` and `mailto` links, and escapes signs that would become markup. A pasted picture is decoded and written again by the server in a restricted process, without its metadata (place, device), and PRKS keeps only that copy.

Frontend libraries (Inter, EasyMDE, CodeMirror, Lucide, DOMPurify, KaTeX, Cytoscape, the PDF viewer) are local files under `frontend/vendor/`. Node is not a runtime dependency. The Docker builder stage builds these files from their lockfiles. The runtime image has no Node or npm.

## Remote person images

Remote portrait fetching is constrained to reduce SSRF/file-ingestion risk. A direct public `https` URL of at most 2048 bytes is required; `http`, private/local/link-local targets and redirects are refused, download/decode work is bounded, and accepted images are transcoded before caching. Any public host is allowed (accepted exception E8). At most 8 image fetches run at once per process. A fetch waits at most 30 s for a free slot (`outbound.SLOT_WAIT_SECONDS`); after that, it fails like an unreachable host. Its 6 s deadline starts when it holds the slot. DOI/ISBN lookup and the oEmbed lookup of video sites (title, author, length and picture of a video) use one shared client for fixed hosts (`backend/runtime/outbound.py`): HTTPS only, no redirects, bounded size and time, 4 requests at once per service. PRKS asks an outside source, today the Internet Archive, arXiv, Gallica or HathiTrust, about an item with the same client, and downloads a PDF only when an editor saves it: from `archive.org` and its own machines (`*.archive.org`), 2 downloads at once, and from `arxiv.org`, `export.arxiv.org` and `oaipmh.arxiv.org`, one request at once and 3 seconds apart. Gallica is asked at `openapi.bnf.fr` only, for the record and the picture, 2 requests at once; its PDFs come from the person who downloads them. HathiTrust is asked at `catalog.hathitrust.org` only, for the record, one request at once and 1 second apart; its PDFs come from the person too. The limits of a source hold for all PRKS processes together, and PRKS waits when the site asks it to. Allow these hosts in an outbound firewall. A reverse proxy that ends a request early does not lose the download; **Create File** again finishes it. When the Owner adds a player site, PRKS asks that site for its player: public hosts over HTTPS on port 443, past any proxy of the environment, with at most three redirects. An outbound firewall must allow each such host. A host in a private network is asked only when the Owner allows it for that host. The limits of each outbound service are in `docs/threat-model.md` §5.2.

## Logging and diagnostics

Operational logging and performance diagnostics are documented in [Configuration and Operations](Configuration-and-Operations.md). PRKS deliberately avoids treating increased log verbosity as permission to log research contents.

## Backup/restore

Restore stages and validates archives before replacing live data. Manual extraction over live storage bypasses those checks and is not the supported recovery procedure.

## Security reporting

Use [SECURITY.md](https://github.com/Fooftilly/PRKS/blob/master/SECURITY.md) for the current vulnerability-reporting process and scope.

Security reproductions should not be posted as ordinary UX/UI issues when they would disclose sensitive exploit details.

## Automated analysis

The repository includes CodeQL and static-analysis workflows. These complement, rather than replace, application-level invariants and security-specific tests.
