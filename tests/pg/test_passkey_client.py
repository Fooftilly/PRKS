"""The image checks' passkey client (``scripts/ci/passkey_client.py``) against a real server."""

from __future__ import annotations

import http.cookiejar
import os
import tempfile

from backend.domain.identity import setup_codes
from scripts.ci import passkey_client
from tests.pg.http_fixtures import HttpAuthTestCase
from tests.pg.identity_fixtures import PASSWORD


class PasskeyClientTests(HttpAuthTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve(tls=True)  # __Host- cookies, as in the image checks
        self.dir = tempfile.mkdtemp()
        self.addCleanup(lambda: [os.unlink(os.path.join(self.dir, f)) for f in os.listdir(self.dir)])
        self.password_file = self.file("password", PASSWORD)
        self.state = os.path.join(self.dir, "state.json")
        self.jar = os.path.join(self.dir, "jar")

    def file(self, name: str, text: str) -> str:
        path = os.path.join(self.dir, name)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return path

    def run_client(self, *args: str) -> int:
        assert self.tls_cert is not None
        return passkey_client.main([*args, "--origin", self.origin, "--cacert", self.tls_cert,
                                    "--state", self.state, "--password-file", self.password_file])

    def jar_session(self) -> str:
        jar = http.cookiejar.MozillaCookieJar(self.jar)
        jar.load(ignore_discard=True, ignore_expires=True)
        value = next(cookie.value for cookie in jar if cookie.name == "__Host-prks_session")
        assert value is not None
        return value

    def test_it_enrolls_a_new_owner_and_signs_in_twice(self) -> None:
        owner = self.user("keeper", library=self.lib, passkey=False)
        issued = setup_codes.issue_for_new_owner(self.db, owner)
        code_file = self.file("code", issued.code.reveal())
        self.assertEqual(self.run_client("sign-in", "--login", "keeper", "--jar", self.jar), 3)
        self.assertEqual(self.run_client("enroll", "--code-file", code_file), 0)
        for _ in range(2):  # the counter in the state file grows, as after a restore
            self.assertEqual(self.run_client("sign-in", "--login", "keeper", "--jar", self.jar), 0)
            res = self.call("GET", "/api/session", cookies={"__Host-prks_session": self.jar_session()})
            self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(self.run_client("enroll", "--code-file", code_file), 1)  # spent
