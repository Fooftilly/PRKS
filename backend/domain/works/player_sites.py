"""The video sites of a Library: the ones its Owner added, and the known ones it switched off (#2367).

PRKS learns a site from one address. It reads the page there, asks the site
for its player (oEmbed, found through the page, or the player the page names
in ``twitter:player`` or ``og:video``) and takes only the address of the frame
from the answer. The part both addresses share names the video, so the two
addresses become forms (``/w/{id}``), and later videos of the site need no
question. No HTML of a site is stored or shown.

A video of an added site stays a plain address on its Work. Whether it plays
is decided when it is opened (``frontend-app/src/domain/player-sites.ts``), so
removing a site turns its videos into links and changes no Work.

:func:`frame_page` is the only page that loads such a player: a document of
its own, whose ``frame-src`` names one host (``backend.web.dispatch``). It is
built for each request, so a change by the Owner needs no restart.

Reads need ``READ_LIBRARY``; every change is Library administration.
"""

from __future__ import annotations

import base64
import hashlib
import html
import json
import re
import uuid
from dataclasses import dataclass
from html.parser import HTMLParser
from typing import cast, LiteralString, Optional
from urllib.parse import parse_qsl, SplitResult, urljoin, urlsplit

from backend.db.database import Database
from backend.domain.identity.authorization import Capability
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.works.video_details import VideoDetails, from_oembed
from backend.domain.works.video_sites import is_player_host, PLAYER_PROVIDERS
from backend.runtime import outbound, security_events
from backend.runtime.security_events import Event, Outcome
from backend.runtime.socket_deadline import certificate_refused

MAX_SITES = 50
#: Pages, oEmbed answers and players of a site the Owner named, so no host list.
PAGES = outbound.Service("Player sites", timeout_seconds=6, max_answer_bytes=1024 * 1024, concurrency=4,
                         accept="text/html, application/json;q=0.9, */*;q=0.1", user_agent="PRKS/1.0 (player lookup)")
_HTML = ("text/html", "application/xhtml+xml")
_JSON = ("application/json", "application/json+oembed", "text/json")

_ID = r"(?!\.{1,2}\Z)[A-Za-z0-9_.~-]{1,200}"
_VIDEO_ID_RE = re.compile(_ID)
_SITE_ID_RE = re.compile(r"site-[0-9a-f]{32}")
_PEERTUBE_PLAYER = re.compile(r"/videos/embed/[A-Za-z0-9-]+")
_PEERTUBE_PAGE = re.compile(r"/(?:w|videos/watch)/[A-Za-z0-9-]+")
_PEERTUBE_FORMS = ("/w/{id}", "/videos/watch/{id}")
#: PeerTube writes the UUID of a video in this base 58 in its short addresses.
_SHORT_UUID = "123456789abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ"
_SHORT_UUID_RE = re.compile(f"[{_SHORT_UUID}]{{22}}")


class SiteRefused(Exception):
    """The address gives no player PRKS can use; ``code`` says why."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Learned:
    """What one address told about its site; ``player`` is the player of that very address."""

    page_host: str
    page_form: str
    player_form: str
    player: str
    #: The host as the Owner wrote it when PRKS may ask it in a private network, else ''.
    own_host: str = ""

    @property
    def player_host(self) -> str:
        return outbound.site_host(self.player)


# --- reading a site ----------------------------------------------------------------------


class _Names(HTMLParser):
    """The addresses a page gives for its player, and the frames of an oEmbed answer. Nothing is kept as HTML."""

    def __init__(self) -> None:
        super().__init__()
        self.oembed = ""
        self.meta: dict[str, str] = {}
        self.frame = ""

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        given = {name: value or "" for name, value in attrs}
        if tag == "link" and "json+oembed" in given.get("type", "").lower():
            self.oembed = self.oembed or given.get("href", "")
        elif tag == "meta":
            self.meta.setdefault((given.get("property") or given.get("name", "")).lower(), given.get("content", ""))
        elif tag == "iframe":
            self.frame = self.frame or given.get("src", "")

    handle_startendtag = handle_starttag


def _names(text: str) -> _Names:
    names = _Names()
    names.feed(text)
    return names


def _visit(url: str, own_network: str, types: tuple[str, ...]) -> outbound.Visit:
    try:
        return outbound.visit(PAGES, url, types=types, own_network=own_network)
    except outbound.NotPublic:
        raise SiteRefused("PLAYER_SITE_PRIVATE") from None
    except OSError as error:
        if certificate_refused(error):
            security_events.record(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="player_site_tls")
        raise SiteRefused("PLAYER_SITE_UNREACHABLE") from None


def _oembed(page: outbound.Visit, names: _Names, own_network: str) -> dict[str, object]:
    if not names.oembed:
        return {}
    try:
        answer = _visit(urljoin(page.url, names.oembed), own_network, _JSON)
        data = json.loads(answer.body.decode("utf-8", errors="replace"))
    except (SiteRefused, ValueError, RecursionError):
        return {}
    return cast("dict[str, object]", data) if isinstance(data, dict) else {}


def _player_address(page: outbound.Visit, names: _Names, oembed: dict[str, object]) -> str:
    """The https address of the player the site names; else :class:`SiteRefused`."""
    markup = oembed.get("html")
    found = [_names(markup).frame] if isinstance(markup, str) else []
    found.append(names.meta.get("twitter:player", ""))
    if names.meta.get("og:video:type", "").lower().startswith("text/html"):
        found += [names.meta.get(name, "") for name in ("og:video:secure_url", "og:video:url", "og:video")]
    for address in found:
        try:
            if address.strip():
                return outbound.site_url(urljoin(page.url, address.strip()))
        except ValueError:
            continue
    raise SiteRefused("PLAYER_SITE_NO_PLAYER")


def frame_allowed(visit: outbound.Visit, origin: str) -> bool:
    """Whether a browser shows this answer in a frame of ``origin``: ``frame-ancestors``, else ``X-Frame-Options``."""
    policies = [directive.split()[1:] for value in visit.headers.get_all("Content-Security-Policy", [])
                for policy in value.split(",") for directive in policy.split(";")
                if directive.split()[:1] and directive.split()[0].lower() == "frame-ancestors"]
    if policies:
        return all(any(_source_matches(source.lower(), visit.url, origin) for source in policy) for policy in policies)
    return not {value.strip().lower() for line in visit.headers.get_all("X-Frame-Options", [])
                for value in line.split(",")} & {"deny", "sameorigin"}


def _source_matches(source: str, site: str, origin: str) -> bool:
    ours = urlsplit(origin)
    if source == "*" or source == f"{ours.scheme}:" or (source == "http:" and ours.scheme == "https"):
        return True
    if source.startswith("'") or source.endswith(":"):
        return False
    any_port = source.endswith(":*")
    source = source.removesuffix(":*")
    try:
        named = urlsplit(source if "://" in source else f"{urlsplit(site).scheme}://{source}")
        port, our_port = named.port, ours.port
    except ValueError:
        return False
    default = {"https": 443, "http": 80}
    host, our_host = named.hostname or "", ours.hostname or ""
    return (named.scheme == ours.scheme or (named.scheme == "http" and ours.scheme == "https")) \
        and (our_host.endswith(host[1:]) if host.startswith("*.") else our_host == host) \
        and (any_port or (port or default.get(ours.scheme)) == (our_port or default.get(ours.scheme)))


# --- forms -------------------------------------------------------------------------------


def learn_forms(page: str, player: str) -> Optional[tuple[str, str]]:
    """The forms of a page's address and its player's, or None when they share no name of the video."""
    at, frame = urlsplit(page), urlsplit(player)
    # An option that went from the page to the player, such as a language, is of this address and not of the site.
    given = parse_qsl(at.query)
    rest = "&".join(part for part in frame.query.split("&") if not any(pair in given for pair in parse_qsl(part)))
    return _forms(at, [], frame) if rest == frame.query else \
        _forms(at, parse_qsl(frame.query), frame._replace(query=rest)) or _forms(at, [], frame)


def _forms(at: SplitResult, options: list[tuple[str, str]], frame: SplitResult) -> Optional[tuple[str, str]]:
    player = frame.geturl()
    if _PEERTUBE_PLAYER.fullmatch(frame.path) and _PEERTUBE_PAGE.fullmatch(at.path.rstrip("/")):
        return _PEERTUBE_FORMS[0], f"https://{frame.hostname}/videos/embed/{{id}}"
    segments = [part for part in at.path.split("/") if part]
    query = [pair for pair in parse_qsl(at.query) if pair not in options]
    in_frame = {part for part in frame.path.split("/") if part} | {value for _name, value in parse_qsl(frame.query)}
    named = [part for index, part in enumerate(segments) if index == len(segments) - 1 or any(map(str.isdigit, part))]
    shared = [part for part in [value for _name, value in query] + named
              if part in in_frame and _VIDEO_ID_RE.fullmatch(part)]
    if len(set(shared)) != 1:
        return None
    video = shared[0]
    name = next((name for name, value in query if value == video), None)
    if name is not None:
        if not re.fullmatch(r"[A-Za-z0-9_.~-]{1,100}", name):
            return None
        page_form = f"/{'/'.join(segments)}?{name}={{id}}"
    else:
        where = len(segments) - 1 - segments[::-1].index(video)
        # The first part says what kind of page it is; a title or a category between them changes.
        page_form = "/" + "/".join("{id}" if index == where else part if index == 0 else "*"
                                   for index, part in enumerate(segments))
    whole = re.compile(r"(?<=[/=])" + re.escape(video) + r"(?=[/?&]|\Z)")
    origin = f"{frame.scheme}://{frame.netloc}"
    player_form = origin + whole.sub("{id}", player.removeprefix(origin))
    return (page_form, player_form) if "{id}" in player_form else None


def player_address(player_form: str, video: str, *, autoplay: bool = False) -> Optional[str]:
    """The player of one video of a site, or None for a text that names none."""
    if not _VIDEO_ID_RE.fullmatch(video):
        return None
    address = player_form.replace("{id}", video)
    return address + "?autoplay=1" if autoplay and _is_peertube(player_form) else address


def video_at(url: str, page_form: str) -> str:
    """The video ``url`` names by a form of its site, or ''. The same rule as ``frontend-app/src/domain/player-sites.ts``."""
    at = urlsplit(url)
    path, _mark, option = page_form.partition("?")
    parts, wanted = ([part for part in one.split("/") if part] for one in (at.path, path))
    if len(parts) != len(wanted) or any(want not in ("{id}", "*", part) for want, part in zip(wanted, parts)):
        return ""
    if option:
        name = option.partition("=")[0]
        video = next((value for given, value in parse_qsl(at.query) if given == name), "")
    else:
        video = parts[wanted.index("{id}")]
    return video if _VIDEO_ID_RE.fullmatch(video) else ""


def _page_forms(page_form: str, player_form: str) -> tuple[str, ...]:
    return _PEERTUBE_FORMS if page_form in _PEERTUBE_FORMS and _is_peertube(player_form) else (page_form,)


def _is_peertube(player_form: str) -> bool:
    return urlsplit(player_form).path == "/videos/embed/{id}"


def _one_name(video: str, player_form: str) -> str:
    """The one name of a video that its site writes in two ways: PeerTube as a UUID and as the same UUID in short."""
    if not _is_peertube(player_form):
        return video
    try:
        if _SHORT_UUID_RE.fullmatch(video):
            number = 0
            for sign in video:
                number = number * len(_SHORT_UUID) + _SHORT_UUID.index(sign)
            return str(uuid.UUID(int=number))
        return str(uuid.UUID(video))
    except ValueError:
        return video


def _names_of(url: str, host: str, forms: list[tuple[str, str]]) -> set[tuple[str, str]]:
    """Each video of ``host`` that ``url`` names by one of ``forms`` (page, player)."""
    try:
        at = urlsplit(url.strip())
        if at.scheme not in ("http", "https") or at.netloc.lower().removeprefix("www.") != host:
            return set()
    except ValueError:
        return set()
    return {(player, _one_name(video, player)) for page, player in forms
            for form in _page_forms(page, player) if (video := video_at(url.strip(), form))}


def learn(url: str, *, own_network: bool, origin: str) -> Learned:
    """Ask the site of ``url`` for its player; :class:`SiteRefused` when it gives none PRKS (at ``origin``) can show."""
    try:
        address = outbound.site_url(url.strip())
    except ValueError:
        raise SiteRefused("PLAYER_SITE_ADDRESS") from None
    host = outbound.site_host(address)
    if is_player_host(host):
        raise SiteRefused("PLAYER_SITE_KNOWN")
    private = host if own_network else ""
    page = _visit(address, private, _HTML)
    if page.status != 200:
        raise SiteRefused("PLAYER_SITE_UNREACHABLE")
    names = _names(page.body.decode("utf-8", errors="replace"))
    player = _player_address(page, names, _oembed(page, names, private))
    ours = urlsplit(origin).hostname

    def forms_of(player: str) -> tuple[str, str]:
        if ours in (host, urlsplit(player).hostname):
            raise SiteRefused("PLAYER_SITE_ADDRESS")
        forms = learn_forms(address, player)
        if forms is None:
            # A short link names no video; the page it leads to does.
            if page.url != address and learn_forms(page.url, player):
                raise SiteRefused("PLAYER_SITE_SHORT_LINK")
            raise SiteRefused("PLAYER_SITE_NO_PLAYER")
        return forms

    forms = forms_of(player)
    try:
        shown = _visit(player, private, ())
        # The frame may load one host, so a player that moves to another one is learned there.
        if outbound.site_host(shown.url) != outbound.site_host(player):
            player = shown.url
            forms = forms_of(player)
        if not frame_allowed(shown, origin):
            raise SiteRefused("PLAYER_SITE_FORBIDS")
    except SiteRefused as refused:
        # A player that does not answer PRKS can still answer a browser: the test shows it.
        if refused.code != "PLAYER_SITE_UNREACHABLE":
            raise
    return Learned(host.removeprefix("www."), forms[0], forms[1], player, private)


# --- the frame ---------------------------------------------------------------------------

_FRAME_STYLE = "html,body{height:100%;margin:0;background:#000}iframe{display:block;width:100%;height:100%;border:0}"
_FRAME_STYLE_HASH = base64.b64encode(hashlib.sha256(_FRAME_STYLE.encode()).digest()).decode()
#: The sandbox has no top navigation. The player keeps its own origin, which is never PRKS's (:func:`learn`).
_FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-presentation allow-popups allow-popups-to-escape-sandbox"


@dataclass(frozen=True)
class FramePage:
    body: bytes
    policy: str


def frame_page(player: str) -> FramePage:
    """The document that holds one player, and its content security policy. ``ValueError`` for no address of a site."""
    player = outbound.site_url(player)
    body = (
        '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Player</title>'
        f"<style>{_FRAME_STYLE}</style></head><body>"
        f'<iframe src="{html.escape(player)}" title="Player" sandbox="{_FRAME_SANDBOX}" '
        'referrerpolicy="strict-origin-when-cross-origin" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" '
        "allowfullscreen></iframe></body></html>"
    )
    policy = "; ".join((
        "default-src 'none'", f"style-src 'sha256-{_FRAME_STYLE_HASH}'", f"frame-src https://{outbound.site_host(player)}",
        "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'"))
    return FramePage(body.encode("utf-8"), policy)


# --- the Library's sites -----------------------------------------------------------------

_LIST_SQL: LiteralString = """
SELECT id, page_host, page_form, player_form, own_host, enabled FROM prks.player_sites
WHERE library_id = %(library_id)s ORDER BY page_host COLLATE "C", page_form COLLATE "C"
"""
_OFF_SQL: LiteralString = """
SELECT provider FROM prks.player_sites_off WHERE library_id = %(library_id)s ORDER BY provider COLLATE "C"
"""
_GET_SQL: LiteralString = """
SELECT player_form FROM prks.player_sites WHERE library_id = %(library_id)s AND id = %(id)s AND enabled
"""
_BY_HOST_SQL: LiteralString = """
SELECT page_form, player_form, own_host FROM prks.player_sites
WHERE library_id = %(library_id)s AND page_host = %(page_host)s AND enabled
"""
_FORMS_SQL: LiteralString = """
SELECT page_form, player_form FROM prks.player_sites WHERE library_id = %(library_id)s AND page_host = %(page_host)s
"""
_LINKS_SQL: LiteralString = """
SELECT work_id, url FROM prks.manifestations
WHERE library_id = %(library_id)s AND strpos(lower(url), %(page_host)s) > 0
"""
# Serializes additions to one Library, so two at once cannot pass the limit together.
_LOCK_SQL: LiteralString = """
SELECT pg_advisory_xact_lock(hashtextextended('prks.player_sites:' || %(library_id)s, 0))
"""
_COUNT_SQL: LiteralString = """
SELECT count(*) AS n FROM prks.player_sites
WHERE library_id = %(library_id)s AND NOT (page_host = %(page_host)s AND page_form = %(page_form)s)
"""
_ADD_SQL: LiteralString = """
INSERT INTO prks.player_sites (library_id, id, page_host, page_form, player_form, own_host)
VALUES (%(library_id)s, %(id)s, %(page_host)s, %(page_form)s, %(player_form)s, %(own_host)s)
ON CONFLICT (library_id, page_host, page_form)
DO UPDATE SET player_form = excluded.player_form, own_host = excluded.own_host, enabled = true, updated_at = now()
RETURNING id
"""
_ENABLE_SQL: LiteralString = """
UPDATE prks.player_sites SET enabled = %(enabled)s, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(id)s RETURNING id
"""
_REMOVE_SQL: LiteralString = """
DELETE FROM prks.player_sites WHERE library_id = %(library_id)s AND id = %(id)s RETURNING id
"""
_SWITCH_OFF_SQL: LiteralString = """
INSERT INTO prks.player_sites_off (library_id, provider) VALUES (%(library_id)s, %(provider)s)
ON CONFLICT (library_id, provider) DO NOTHING
"""
_SWITCH_ON_SQL: LiteralString = """
DELETE FROM prks.player_sites_off WHERE library_id = %(library_id)s AND provider = %(provider)s
"""


def listed(db: Database, ctx: RequestContext) -> dict[str, object]:
    def read(scope: LibraryScope) -> dict[str, object]:
        off = [str(row["provider"]) for row in scope.execute(_OFF_SQL).fetchall()]
        return {"off": [provider for provider in off if provider in PLAYER_PROVIDERS], "added": [{
            "id": str(row["id"]), "host": str(row["page_host"]),
            "player_host": str(urlsplit(str(row["player_form"])).hostname),
            "page_forms": list(_page_forms(str(row["page_form"]), str(row["player_form"]))),
            "peertube": _is_peertube(str(row["player_form"])),
            "own_network": bool(row["own_host"]), "enabled": bool(row["enabled"]),
        } for row in scope.execute(_LIST_SQL).fetchall()]}
    return library_query(db, ctx, read)


def _changed(ctx: RequestContext, reason: str, target: str) -> None:
    security_events.record(Event.CONFIG_CHANGE, Outcome.SUCCESS, reason=reason, actor=ctx.user_id, target=target,
                           library=ctx.library_id)


def added(db: Database, ctx: RequestContext, site: Learned) -> str:
    """Allow a site; its id. The same site again is the same row."""
    row = {"page_host": site.page_host, "page_form": site.page_form, "player_form": site.player_form,
           "own_host": site.own_host, "id": "site-" + uuid.uuid4().hex}

    def add(scope: LibraryScope) -> str:
        scope.execute(_LOCK_SQL)
        held = scope.execute(_COUNT_SQL, {"page_host": site.page_host, "page_form": site.page_form}).fetchone()
        if held is not None and int(held["n"]) >= MAX_SITES:
            raise SiteRefused("PLAYER_SITE_LIMIT")
        stored = scope.execute(_ADD_SQL, row).fetchone()
        assert stored is not None
        return str(stored["id"])

    site_id = library_command(db, ctx, Capability.ADMIN_LIBRARY, add)
    _changed(ctx, "player_site_allowed", site_id)
    return site_id


def switched(db: Database, ctx: RequestContext, site_id: str, enabled: bool) -> bool:
    """Switch a known or an added site on or off; False for no such site."""
    def switch(scope: LibraryScope) -> bool:
        if site_id in PLAYER_PROVIDERS:
            scope.execute(_SWITCH_ON_SQL if enabled else _SWITCH_OFF_SQL, {"provider": site_id})
            return True
        return bool(_SITE_ID_RE.fullmatch(site_id)) \
            and scope.execute(_ENABLE_SQL, {"id": site_id, "enabled": enabled}).fetchone() is not None

    found = library_command(db, ctx, Capability.ADMIN_LIBRARY, switch)
    if found:
        _changed(ctx, "player_site_on" if enabled else "player_site_off", site_id)
    return found


def removed(db: Database, ctx: RequestContext, site_id: str) -> bool:
    found = library_command(db, ctx, Capability.ADMIN_LIBRARY, lambda scope: bool(_SITE_ID_RE.fullmatch(site_id))
                            and scope.execute(_REMOVE_SQL, {"id": site_id}).fetchone() is not None)
    if found:
        _changed(ctx, "player_site_removed", site_id)
    return found


def frame(db: Database, ctx: RequestContext, site_id: str, video: str, *, autoplay: bool) -> Optional[FramePage]:
    """The frame of one video on an allowed site, or None when the site is not allowed or the text names no video."""
    if not _SITE_ID_RE.fullmatch(site_id):
        return None
    row = library_query(db, ctx, lambda scope: scope.execute(_GET_SQL, {"id": site_id}).fetchone())
    address = player_address(str(row["player_form"]), video, autoplay=autoplay) if row is not None else None
    return frame_page(address) if address is not None else None


def holding(scope: LibraryScope, url: str) -> list[str]:
    """The Works whose link is the video at ``url``, in any address of its site. A site that is off still names its videos."""
    try:
        host = urlsplit(url.strip()).netloc.lower().removeprefix("www.")
    except ValueError:
        return []
    forms = [(str(row["page_form"]), str(row["player_form"])) for row in scope.execute(_FORMS_SQL, {"page_host": host})]
    asked = _names_of(url, host, forms)
    if not asked:
        return []
    return [str(row["work_id"]) for row in scope.execute(_LINKS_SQL, {"page_host": host})
            if asked & _names_of(str(row["url"]), host, forms)]


def details(db: Database, ctx: RequestContext, url: str) -> Optional[VideoDetails]:
    """What an allowed site says about the video at ``url``; :class:`SiteRefused` for any other address."""
    try:
        address = outbound.site_url(url.strip())
        host = outbound.site_host(address)
    except ValueError:
        raise SiteRefused("VIDEO_URL_INVALID") from None
    rows = library_query(db, ctx, lambda scope: scope.execute(
        _BY_HOST_SQL, {"page_host": host.removeprefix("www.")}).fetchall())
    named = [row for row in rows if any(video_at(address, form)
                                        for form in _page_forms(str(row["page_form"]), str(row["player_form"])))]
    if not named:
        raise SiteRefused("VIDEO_URL_INVALID")
    own_network = host if any(str(row["own_host"]) == host for row in named) else ""
    try:
        page = _visit(address, own_network, _HTML)
    except SiteRefused:
        return None
    if page.status != 200:
        return None
    names = _names(page.body.decode("utf-8", errors="replace"))
    told = from_oembed(_oembed(page, names, own_network))
    title = (told.title if told else "") or names.meta.get("og:title", "").strip()
    return VideoDetails(title, told.author if told else "", told.picture_url if told else "",
                        told.seconds if told else None) if title else None
