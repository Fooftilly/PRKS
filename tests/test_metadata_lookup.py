"""DOI and ISBN lookup against recorded answers (``backend.domain.works.lookup``).

The answers in ``tests/fixtures/metadata_lookup/`` were recorded from
Crossref's REST API and Open Library's Books API (reference lists and long
subject lists trimmed). No test sends a request: each passes its own
``fetch_url`` or replaces :func:`lookup.fetch`.
"""

from __future__ import annotations

import ast
import http.client
import io
import json
import socket
import threading
import time
import unittest
import urllib.error
from pathlib import Path
from typing import Any, Optional
from unittest import mock

from backend.domain.works import lookup
from backend.domain.works.csl_format import format_csl
from tests.english_messages import english_messages

_ROOT = Path(__file__).resolve().parents[1]
_FIXTURES = _ROOT / "tests" / "fixtures" / "metadata_lookup"


class Recorded:
    """A ``fetch_url`` that answers one recorded file and remembers every URL asked."""

    def __init__(self, name: Optional[str]) -> None:
        self.body = None if name is None else (_FIXTURES / name).read_bytes()
        self.urls: list[str] = []

    def __call__(self, url: str) -> Optional[bytes]:
        self.urls.append(url)
        return self.body


class LookupTests(unittest.TestCase):
    def test_a_doi_is_one_crossref_request(self) -> None:
        fetch = Recorded("crossref_journal_article.json")
        found = lookup.lookup("doi", " https://doi.org/10.1038/NPHYS1170 ", fetch)
        self.assertEqual(fetch.urls, ["https://api.crossref.org/works/10.1038%2FNPHYS1170"])
        self.assertEqual(found, {
            "kind": "doi",
            "service": {"name": "Crossref", "host": "api.crossref.org"},
            "fields": {"title": "Measured measurement", "doc_type": "article", "author_text": "Aspelmeyer, Markus",
                       "journal": "Nature Physics", "publisher": "Springer Science and Business Media LLC",
                       "volume": "5", "issue": "1", "pages": "11-12", "year": "2009-01"},
        })

    def test_a_crossref_book(self) -> None:
        found = lookup.lookup("doi", "10.1007/b98673", Recorded("crossref_book.json"))
        self.assertEqual(found["fields"], {
            "title": "Quantum State Estimation", "doc_type": "book", "journal": "Lecture Notes in Physics",
            "publisher": "Springer Berlin Heidelberg", "location": "Berlin, Heidelberg", "isbn": "9783540223290",
            "year": "2004"})

    def test_an_isbn_is_one_open_library_request(self) -> None:
        fetch = Recorded("openlibrary_book.json")
        found = lookup.lookup("isbn", "0-14-032872-6", fetch)
        self.assertEqual(fetch.urls, ["https://openlibrary.org/api/books?format=json&jscmd=data"
                                      "&bibkeys=ISBN:9780140328721"])
        self.assertEqual(found, {
            "kind": "isbn",
            "service": {"name": "Open Library", "host": "openlibrary.org"},
            "fields": {"title": "Fantastic Mr. Fox", "doc_type": "book", "author_text": "Roald Dahl",
                       "publisher": "Puffin", "year": "1988"},
        })

    def test_crossref_dates_authors_and_abstract(self) -> None:
        answer = (b'{"message": {"title": ["T"], "subtitle": ["S"], "type": "book-chapter",'
                  b' "author": [{"family": "Doe", "given": "Jane"}, {"name": "A Group"}],'
                  b' "issued": {"date-parts": [[2020, 2, 30]]},'
                  b' "abstract": "<jats:p>One &amp; <jats:italic>two</jats:italic></jats:p>"}}')
        fields = lookup.lookup("doi", "10.1/x", lambda url: answer)["fields"]
        self.assertEqual(fields, {"title": "T: S", "doc_type": "incollection", "author_text": "Doe, Jane; A Group,",
                                  "abstract": "One & two", "year": "2020-02"})
        answer = b'{"message": {"title": ["T"], "issued": {"date-parts": [[2020, 2, 3]]}}}'
        self.assertEqual(lookup.lookup("doi", "10.1/x", lambda url: answer)["fields"]["published_date"], "2020-02-03")

    def test_crossref_titles_are_plain_text(self) -> None:
        answer = (b'{"message": {"title": ["CO<sub>2</sub> &amp; <i>climate</i>"],'
                  b' "subtitle": ["A <b>new</b> &lt;view&gt;"],'
                  b' "container-title": ["J. <i>Chem</i> &amp; Phys."]}}')
        fields = lookup.lookup("doi", "10.1/x", lambda url: answer)["fields"]
        self.assertEqual((fields["title"], fields["journal"]), ("CO2 & climate: A new <view>", "J. Chem & Phys."))

    def test_crossref_names_keep_their_parts(self) -> None:
        # author_text reads "Family, Given" at the first comma and splits names at ";": a name
        # of one part keeps a trailing comma, and a part holding "," or ";" leaves the authors out.
        def authors(*people: dict[str, str]) -> Any:
            answer = json.dumps({"message": {"title": ["T"], "author": list(people)}}).encode()
            fields = lookup.lookup("doi", "10.1/x", lambda url: answer)["fields"]
            return fields.get("author_text"), format_csl("W", fields, [], video=False).get("author")

        self.assertEqual(authors({"family": "van der Waals"}, {"family": "Doe", "given": "Jane"}),
                         ("van der Waals,; Doe, Jane", [{"family": "van der Waals"}, {"family": "Doe", "given": "Jane"}]))
        self.assertEqual(authors({"name": "World Health Organization"}),
                         ("World Health Organization,", [{"family": "World Health Organization"}]))
        self.assertEqual(authors({"family": "Plato"}), ("Plato", [{"family": "Plato"}]))
        for person in ({"family": "Smith, Jones", "given": "Jane"}, {"family": "Doe", "given": "Jane; Ann"},
                       {"family": "R; D Institute"}, {"family": "Doe", "given": "Jane, Ann"}):
            with self.subTest(person=person):
                self.assertEqual(authors(person, {"family": "Doe", "given": "Jane"}), (None, None))

    def test_open_library_names_and_places_keep_their_parts(self) -> None:
        def book(authors: list[str], places: list[str]) -> Any:
            record = {"title": "T", "authors": [{"name": n} for n in authors], "publish_places": [{"name": p} for p in places]}
            answer = json.dumps({"ISBN:9780140328721": record}).encode()
            fields = lookup.lookup("isbn", "0-14-032872-6", lambda url: answer)["fields"]
            return fields.get("author_text"), fields.get("location"), format_csl("W", fields, [], video=False).get("author")

        self.assertEqual(book(["Roald Dahl", "Dahl, Roald"], ["Paris; Texas", "London"]),
                         ("Roald Dahl; Dahl, Roald", "London",
                          [{"family": "Dahl", "given": "Roald"}, {"family": "Dahl", "given": "Roald"}]))
        self.assertEqual(book(["Smith, Jr, John", "Roald Dahl"], []), (None, None, None))
        self.assertEqual(book(["R; D Institute"], []), (None, None, None))

    def test_crossref_month_is_the_year_field(self) -> None:
        for parts, fields, issued in (([2020, 5], {"year": "2020-05"}, [2020, 5]),
                                      ([2020, 5, 7], {"year": "2020", "published_date": "2020-05-07"}, [2020, 5, 7]),
                                      ([2020, 2, 30], {"year": "2020-02"}, [2020, 2]),
                                      ([2020, 13], {"year": "2020"}, [2020]),
                                      ([2020], {"year": "2020"}, [2020])):
            with self.subTest(parts=parts):
                answer = json.dumps({"message": {"title": ["T"], "issued": {"date-parts": [parts]}}}).encode()
                found = lookup.lookup("doi", "10.1/x", lambda url, answer=answer: answer)["fields"]
                self.assertEqual({k: v for k, v in found.items() if k in ("year", "published_date")}, fields)
                self.assertEqual(format_csl("W", found, [], video=False)["issued"], {"date-parts": [issued]})

    def test_nothing_found(self) -> None:
        for kind, value, fetch in (("doi", "10.1000/none", Recorded(None)),
                                   ("isbn", "9798888888889", Recorded("openlibrary_not_found.json")),
                                   ("doi", "10.1/x", lambda url: b'{"message": {"title": []}}')):
            with self.subTest(kind=kind):
                with self.assertRaises(lookup.LookupRefused) as caught:
                    lookup.lookup(kind, value, fetch)
                self.assertEqual((caught.exception.code, caught.exception.http_status), ("LOOKUP_NOT_FOUND", 404))

    def test_an_invalid_identifier_sends_nothing(self) -> None:
        fetch = Recorded("crossref_journal_article.json")
        for kind, value in (("doi", "not a doi"), ("doi", ""), ("isbn", "123"), ("isbn", "0306406152 9780140328721"),
                            ("isbn", "0-306-40615-3"), ("isbn", "978-0-14-032872-2"),
                            ("url", "https://example.org")):
            with self.subTest(kind=kind, value=value):
                with self.assertRaises(lookup.LookupRefused) as caught:
                    lookup.lookup(kind, value, fetch)
                self.assertEqual((caught.exception.code, caught.exception.http_status), ("LOOKUP_INVALID", 400))
        self.assertEqual(fetch.urls, [])

    def test_an_unreachable_or_garbled_service(self) -> None:
        def down(url: str) -> Optional[bytes]:
            raise OSError("no route")

        for fetch in (down, lambda url: b"<html>", lambda url: b"\xff"):
            with self.assertRaises(lookup.LookupRefused) as caught:
                lookup.lookup("doi", "10.1/x", fetch)
            self.assertEqual((caught.exception.code, caught.exception.http_status), ("LOOKUP_UNAVAILABLE", 502))

    def test_a_field_over_its_limit_is_left_out(self) -> None:
        answer = ('{"message": {"title": ["T"], "volume": "%s"}}' % ("9" * 101)).encode()
        self.assertEqual(lookup.lookup("doi", "10.1/x", lambda url: answer)["fields"], {"title": "T", "doc_type": "misc"})


class FetchTests(unittest.TestCase):
    def test_only_the_two_services_over_https(self) -> None:
        for url in ("http://api.crossref.org/works/x", "https://example.org/", "https://api.crossref.org.evil/x",
                    "file:///etc/passwd"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                lookup.fetch(url)

    def test_a_trickling_answer_stops_at_the_deadline(self) -> None:
        # Each byte arrives well inside the per-read timeout, so only a total deadline ends the read.
        listener = socket.create_server(("127.0.0.1", 0))
        address = listener.getsockname()

        def trickle() -> None:
            server, _ = listener.accept()
            try:
                server.recv(65536)
                server.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n")
                for _ in range(40):
                    server.sendall(b" ")
                    time.sleep(0.1)
            except OSError:
                pass
            finally:
                server.close()
                listener.close()

        class Cleartext:
            """A TLS socket in name only: the handshake does nothing."""

            def __init__(self, sock: socket.socket) -> None:
                self._sock = sock

            def __getattr__(self, name: str) -> Any:
                return getattr(self._sock, name)

            def do_handshake(self) -> None:
                pass

        class NoTLS:
            def wrap_socket(self, sock: socket.socket, **kwargs: Any) -> Cleartext:
                return Cleartext(sock)

        class Plain(http.client.HTTPConnection):
            """An HTTPS connection to Crossref that reaches this local server, in plain HTTP."""

            def __init__(self, host: str, *, context: object = None, **kwargs: Any) -> None:
                super().__init__(host, **kwargs)
                self._create_connection = lambda _address, *args, **kw: socket.create_connection(address, *args, **kw)

        thread = threading.Thread(target=trickle, daemon=True)
        thread.start()
        started = time.monotonic()
        with mock.patch.object(lookup, "TIMEOUT_SECONDS", 0.5), \
                mock.patch("http.client.HTTPSConnection", Plain), \
                mock.patch.object(lookup, "_tls_context", NoTLS), \
                mock.patch("urllib.request.getproxies", return_value={}):
            with self.assertRaises(OSError):
                lookup.fetch("https://api.crossref.org/works/10.1%2Fx")
        self.assertLess(time.monotonic() - started, 2)
        thread.join(5)

    def test_through_a_proxy_tls_checks_the_service_host(self) -> None:
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)
        requests: list[bytes] = []

        def proxy() -> None:
            conn, _ = listener.accept()
            with conn:
                requests.append(conn.recv(65536))
                conn.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
                conn.recv(1)

        thread = threading.Thread(target=proxy, daemon=True)
        thread.start()
        server_hostnames: list[str] = []

        def start_tls(_watchdog: object, _context: object, sock: socket.socket, server_hostname: str) -> None:
            server_hostnames.append(server_hostname)
            sock.close()
            raise OSError("no TLS in this test")

        proxy_url = "http://127.0.0.1:%d" % listener.getsockname()[1]
        with mock.patch("urllib.request.getproxies", return_value={"https": proxy_url}), \
                mock.patch("urllib.request.proxy_bypass", return_value=False), \
                mock.patch.object(lookup.SocketDeadlineWatchdog, "start_tls", start_tls):
            with self.assertRaises(OSError):
                lookup.fetch("https://api.crossref.org/works/10.1%2Fx")
        thread.join(5)
        self.assertTrue(requests[0].startswith(b"CONNECT api.crossref.org:443 "))
        self.assertEqual(server_hostnames, ["api.crossref.org"])

    def test_redirects_are_refused(self) -> None:
        handler = lookup._NoRedirect()
        self.assertIsNone(handler.redirect_request(None, None, 302, "Found", {}, "https://elsewhere.example/"))

    def test_status_and_size(self) -> None:
        url = "https://api.crossref.org/works/10.1%2Fx"

        class Answer(io.BytesIO):
            def __enter__(self) -> "Answer":
                return self

        opener = mock.Mock()
        with mock.patch("urllib.request.build_opener", return_value=opener):
            opener.open.side_effect = urllib.error.HTTPError(url, 404, "Not Found", {}, None)  # type: ignore[arg-type]
            self.assertIsNone(lookup.fetch(url))
            opener.open.side_effect = urllib.error.HTTPError(url, 503, "Busy", {}, None)  # type: ignore[arg-type]
            with self.assertRaises(OSError):
                lookup.fetch(url)
            opener.open.side_effect = None
            opener.open.return_value = Answer(b"x" * (lookup.MAX_ANSWER_BYTES + 1))
            with self.assertRaises(OSError):
                lookup.fetch(url)
            opener.open.return_value = Answer(b"{}")
            self.assertEqual(lookup.fetch(url), b"{}")
            broken = Answer(b"")
            broken.read = mock.Mock(side_effect=http.client.IncompleteRead(b"{"))  # type: ignore[method-assign]
            opener.open.return_value = broken
            with self.assertRaises(lookup.LookupRefused) as refused:
                lookup.lookup("doi", "10.1/x")
            self.assertEqual((refused.exception.code, refused.exception.http_status), ("LOOKUP_UNAVAILABLE", 502))
            opener.open.side_effect = http.client.BadStatusLine("HTTP/9")
            with self.assertRaises(OSError):
                lookup.fetch(url)
            self.assertEqual(opener.open.call_args.kwargs["timeout"], lookup.TIMEOUT_SECONDS)


class NoAutomaticLookupTests(unittest.TestCase):
    def test_only_the_lookup_route_looks_up(self) -> None:
        """A lookup is sent only by ``POST /api/works/lookup``, which a person's click sends."""
        callers = []
        for path in (_ROOT / "backend").rglob("*.py"):
            tree = ast.parse(path.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute) and node.attr in ("lookup", "fetch") and \
                        isinstance(node.value, ast.Name) and node.value.id in ("lookup", "metadata_lookup"):
                    callers.append((path.relative_to(_ROOT).as_posix(), node.attr))
        self.assertEqual(sorted(set(callers)), [("backend/api/works.py", "lookup")])

    def test_settings_names_the_services(self) -> None:
        """Settings shows ``LOOKUP_SERVICES``, which names the same services as :data:`lookup.SERVICES`."""
        app = _ROOT / "frontend-app" / "src"
        services = (app / "api" / "metadata-lookup.ts").read_text(encoding="utf-8")
        for kind, service in lookup.SERVICES.items():
            self.assertIn(f"{kind}: {{ name: '{service.name}', host: '{service.host}' }}", services)
        settings = (app / "features" / "settings" / "SettingsExport.vue").read_text(encoding="utf-8")
        messages = english_messages()
        for kind in lookup.SERVICES:
            self.assertIn(f"t('settings.export.lookup.{kind}', LOOKUP_SERVICES.{kind})", settings)
            self.assertIn("{{name}} ({{host}})", messages[f"settings.export.lookup.{kind}"])


if __name__ == "__main__":
    unittest.main()
