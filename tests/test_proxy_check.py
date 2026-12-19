"""The D4 proxy check: its answer parser, header rules and the blocks it runs."""

from __future__ import annotations

import argparse
import contextlib
import io
import os
import re
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Callable, Union
from unittest import mock

from scripts.ci import proxy_check
from scripts.ci.proxy_check import HSTS, PROXY_POLICY, Alert, Answer, Checks, client_offers, parse, proxy_refusal

ROOT = Path(__file__).resolve().parents[1]
GUIDE = ROOT / "docs" / "https.md"
SCRIPT = ROOT / "scripts/ci/test_proxy_compose.sh"
FIXTURE_SECONDS = 5


def checks() -> Checks:
    return Checks(argparse.Namespace(name="prks.example.org", address="127.0.0.1", https_port=443,
                                     http_port=80, ca="ca.pem"))


def answer(*fields: tuple[str, str], status: int = 200) -> Answer:
    return Answer(status, list(fields), b"")


PRKS_FIELDS = (
    ("x-content-type-options", "nosniff"),
    ("x-frame-options", "DENY"),
    ("referrer-policy", "no-referrer"),
    ("cross-origin-resource-policy", "same-origin"),
    ("content-security-policy", "default-src 'self'; frame-ancestors 'none'"),
    ("strict-transport-security", HSTS),
)


REFUSAL = b"HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n400 Bad Request"


class RawReadTests(unittest.TestCase):
    def serve(self, answer: Callable[[socket.socket], None]) -> Checks:
        """A one-connection server that gives up on its own, whatever the client does."""
        server = socket.create_server(("127.0.0.1", 0))
        server.settimeout(FIXTURE_SECONDS)
        self.addCleanup(server.close)

        def run() -> None:
            try:
                conn, _ = server.accept()
                with conn:
                    conn.settimeout(FIXTURE_SECONDS)
                    conn.recv(65536)
                    answer(conn)
            except OSError:
                pass

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        self.addCleanup(thread.join, FIXTURE_SECONDS * 2)
        probe = checks()
        probe.http_port = server.getsockname()[1]
        return probe

    def serve_once(self, *, close: bool) -> Checks:
        release = threading.Event()

        def answer(conn: socket.socket) -> None:
            conn.sendall(REFUSAL)
            if not close:
                release.wait(FIXTURE_SECONDS)

        probe = self.serve(answer)
        self.addCleanup(release.set)  # runs before the join that serve registered
        return probe

    def read_from(self, *, close: bool) -> tuple[bytes, bool]:
        probe = self.serve_once(close=close)
        with mock.patch.object(proxy_check, "TIMEOUT", 0.5):
            return probe.raw(b"GET / HTTP/1.1\r\n\r\n", tls=False)

    def test_a_closed_connection_is_reported_as_closed(self):
        self.assertEqual(self.read_from(close=True), (REFUSAL, True))

    def test_a_read_timeout_is_not_a_close(self):
        self.assertEqual(self.read_from(close=False), (REFUSAL, False))

    def test_an_answer_past_the_size_cap_fails(self):
        probe = self.serve_once(close=False)
        with mock.patch.object(proxy_check, "TIMEOUT", 0.5), \
                mock.patch.object(proxy_check, "MAX_ANSWER_BYTES", 8), \
                self.assertRaisesRegex(AssertionError, "still arriving"):
            probe.raw(b"GET / HTTP/1.1\r\n\r\n", tls=False)

    def test_an_answer_that_trickles_past_the_read_deadline_fails(self):
        def trickle(conn: socket.socket) -> None:
            # Ends on its own well after the patched deadline.
            for _ in range(20):
                conn.sendall(b"x")
                time.sleep(0.05)

        probe = self.serve(trickle)
        with mock.patch.object(proxy_check, "TIMEOUT", 0.5), \
                mock.patch.object(proxy_check, "READ_SECONDS", 0.3), \
                self.assertRaisesRegex(AssertionError, "still arriving"):
            probe.raw(b"GET / HTTP/1.1\r\n\r\n", tls=False)

    def test_a_request_whose_connection_stays_open_fails(self):
        probe = self.serve_once(close=False)
        with mock.patch.object(proxy_check, "TIMEOUT", 0.5), \
                self.assertRaisesRegex(AssertionError, "did not close"):
            probe.request("GET", "/", tls=False)


class ParseTests(unittest.TestCase):
    def test_answers_are_split_by_their_length(self):
        data = (b"HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\n\r\nno"
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
        self.assertEqual([(a.status, a.body) for a in parse(data)], [(403, b"no"), (404, b"")])

    def test_an_answer_without_a_length_ends_with_the_connection(self):
        data = (b"HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\n"
                b"Connection: close\r\n\r\n400 Bad Request")
        (only,) = parse(data)
        self.assertEqual((only.status, only.body), (400, b"400 Bad Request"))
        self.assertTrue(proxy_refusal(only, 400, b"400 Bad Request"))

    def test_a_head_answer_has_no_body(self):
        data = b"HTTP/1.1 308 Permanent Redirect\r\nContent-Length: 12\r\n\r\n"
        self.assertEqual(parse(data, head_only=True)[0].body, b"")

    def test_field_names_are_lower_case_and_repeats_are_kept(self):
        data = b"HTTP/1.1 200 OK\r\nX-Frame-Options: DENY\r\nx-frame-options: DENY\r\nContent-Length: 0\r\n\r\n"
        self.assertEqual(parse(data)[0].all("x-frame-options"), ["DENY", "DENY"])

    def test_a_cut_answer_or_a_chunked_answer_fails(self):
        for data in (b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n",
                     b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n<html",
                     b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"):
            with self.subTest(data=data), self.assertRaises(AssertionError):
                parse(data)


class HeaderRuleTests(unittest.TestCase):
    def failures(self, given: Answer, *, proxy: bool, hsts: bool) -> list[str]:
        run = checks()
        with contextlib.redirect_stdout(io.StringIO()):
            run.headers(given, "answer", proxy=proxy, hsts=hsts)
        return run.failures

    def test_a_prks_answer_over_https_passes(self):
        self.assertEqual(self.failures(answer(*PRKS_FIELDS), proxy=False, hsts=True), [])

    def test_a_missing_or_repeated_header_fails(self):
        missing = answer(*PRKS_FIELDS[1:])
        repeated = answer(*PRKS_FIELDS, ("x-frame-options", "DENY"))
        self.assertEqual(len(self.failures(missing, proxy=False, hsts=True)), 1)
        self.assertEqual(len(self.failures(repeated, proxy=False, hsts=True)), 1)

    def test_hsts_must_be_absent_over_plain_http(self):
        self.assertEqual(len(self.failures(answer(*PRKS_FIELDS), proxy=False, hsts=False)), 1)

    def test_a_proxy_answer_needs_the_sandboxed_policy(self):
        fields = [field for field in PRKS_FIELDS if field[0] != "content-security-policy"]
        self.assertEqual(len(self.failures(answer(*fields, ("content-security-policy", PROXY_POLICY)),
                                           proxy=True, hsts=True)), 0)
        self.assertEqual(len(self.failures(answer(*PRKS_FIELDS), proxy=True, hsts=True)), 1)

    def test_a_proxy_refusal_must_be_the_fixed_plain_text_answer(self):
        plain = (("content-type", "text/plain; charset=utf-8"), ("connection", "close"))
        self.assertTrue(proxy_refusal(Answer(400, list(plain), b"400 Bad Request"), 400, b"400 Bad Request"))
        for status, fields, body in (
            (400, (("content-type", "text/html"), ("connection", "close")), b"400 Bad Request"),
            (400, (("content-type", "text/plain; charset=utf-8"),), b"400 Bad Request"),
            (400, (*plain, ("x-content-type-options", "nosniff")), b"400 Bad Request"),
            (400, plain, b"400 Bad Request: /api/tags?q=proxy-check"),
            (501, plain, b"400 Bad Request"),
        ):
            with self.subTest(status=status, fields=fields, body=body):
                self.assertFalse(proxy_refusal(Answer(status, list(fields), body), 400, b"400 Bad Request"))

    def test_client_offers_reports_only_suites_openssl_can_offer(self):
        self.assertTrue(client_offers("kRSA"))
        self.assertFalse(client_offers("NO-SUCH-SUITE"))

    def test_a_suite_family_the_client_cannot_offer_is_skipped_not_counted_as_refused(self):
        probed: list[str] = []

        def handshake(*, version: ssl.TLSVersion, ciphers: str = "DEFAULT") -> Union[str, Alert]:
            if version in (ssl.TLSVersion.TLSv1, ssl.TLSVersion.TLSv1_1):
                return Alert("TLSV1_ALERT_PROTOCOL_VERSION")
            if version == ssl.TLSVersion.TLSv1_3:
                return "TLS_AES_128_GCM_SHA256"
            if version == ssl.TLSVersion.TLSv1_2 and ciphers == "DEFAULT":
                return "ECDHE-ECDSA-AES128-GCM-SHA256"
            if version == ssl.TLSVersion.TLSv1_2:
                probed.append(ciphers)
            return Alert("SSLV3_ALERT_HANDSHAKE_FAILURE")

        run = checks()
        out = io.StringIO()
        with mock.patch.object(run, "handshake", side_effect=handshake), \
                mock.patch.object(proxy_check, "client_offers", side_effect=lambda c: c not in ("3DES", "RC4")), \
                contextlib.redirect_stdout(out):
            run.tls()
        self.assertEqual(run.failures, [])
        self.assertNotIn("3DES", probed)
        self.assertNotIn("RC4", probed)
        self.assertIn("kRSA", probed)
        self.assertIn("skip: TLS 1.2: this client cannot offer 3DES", out.getvalue())
        self.assertNotIn("3DES refused", out.getvalue())

    def test_an_old_version_refused_only_by_a_handshake_failure_fails(self):
        def handshake(*, version: ssl.TLSVersion, ciphers: str = "DEFAULT") -> Union[str, Alert]:
            if version == ssl.TLSVersion.TLSv1_3:
                return "TLS_AES_128_GCM_SHA256"
            if version == ssl.TLSVersion.TLSv1_2 and ciphers == "DEFAULT":
                return "ECDHE-ECDSA-AES128-GCM-SHA256"
            return Alert("SSLV3_ALERT_HANDSHAKE_FAILURE")

        run = checks()
        with mock.patch.object(run, "handshake", side_effect=handshake), contextlib.redirect_stdout(io.StringIO()):
            run.tls()
        self.assertEqual(len(run.failures), 2)
        self.assertTrue(all("protocol version alert" in failure for failure in run.failures))


class GuideBlockTests(unittest.TestCase):
    """The CI script finds these blocks by their markers and edits two lines."""

    def block(self, marker: str) -> str:
        match = re.search(rf"^<!-- {marker}: [^\n]*-->\n```[a-z]+\n(.*?)^```$", GUIDE.read_text(encoding="utf-8"),
                          re.MULTILINE | re.DOTALL)
        assert match is not None, marker
        return match.group(1)

    def test_the_compose_override_mounts_a_caddyfile_beside_it(self):
        self.assertIn("      - ./Caddyfile:/etc/caddy/Caddyfile:ro\n", self.block("proxy-compose"))

    def test_the_caddyfile_has_the_lines_ci_edits(self):
        caddyfile = self.block("proxy-caddyfile")
        self.assertIn("\n\tauto_https disable_redirects\n", caddyfile)
        self.assertIn("\nprks.example.org {\n", caddyfile)
        self.assertIn("\thandle_errors {\n\t\timport refusal_headers\n", caddyfile)

    def test_the_access_log_drops_the_uri_and_headers(self):
        log = self.block("proxy-access-log")
        for line in ("request>uri delete", "request>headers delete", "resp_headers delete"):
            self.assertIn(line, log)

    def test_the_proxy_policy_matches_the_caddyfile(self):
        self.assertIn(f'Content-Security-Policy "{PROXY_POLICY}"', self.block("proxy-caddyfile"))

    def test_the_caddy_image_is_pinned_by_digest(self):
        self.assertRegex(self.block("proxy-compose"), r"image: caddy:[0-9.]+@sha256:[0-9a-f]{64}\n")

    def test_the_script_runs_both_phases_and_checks_the_log(self):
        script = SCRIPT.read_text(encoding="utf-8")
        for phase in ("up", "down"):
            self.assertIn(f'proxy_check.py" {phase} --ca "$ca" --name "$name"', script)
        self.assertIn("Caddy's log keeps a request path or query", script)
        self.assertTrue(proxy_check.__doc__)


FAKE_TOOLS = {
    "docker": """#!/bin/sh
case " $* " in
  *" down "*) echo "network prks-edge has active endpoints" >&2; exit "$FAKE_DOWN_STATUS" ;;
  *" up "*)
    # The override names the Caddyfile through Compose interpolation, and the file exists.
    for arg; do case "$arg" in *proxy.yml) override=$arg ;; esac; done
    grep -qF '${PRKS_PROXY_CADDYFILE}:/etc/caddy/Caddyfile:ro' "$override" || exit 9
    [ -f "$PRKS_PROXY_CADDYFILE" ] || exit 9
    exit "$FAKE_UP_STATUS" ;;
  *" exec "*) echo root-certificate ;;
  *" logs "*) echo '{"msg":"handled request"}' ;;
esac
""",
    "curl": "#!/bin/sh\necho 200\n",
    "openssl": """#!/bin/sh
case "$1" in
  rand) echo 00 ;;
  s_client) echo certificate ;;
  x509) cat >/dev/null; printf 'Public Key Algorithm: id-ecPublicKey\\nNIST CURVE: P-256\\n' ;;
esac
""",
    "python3": "#!/bin/sh\n",
    # Fails the search for FAKE_GREP_ERROR as a read error would; every other search is real.
    "grep": """#!/bin/sh
for arg; do
  if [ -n "$FAKE_GREP_ERROR" ] && [ "$arg" = "$FAKE_GREP_ERROR" ]; then exit 2; fi
done
PATH="$FAKE_REAL_PATH" exec grep "$@"
""",
}


@unittest.skipUnless(shutil.which("bash"), "needs bash")
class TeardownTests(unittest.TestCase):
    """The Compose stack must go away, or the next run finds its ports taken."""

    def run_script(self, *, up: int, down: int, grep_error: str = "",
                   folder: str = "R&D [1] \\n\nline $x") -> subprocess.CompletedProcess[str]:
        # sed, awk -v, grep, YAML and Compose would each read some of these characters as syntax.
        tools = Path(self.enterContext(tempfile.TemporaryDirectory())) / folder
        tools.mkdir()
        for name, text in FAKE_TOOLS.items():
            (tools / name).write_text(text, encoding="utf-8")
            (tools / name).chmod(0o755)
        env = {**os.environ, "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}", "PRKS_COMPOSE_SKIP_BUILD": "1",
               "FAKE_UP_STATUS": str(up), "FAKE_DOWN_STATUS": str(down), "GITHUB_RUN_ID": "teardown",
               "GITHUB_RUN_ATTEMPT": "1", "TMPDIR": str(tools), "FAKE_GREP_ERROR": grep_error,
               "FAKE_REAL_PATH": os.environ["PATH"]}
        result = subprocess.run(["bash", str(SCRIPT)], env=env, capture_output=True, text=True, timeout=60,
                                check=False)
        self.assertEqual([path.name for path in tools.iterdir() if path.is_dir()], [], "temporary directory left")
        return result

    def test_a_clean_run_passes(self):
        result = self.run_script(up=0, down=0)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(result.stdout.endswith("Proxy check PASS\n"))

    def test_a_log_search_that_fails_fails_the_check(self):
        for value in ("proxy-check", "/api/", "/healthz"):
            with self.subTest(value=value):
                result = self.run_script(up=0, down=0, grep_error=value)
                self.assertEqual(result.returncode, 1)
                self.assertNotIn("PASS", result.stdout)
                self.assertRegex(result.stderr, r"(?s)FAIL: cannot search .+/caddy\.log \(grep exit 2\)\n")

    def test_a_temporary_path_with_a_colon_is_refused_before_compose(self):
        result = self.run_script(up=0, down=0, folder="a:b")
        self.assertEqual(result.returncode, 1)
        self.assertIn("the temporary path holds ':'", result.stderr)
        self.assertNotIn("ok:", result.stdout)

    def test_a_failed_teardown_fails_a_passing_run(self):
        result = self.run_script(up=0, down=1)
        self.assertEqual(result.returncode, 1)
        self.assertIn("ok: Caddy's access and error log keep no request path or query string", result.stdout)
        self.assertNotIn("PASS", result.stdout)
        self.assertIn("cannot remove Compose project prksproxyteardown1:\nnetwork prks-edge has active endpoints",
                      result.stderr)

    def test_a_failed_teardown_keeps_the_earlier_failure(self):
        result = self.run_script(up=3, down=1)
        self.assertEqual(result.returncode, 3)
        self.assertNotIn("PASS", result.stdout)
        self.assertIn("cannot remove Compose project prksproxyteardown1", result.stderr)


if __name__ == "__main__":
    unittest.main()
