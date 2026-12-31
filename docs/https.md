# Serving PRKS over HTTPS (#1339)

PRKS can be reached over HTTPS in two ways:

- **Behind a reverse proxy (recommended for the internet).** A proxy such as
  [Caddy](https://caddyserver.com/) holds the certificate, renews it
  automatically and forwards plain HTTP to PRKS on a private address. Use this
  whenever PRKS is reachable from the internet.
- **PRKS's own TLS.** PRKS serves HTTPS itself from a certificate and key you
  give it. This fits a home network or a VPN with a certificate you already
  manage (an internal CA, or one your router or `mkcert` issues). PRKS does
  not obtain or renew certificates.

An instance reachable from the internet MUST present a certificate from a
publicly trusted CA, such as the one Caddy obtains. An instance reached only
on a private network or a VPN MAY use an internal CA whose root its users
install (`mkcert`, a router, an organisation CA).

Password sign-in requires one of these two, or a direct run bound to a
loopback address with no proxy (`docs/login-security.md`, "HTTPS is required
beyond loopback"). PRKS refuses to start otherwise, and Docker Compose always
needs one of them.

## PRKS's own TLS

Set both variables to PEM files the PRKS process can read:

| Variable | Purpose |
| -------- | ------- |
| `PRKS_TLS_CERT_FILE` | The certificate chain: the server certificate first, then any intermediates. |
| `PRKS_TLS_KEY_FILE` | The private key of that certificate, unencrypted. Keep it readable only by the PRKS user. |

They must be set together. At start PRKS loads the pair once; a missing,
unreadable or mismatched file, a file that is not PEM, or only one of the two
variables refuses to start (exit status 2). The error names the variable, never
the path or the file's contents.

The server certificate's key MUST give at least 128-bit security: an EC key of
256 bits or more (P-256) or an RSA key of 3072 bits or more. A weaker key, such
as RSA 2048 (the `mkcert` default without `-ecdsa`), refuses to start. Only the
server certificate is checked, not the intermediates after it.

PRKS speaks TLS 1.2 and TLS 1.3 only. TLS 1.3 uses its standard suites. TLS 1.2
offers only ECDHE key exchange with AES-GCM or ChaCha20-Poly1305, so every
connection has forward secrecy. The server picks the suite in its own order.

With TLS on, PRKS treats the site as HTTPS:

- the session and sign-in device cookies are `Secure`;
- every response sends
  `Strict-Transport-Security: max-age=31536000; includeSubDomains`, the `400`
  for a request the server cannot parse included: browsers then refuse plain
  HTTP to that host name and every name below it for a year ("Host name and
  HSTS" below);
- the cross-site check expects the request's own `https` origin. Set
  `PRKS_PUBLIC_ORIGIN` only when browsers use a different name or port than
  the one PRKS serves.

Browsers reach PRKS by the name on the certificate. Use a host name:
every account signs in with a passkey, and browsers refuse a passkey on an
IP literal. `localhost` (or an IP literal) needs no further setting; a DNS name such as `prks.home.arpa` must
be listed in `PRKS_TRUSTED_HOSTS`, or PRKS answers 421 (it checks `Host` on
every request). The host of `PRKS_PUBLIC_ORIGIN`, when it is set, is accepted
without listing it there.

Plain HTTP is not served on the TLS port: one process speaks either HTTP or
HTTPS. HTTP/2 is not offered.

**Renewal needs a restart.** PRKS reads the certificate only at start. From 30 days before the earliest certificate that `web` serves expires, `web` logs a warning when its listener loads the file and once a day. The warning follows the chain the listener loaded, not the file: a replaced file stops it only after the restart that loads the new chain.
After you replace the files, restart the web process (`docker compose restart
web`). Until then it keeps serving the old certificate, and browsers start
refusing it once it expires.

A direct run:

```bash
PRKS_TLS_CERT_FILE=/etc/prks/tls/cert.pem \
PRKS_TLS_KEY_FILE=/etc/prks/tls/key.pem \
python prks_app.py --host 0.0.0.0
```

### In Docker Compose

This is the default. `docker-compose.yml` mounts the host directory
`PRKS_TLS_DIR` (default `./secrets/tls`) read-only at `/run/prks-tls` in
`web` and sets `PRKS_TLS_CERT_FILE=/run/prks-tls/cert.pem` and
`PRKS_TLS_KEY_FILE=/run/prks-tls/key.pem`. Its health check speaks `https`.
Put `cert.pem` and `key.pem` there (README.md, "Docker", has an `mkcert`
example). Without them `web` refuses to start and names the files.

Keep the files under `secrets/`, which Git and Docker builds ignore, never in
a tracked directory. The `web` container runs as `UID`:`GID` from `.env`, so
that user must be able to read `key.pem`. Publish the port as usual
(`PRKS_PUBLISH_HOST`) and open `https://<host>:8080`.

## Behind Caddy

Caddy gets and renews a public certificate for your domain by itself and
forwards requests to PRKS. PRKS then serves plain HTTP on a network only Caddy
reaches, and is told about the proxy:

- `PRKS_PUBLIC_ORIGIN`: the address browsers use, such as
  `https://prks.example.org`. Cookies become `Secure`, and the cross-site
  check expects this origin.
- `PRKS_TRUSTED_PROXIES`: Caddy's address only. It is required: PRKS
  answers plain HTTP only from these addresses (403 `https_required` for any
  other peer), and believes `X-Forwarded-For` only from them, for the sign-in
  attempt limits. Anyone else who can reach the PRKS port from that address
  could spread sign-in attempts over invented addresses, so nothing else may
  reach it.

Caddy forwards the browser's `Host` header unchanged, and overwrites any
`X-Forwarded-For` a client sends (it trusts no upstream proxy by default), so
no further Caddy settings are needed.

### Compose example

This override adds a Caddy service on its own network with a fixed address,
and stops publishing the PRKS port on the host. DNS for `prks.example.org` must
point at this machine, and ports 80 and 443 must reach it (Caddy answers the
certificate authority's challenge on them).

<!-- proxy-compose: CI starts this override (scripts/ci/test_proxy_compose.sh) -->
```yaml
# docker-compose.override.yml
services:
  web:
    ports: !reset []
    networks:
      default:
      # Fixed too: web starts first, and would otherwise take Caddy's address.
      edge:
        ipv4_address: 172.31.250.3
    environment:
      PRKS_PUBLIC_ORIGIN: https://prks.example.org
      PRKS_TRUSTED_PROXIES: 172.31.250.2
      # Caddy holds the certificate; web speaks plain HTTP to Caddy only.
      PRKS_TLS_CERT_FILE: ""
      PRKS_TLS_KEY_FILE: ""

  caddy:
    image: caddy:2.11.9@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    networks:
      edge:
        ipv4_address: 172.31.250.2
    depends_on:
      - web

networks:
  edge:
    ipam:
      config:
        - subnet: 172.31.250.0/29

volumes:
  caddy_data:
  caddy_config:
```

<!-- proxy-caddyfile: CI serves PRKS through this file (scripts/ci/test_proxy_compose.sh) -->
```caddyfile
# Caddyfile
{
	# Plain HTTP is redirected for pages only (see "Redirects").
	auto_https disable_redirects
}

# PRKS's security headers, with a stricter CSP, for the answers Caddy writes itself.
(refusal_headers) {
	header {
		Content-Security-Policy "default-src 'none'; frame-ancestors 'none'; sandbox"
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
		Referrer-Policy no-referrer
		Cross-Origin-Resource-Policy same-origin
	}
}

prks.example.org {
	header Strict-Transport-Security "max-age=31536000; includeSubDomains"
	reverse_proxy web:8080
	# Also keeps the request, with its query string, out of Caddy's error log.
	handle_errors {
		import refusal_headers
		respond {err.status_code}
	}
}

http://prks.example.org {
	import refusal_headers
	@page {
		not path /api /api/*
		method GET HEAD
	}
	# handle blocks are exclusive; bare redir would run before respond.
	handle @page {
		redir https://{host}{uri} 308
	}
	handle {
		respond 403
	}
}
```

Caddy does not send HSTS by itself, so the `Strict-Transport-Security` line is
required. PRKS sends its other security headers on every answer it writes.
Caddy writes some answers itself: the redirect and the `403` over plain HTTP,
and a `502` while PRKS is unreachable. `refusal_headers` gives those the same
headers, with a policy that lets them load and run nothing.

Go's HTTP server, inside Caddy, answers a request it cannot parse (a malformed
head, two `Content-Length` values, an unknown `Transfer-Encoding`) before
any Caddy configuration runs. That `400` or `501` is plain text with a fixed
message, carries no security header and no HSTS, and closes the connection.
This is accepted exception E20 in `docs/asvs-verification.md`.

`ports: !reset []` needs Docker Compose 2.24 or later. Keep the `caddy_data`
volume: it holds Caddy's certificates and account key. The `edge` subnet is an
example; choose one that is free on the host, and keep
`PRKS_TRUSTED_PROXIES` equal to Caddy's address on it.

**With Docker Compose, run Caddy in Compose as above, not on the host.**
`PRKS_TRUSTED_PROXIES` must match the address PRKS sees as the connection's
peer, and through a published port that is not the host's `127.0.0.1`: Docker
forwards the connection, so `web` sees the bridge network's gateway (such as
`172.18.0.1`). That gateway is not Caddy's own address; trusting it would also
trust anything else Docker forwards through it, and trusting `127.0.0.1`
instead matches nothing, so every sign-in would count against one shared
address and users could throttle each other. The dedicated `edge` network gives
Caddy an address that is its alone.

Caddy on the host works for a **direct run** of PRKS (no Docker): run
`python prks_app.py --host 127.0.0.1`, point `reverse_proxy` at
`127.0.0.1:8080`, and set `PRKS_PUBLIC_ORIGIN` and `PRKS_TRUSTED_PROXIES=127.0.0.1`. PRKS then sees
Caddy's connections from `127.0.0.1`, and believes Caddy's `X-Forwarded-For`
(`tests/pg/test_http_admission.py`, `ProxyTests`, checks exactly this
topology). Every local process can also reach the port as a trusted proxy, so
use this only on a machine you alone control.

Do not combine the two: with Caddy in front, set `PRKS_TLS_CERT_FILE` and
`PRKS_TLS_KEY_FILE` to empty (Compose) or leave them unset (direct run).

## Host name and HSTS

PRKS MUST have a host name of its own, such as `prks.example.org`. It serves
from the root of that name and has no sub-path mode. Do not route other
paths of the same name to another application: a page there runs as PRKS's
origin and can use the signed-in session.

PRKS sends `includeSubDomains`, and the Caddy example does too. A browser
that has seen it refuses plain HTTP for every name below the PRKS host name
for a year, so every such name MUST serve HTTPS. A name that only serves
plain HTTP must not sit below the PRKS host name.

## Redirects

Only a page load (`GET` or `HEAD` outside `/api/`) is redirected from plain
HTTP to HTTPS. Every other request over plain HTTP, an API request or a
`POST` such as a CSP report, is refused (`403`), not redirected: a redirect
would hide a client that sends its session or its data in the clear. The
Caddy example turns off Caddy's automatic redirect of every path
(`auto_https disable_redirects`) and adds the `http://` site that redirects
page loads and refuses the rest. PRKS's own TLS does not listen on plain HTTP, so
it redirects nothing.

## Access logs

Search terms and the address of a remote image travel in the query string
(`GET /api/search?q=`, `GET /api/remote-images?url=`). PRKS logs routes as
templates without the query string. A proxy access log MUST NOT keep the
query string or a raw path: a path holds record ids, and an unknown path is
whatever the client sent. The Caddy example writes no access log, because it
has no `log` directive, and its `handle_errors` keeps failed requests out of
Caddy's error log. Caddy cannot map a path to a PRKS route template, so to
keep an access log, add this `log` directive to the `prks.example.org` site.
It drops the logged URI and headers (a `Referer` from another page can carry a
query too). PRKS's own log keeps the route template.

<!-- proxy-access-log: CI adds this to the HTTPS site (scripts/ci/test_proxy_compose.sh) -->
```caddyfile
	log {
		format filter {
			request>uri delete
			request>headers delete
			resp_headers delete
		}
	}
```

## Browser features

PRKS relies on these browser features. Every current release of Chrome,
Edge, Firefox and Safari has all of them. A browser that blocks one, by a
setting, a policy or a private mode, gets the behaviour in the last column.

| Feature | What PRKS uses it for | Without it |
| --- | --- | --- |
| Secure context (HTTPS, or `localhost`) | Service worker, passkeys and `Secure` cookies | Password sign-in is refused beyond loopback ("HTTPS is required beyond loopback" in `docs/login-security.md`), so only a page on loopback works without HTTPS. A lasting **Address not secure** notice shows in the top bar when the browser does not trust the address, for example a name from `PRKS_TRUSTED_HOSTS` that points to this computer over plain HTTP. The browser then has no service worker, no passkeys and no Web Crypto: the Library can be read, but changes fail. On the computer that runs PRKS, open `http://localhost` with the same port. On other devices, open the HTTPS address |
| `Strict-Transport-Security` | The browser refuses plain HTTP to the PRKS host for a year ([Host name and HSTS](#host-name-and-hsts)) | The first visit by plain HTTP can be intercepted. Use an `https://` address |
| `Content-Security-Policy` with `frame-ancestors` and `sandbox` | Blocks injected scripts, framing and active content in served files | PRKS works, without this protection. `X-Frame-Options: DENY` still blocks framing |
| `SameSite=Strict` cookies | No session cookie on a request from another site | PRKS still refuses every change whose `Origin` or `Sec-Fetch-Site` is not PRKS's own |
| `__Host-` cookie prefix | The browser keeps the cookie to this host, `Secure`, path `/` | The cookie stays `Secure`, path `/` and without `Domain`; only the browser's own guarantee is lost |
| `HttpOnly` cookies | Page script cannot read the session or sign-in cookie | A script that runs in the PRKS page can read the session cookie and use it from another place. The CSP still blocks injected scripts |
| `X-Content-Type-Options: nosniff` | The browser uses the `Content-Type` PRKS sends and never guesses one from the bytes | A served file can be read as another type, for example as a script or a style sheet. Every answer still names its exact type and `charset`, and served files keep their `sandbox` policy and `attachment` |
| `Referrer-Policy: no-referrer` | No PRKS address leaves in `Referer` when a link opens another site | The browser's default applies. Current browsers send only the PRKS origin to another site; an older default sends the whole address, with any search terms in it (E9 in `docs/asvs-verification.md`) |
| `Origin` header | Proves that a change comes from the PRKS page | A change is still accepted with `Sec-Fetch-Site: same-origin`. Without both headers every change is refused |
| Fetch Metadata (`Sec-Fetch-Site`) | Refuses a change from another site even with a matching `Origin`. A remote image or a portrait that is not saved yet is fetched only for the PRKS page or a typed address (`same-origin` or `none`) | A change is still accepted with a matching `Origin`. A remote image or a portrait that is not saved yet is not fetched (`404`), even with a matching `Origin`; saved copies still show |
| `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy` | Isolates the PRKS window and keeps other sites from loading its answers | PRKS works, without this isolation |
| WebAuthn (passkeys) | Second sign-in step of every account | A passkey cannot be added or used. Sign in with a recovery code; an account without a passkey cannot sign in |
| Service worker | Opening PRKS, its PDFs and figures while the server is unreachable | A lasting **Opens online only** notice shows in the top bar. PRKS cannot open while the server is unreachable, and figures are not kept for offline use. A PDF that an open page saves itself (an annotation save or a replaced file) still goes to the page's PDF cache, and offline annotation of that PDF uses it (`docs/local-first-sync.md`). Nothing else depends on the service worker
| IndexedDB | Changes kept on this device before they reach the server, the offline cache, editor recovery drafts, named workspaces | A lasting **Edits cannot be saved** notice shows in the top bar. The Library can be read, but every edit that PRKS keeps on this device first (`docs/local-first-sync.md`) fails. Named workspaces cannot be listed, opened or saved; they are still in the browser and show again when it allows IndexedDB. The current layout still saves itself, in `localStorage`, unless the browser denies that too; then the layout and display preferences return to their defaults on each load, and reading still works |

PRKS checks the secure context, the service worker and IndexedDB when the page
loads. A page that is not secure shows only **Address not secure** for the
first two. A browser that has the service worker API but denies access to it,
refuses the registration, or fails the first install, counts as without it. A
failed update keeps the active worker, so it shows no notice. A browser whose
IndexedDB refuses to open a database, or denies access to it, counts as
without IndexedDB. The notices stay until the page loads again; they never
block reading. A narrow window shows only the icon of each notice. A tap, a
click or the keyboard on the notices opens their full sentences, and Settings
→ Diagnostics shows the same sentences. The offline cache is one IndexedDB
database. When only that database fails to open, IndexedDB still works: no
notice shows, changes still wait on the device, and Diagnostics says only that
the offline cache is unavailable.