"""Security events at their sources (#1787): sign-in, sign-out, account changes, refusals, admin, setup."""

from __future__ import annotations

import json
import logging
from typing import Any
from unittest import mock

from backend.db.errors import DatabaseUnavailableError
from backend.domain.identity import sessions
from backend.domain.identity.login_limiter import LoginLimits
from backend.runtime.security_events import LOGGER_NAME
from tests.pg.http_fixtures import HttpAuthTestCase
from tests.pg.identity_fixtures import PASSWORD

NEW = "a brand new passphrase for this account"


class _Events(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.lines: list[dict[str, Any]] = []
        self.raw: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.raw.append(record.getMessage())
        self.lines.append(json.loads(record.getMessage()))


class SecurityEventWiringTests(HttpAuthTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.serve()
        self.events = _Events()
        logger = logging.getLogger(LOGGER_NAME)
        logger.addHandler(self.events)
        previous = logger.level
        logger.setLevel(logging.INFO)
        self.addCleanup(logger.setLevel, previous)
        self.addCleanup(logger.removeHandler, self.events)

    def taken(self, event: str) -> list[dict[str, Any]]:
        found = [line for line in self.events.lines if line["event"] == event]
        self.events.lines.clear()
        return found

    def assert_one(self, event: str, **expected: Any) -> dict[str, Any]:
        found = self.taken(event)
        self.assertEqual(len(found), 1, found)
        for key, value in expected.items():
            self.assertEqual(found[0].get(key), value, (key, found[0]))
        return found[0]

    def assert_only(self, event: str, **expected: Any) -> None:
        """The request recorded this one event and nothing else."""
        lines = list(self.events.lines)
        self.events.lines.clear()
        self.assertEqual([line["event"] for line in lines], [event], lines)
        for key, value in expected.items():
            self.assertEqual(lines[0].get(key), value, (key, lines[0]))

    def assert_after_grant(self, event: str, **expected: Any) -> None:
        """The identity route granted its membership check, then recorded this one event."""
        lines = list(self.events.lines)
        self.events.lines.clear()
        self.assertEqual([line["event"] for line in lines], ["access.granted", event], lines)
        self.assertEqual(lines[0]["reason"], "read_library")
        for key, value in expected.items():
            self.assertEqual(lines[1].get(key), value, (key, lines[1]))

    def test_sign_in_outcomes(self) -> None:
        self.assertEqual(self.sign_in("Nobody").status, 401)
        self.assert_one("auth.sign_in", outcome="failure", reason="invalid_credentials", actor=None)
        self.assertEqual(self.sign_in(password="wrong wrong wrong!").status, 401)
        self.assert_one("auth.sign_in", outcome="failure", reason="invalid_credentials", actor=self.owner)
        self.assertEqual(self.sign_in().status, 200)
        line = self.assert_one("auth.sign_in", outcome="success", actor=self.owner, library=self.lib)
        self.assertRegex(line["request_id"], r"^[0-9a-f]{12}$")
        self.assertRegex(line["time"], r"Z$")
        self.assertNotIn("client", line)
        joined = "\n".join(self.events.raw)
        for secret in (PASSWORD, "Owner", "Nobody", "127.0.0.1"):
            self.assertNotIn(secret, joined)

    def test_a_throttled_sign_in_is_refused(self) -> None:
        self.serve(self.settings(limits=LoginLimits(account=1)))
        self.sign_in(password="wrong wrong wrong!")
        self.events.lines.clear()
        self.assertEqual(self.sign_in().status, 429)
        found = self.taken("auth.sign_in")
        self.assertEqual([line["outcome"] for line in found], ["refused"])
        self.assertTrue(found[0]["reason"].startswith("throttled_"), found)
        self.assertEqual(found[0].get("actor"), self.owner)
        self.sign_in("Nobody")
        self.events.lines.clear()
        self.assertEqual(self.sign_in("Nobody").status, 429)
        found = self.taken("auth.sign_in")
        self.assertEqual([(line["outcome"], line.get("actor")) for line in found], [("refused", None)])

    def test_sign_out(self) -> None:
        cookies = self.session_cookie()
        self.events.lines.clear()
        self.assertEqual(self.call("POST", "/api/logout", cookies=cookies).status, 200)
        self.assert_one("auth.sign_out", outcome="success", actor=self.owner, library=self.lib)
        self.call("POST", "/api/logout", cookies=cookies)
        self.assertEqual(self.taken("auth.sign_out"), [])

    def test_a_sign_out_the_database_could_not_record_is_a_failure(self) -> None:
        cookies = self.session_cookie()
        self.events.lines.clear()
        with mock.patch.object(sessions, "revoke_session", side_effect=DatabaseUnavailableError()):
            self.assertEqual(self.call("POST", "/api/logout", cookies=cookies).status, 503)
        self.assert_one("auth.sign_out", outcome="failure", reason="unavailable", actor=None)

    def test_a_malformed_sign_in_is_refused_before_lookup_and_unattributed(self) -> None:
        for password in ("", "x" * 1025):
            with self.subTest(length=len(password)):
                self.assertEqual(self.sign_in(password=password).status, 401)
                self.assert_one("auth.sign_in", outcome="failure", reason="invalid_credentials", actor=None)

    def test_signing_out_of_an_expired_session_is_not_a_sign_out(self) -> None:
        cookies = self.session_cookie()
        self.run_sql("UPDATE prks.sessions SET expires_at = now() - interval '1 second'")
        self.events.lines.clear()
        self.assertEqual(self.call("POST", "/api/logout", cookies=cookies).status, 200)
        self.assertEqual(self.taken("auth.sign_out"), [])
        self.assertEqual(self.run_sql("SELECT count(*) AS n FROM prks.sessions WHERE revoked_at IS NULL")[0]["n"], 0)

    def test_password_change(self) -> None:
        cookies = self.session_cookie()
        res = self.call("POST", "/api/account/password", cookies=cookies,
                        body={"current_password": "not the passphrase", "new_password": NEW})
        self.assertEqual(res.status, 403)
        self.assert_one("auth.password_change", outcome="failure", reason="current_password_invalid",
                        actor=self.owner)
        res = self.call("POST", "/api/account/password", cookies=cookies,
                        body={"current_password": PASSWORD, "new_password": "short"})
        self.assertEqual(res.status, 400)
        line = self.assert_one("auth.password_change", outcome="refused", actor=self.owner)
        self.assertNotEqual(line["reason"], "password_refused")
        res = self.call("POST", "/api/account/password", cookies=cookies,
                        body={"current_password": PASSWORD, "new_password": NEW})
        self.assertEqual(res.status, 200)
        self.assert_one("auth.password_change", outcome="success", actor=self.owner, library=self.lib)
        self.assertNotIn(NEW, "\n".join(self.events.raw))

    def test_ending_own_sessions(self) -> None:
        self.session_cookie()
        cookies = self.session_cookie()
        self.events.lines.clear()
        res = self.call("POST", "/api/account/sessions/end", cookies=cookies,
                        body={"others": True, "current_password": PASSWORD})
        self.assertEqual(res.status, 200, res.raw)
        self.assert_one("auth.sessions_end", outcome="success", actor=self.owner)

    def test_a_forbidden_request_is_recorded_with_its_actor(self) -> None:
        reader = self.user("Reader", library=self.lib, role="reader")
        cookies = self.session_cookie("Reader")
        self.events.lines.clear()
        self.assertEqual(self.add_tag(cookies).status, 403)
        self.assert_one("access.refused", outcome="refused", reason="forbidden", actor=reader, library=self.lib)

    def test_every_admitted_request_is_one_grant_with_its_capability(self) -> None:
        reader = self.user("Reader", library=self.lib, role="reader")
        cookies = self.session_cookie()
        self.events.lines.clear()
        self.assertEqual(self.call("GET", "/api/works", cookies=cookies).status, 200)
        self.assert_one("access.granted", outcome="success", reason="read_library", actor=self.owner, library=self.lib)
        self.assertEqual(self.add_tag(cookies).status, 200)
        self.assert_one("access.granted", outcome="success", reason="edit_library", actor=self.owner, library=self.lib)
        reader_cookies = self.session_cookie("Reader")
        self.events.lines.clear()
        self.assertEqual(self.add_tag(reader_cookies).status, 403)
        self.assertEqual(self.taken("access.granted"), [])
        self.assertEqual(self.add_tag(None).status, 401)
        self.assertEqual(self.add_tag(cookies, epoch=self.library_epoch() + 1).status, 409)
        self.assertEqual(self.taken("access.granted"), [])
        self.assertEqual(self.call("GET", "/api/no-such-route", cookies=cookies).status, 404)
        self.assertEqual(self.call("DELETE", "/api/works", cookies=cookies, epoch=self.library_epoch()).status, 405)
        self.assertEqual(self.taken("access.granted"), [])
        self.assertNotEqual(reader, self.owner)

    def test_every_identity_read_is_one_grant_with_the_capability_it_checked(self) -> None:
        reader = self.user("Reader", library=self.lib, role="reader")
        cookies = self.session_cookie()
        reader_cookies = self.session_cookie("Reader")
        for path, capability in (("/api/session", "read_library"), ("/api/account/sessions", "read_library"),
                                 ("/api/account/passkeys", "read_library"),
                                 (f"/api/members/{reader}/sessions", "admin_library")):
            with self.subTest(path=path):
                self.events.lines.clear()
                res = self.call("GET", path, cookies=cookies)
                self.assertEqual(res.status, 200, res.raw)
                self.assert_only("access.granted", outcome="success", reason=capability, actor=self.owner,
                                 library=self.lib)
        self.events.lines.clear()
        self.assertEqual(self.call("GET", f"/api/members/{self.owner}/sessions", cookies=reader_cookies).status, 403)
        self.assertEqual(self.taken("access.granted"), [])

    def test_an_image_cache_fill_records_its_own_edit_decision_once(self) -> None:
        from io import BytesIO
        from urllib.parse import quote

        from PIL import Image

        from backend.media.person_image import PortraitImage, decode_and_transcode
        from tests.pg.harness import instance_scope
        from tests.pg.test_people_schema import new_id

        buf = BytesIO()
        Image.new("RGB", (8, 8), (1, 2, 3)).save(buf, format="PNG")
        encoded = decode_and_transcode(buf.getvalue())
        assert encoded is not None
        self.user("Reader", library=self.lib, role="reader")
        self.user("Editor", library=self.lib, role="editor")
        figure = "https://figures.example/figure.png"
        concept, person = new_id("C"), new_id("P")

        def content(tx: Any) -> None:
            instance_scope(tx)
            tx.execute("INSERT INTO prks.concepts (library_id, id, name, description) VALUES (%s, %s, 'F', %s)",
                       (self.lib, concept, f"![x]({figure})"))
            tx.execute("INSERT INTO prks.concept_keys (library_id, key, concept_id)"
                       " SELECT library_id, name_key, id FROM prks.concepts WHERE id = %s", (concept,))
            tx.execute("INSERT INTO prks.persons (library_id, id, last_name, image_url)"
                       " VALUES (%s, %s, 'X', 'https://portraits.example/p.png')", (self.lib, person))

        self.db.command(content)
        routes = (("/api/remote-images?url=" + quote(figure, safe=""), "backend.api.remote_images.fetch_and_prepare"),
                  (f"/api/persons/{person}/profile-image", "backend.api.persons.fetch_and_prepare"))
        reader, editor = self.session_cookie("Reader"), self.session_cookie("Editor")
        for path, fetch in routes:
            with self.subTest(path=path), mock.patch(fetch, lambda *args, **kwargs: PortraitImage(*encoded)):
                for cookies, then in ((reader, ("access.refused", "forbidden")),
                                      (editor, ("access.granted", "edit_library")), (editor, None), (reader, None)):
                    self.events.lines.clear()
                    res = self.call("GET", path, cookies=cookies)
                    self.assertEqual(res.status, 200, res.raw)
                    lines = [(line["event"], line["reason"]) for line in self.events.lines]
                    self.assertEqual(lines, [("access.granted", "read_library"), *([then] if then else [])])

    def test_requests_without_a_session_and_epoch_answers_are_not_access_events(self) -> None:
        self.assertEqual(self.add_tag(None).status, 401)
        self.assertEqual(self.taken("access.refused"), [])
        cookies = self.session_cookie()
        self.events.lines.clear()
        self.assertEqual(self.add_tag(cookies, epoch=self.library_epoch() + 1).status, 409)
        self.assertEqual(self.taken("access.refused"), [])

    def test_requests_refused_before_any_route_are_recorded_without_an_actor(self) -> None:
        cookies = self.session_cookie()
        self.events.lines.clear()
        self.assertEqual(self.call("GET", "/api/works", cookies=cookies, host="attacker.example").status, 421)
        self.assert_only("request.refused", outcome="refused", reason="untrusted_host", actor=None)
        self.assertEqual(self.call("GET", "/api/works", cookies=cookies, host="bad host").status, 400)
        self.assert_only("request.refused", outcome="refused", reason="invalid_host", actor=None)
        self.assertEqual(self.call("GET", "/api/works%00", cookies=cookies).status, 400)
        self.assert_only("request.refused", outcome="refused", reason="url_nul", actor=None)
        self.assertEqual(self.add_tag(cookies, origin="https://attacker.example").status, 403)
        self.assert_only("request.refused", outcome="refused", reason="origin_not_allowed", actor=None)
        self.assertIn(self.add_tag(cookies).status, (200, 201))
        self.assertEqual(self.taken("request.refused"), [])

    def test_a_body_no_client_sends_is_recorded_with_its_actor(self) -> None:
        cookies = self.session_cookie()
        self.events.lines.clear()
        res = self.call("PATCH", "/api/settings", body=b'{"annotation_author": "x"}', cookies=cookies,
                        epoch=self.library_epoch())
        self.assertEqual(res.status, 415, res.raw)
        self.assert_one("request.refused", outcome="refused", reason="unsupported_media_type", actor=self.owner,
                        library=self.lib)
        res = self.call("PATCH", "/api/settings", body={"annotation_author": "x"}, cookies=cookies,
                        epoch=self.library_epoch())
        self.assertEqual(res.status, 200, res.raw)
        self.assertEqual(self.taken("request.refused"), [])

    def test_a_body_an_identity_route_refuses_names_the_session_it_resolved(self) -> None:
        cookies = self.session_cookie()
        self.events.lines.clear()
        for path in ("/api/account/password", "/api/account/sessions/end", "/api/account/passkeys/options",
                     "/api/account/recovery-codes"):
            with self.subTest(path=path):
                res = self.call("POST", path, body=b'{"current_password": "x"}', cookies=cookies)
                self.assertEqual(res.status, 415, res.raw)
                self.assert_after_grant("request.refused", outcome="refused", reason="unsupported_media_type",
                                        actor=self.owner, library=self.lib)
        res = self.call("POST", "/api/login", body=b'{"login": "x"}')
        self.assertEqual(res.status, 415, res.raw)
        self.assert_only("request.refused", reason="unsupported_media_type", actor=None, library=None)

    def test_a_field_a_route_refuses_is_an_input_refusal_of_its_actor(self) -> None:
        cookies = self.session_cookie()
        self.events.lines.clear()
        res = self.call("POST", "/api/tags", body={"name": ""}, cookies=cookies, epoch=self.library_epoch())
        self.assertEqual(res.status, 400, res.raw)
        self.assert_one("request.refused", outcome="refused", reason="invalid_input", actor=self.owner,
                        library=self.lib)
        res = self.call("POST", "/api/account/notices/dismiss", body={"versions": [0]}, cookies=cookies)
        self.assertEqual(res.status, 400, res.raw)
        self.assert_after_grant("request.refused", outcome="refused", reason="invalid_input", actor=self.owner,
                                library=self.lib)
        self.assertIn(self.add_tag(cookies).status, (200, 201))
        self.assertEqual(self.taken("request.refused"), [])

    def test_an_input_refusal_without_a_session_has_no_actor(self) -> None:
        self.session_cookie()
        self.events.lines.clear()
        res = self.call("POST", "/api/login", body=[1])
        self.assertEqual(res.status, 400, res.raw)
        self.assert_only("request.refused", outcome="refused", reason="invalid_input", actor=None, library=None)

    def test_a_statement_postgresql_refuses_for_privilege_is_a_control_refusal(self) -> None:
        import psycopg

        from backend.db.errors import map_database_error

        cookies = self.session_cookie()
        self.events.lines.clear()
        cause = psycopg.errors.InsufficientPrivilege()

        def refused(*_args: Any) -> None:
            raise map_database_error(cause) from cause

        with mock.patch("backend.domain.settings.commands.patch", side_effect=refused):
            res = self.call("PATCH", "/api/settings", body={"annotation_author": "x"}, cookies=cookies,
                            epoch=self.library_epoch())
        self.assertEqual(res.status, 500, res.raw)
        self.assert_one("control.refused", outcome="refused", reason="database_privilege", actor=self.owner,
                        library=self.lib)
        with mock.patch("backend.domain.settings.commands.patch",
                        side_effect=DatabaseUnavailableError(sqlstate="57P01")):
            self.call("PATCH", "/api/settings", body={"annotation_author": "x"}, cookies=cookies,
                      epoch=self.library_epoch())
        self.assertEqual(self.taken("control.refused"), [])

    def test_a_batch_item_postgresql_refuses_for_privilege_is_one_control_refusal(self) -> None:
        import psycopg

        from backend.db.errors import map_database_error

        cookies = self.session_cookie()
        self.events.lines.clear()
        cause = psycopg.errors.InsufficientPrivilege()

        def refused(*_args: Any) -> None:
            raise map_database_error(cause) from cause

        with mock.patch("backend.domain.processing.commands.import_one", side_effect=refused):
            res = self.call("POST", "/api/processing-items/import", body={"item_ids": ["PI-1"]}, cookies=cookies,
                            epoch=self.library_epoch())
        self.assertEqual(res.status, 200, res.raw)
        self.assertFalse(res.body["results"][0]["ok"])
        self.assert_one("control.refused", outcome="refused", reason="database_privilege", actor=self.owner,
                        library=self.lib)

    def test_a_session_ended_while_the_session_is_read_is_an_access_refusal(self) -> None:
        from backend.api import session as session_api

        cookies = self.session_cookie()
        self.events.lines.clear()
        real = session_api._session_payload

        def ended_meanwhile(auth: Any, session: Any) -> Any:
            self.run_sql("UPDATE prks.sessions SET revoked_at = now()")
            return real(auth, session)

        with mock.patch.object(session_api, "_session_payload", ended_meanwhile):
            res = self.call("GET", "/api/session", cookies=cookies)
        self.assertEqual(res.status, 401, res.raw)
        self.assert_one("access.refused", outcome="refused", reason="not_authenticated", actor=self.owner,
                        library=self.lib)
        self.assertEqual(self.call("GET", "/api/session", cookies=cookies).status, 401)
        self.assertEqual(self.taken("access.refused"), [])

    def test_a_session_ended_while_the_factors_are_read_is_an_access_refusal(self) -> None:
        from backend.domain.identity import account_factors

        cookies = self.session_cookie()
        self.events.lines.clear()
        real = account_factors.factors

        def ended_meanwhile(*args: Any, **kwargs: Any) -> Any:
            self.run_sql("UPDATE prks.sessions SET revoked_at = now()")
            return real(*args, **kwargs)

        with mock.patch.object(account_factors, "factors", ended_meanwhile):
            res = self.call("GET", "/api/account/passkeys", cookies=cookies)
        self.assertEqual(res.status, 401, res.raw)
        self.assert_after_grant("access.refused", outcome="refused", reason="not_authenticated", actor=self.owner,
                                library=self.lib)

    def test_a_session_ended_after_admission_of_a_factor_command_is_recorded_once(self) -> None:
        from backend.domain.identity import account_factors

        real = account_factors._lock

        def ended_meanwhile(*args: Any, **kwargs: Any) -> Any:
            self.run_sql("UPDATE prks.sessions SET revoked_at = now()")
            return real(*args, **kwargs)

        access = ("access.refused", {"reason": "not_authenticated"})
        cases = (
            ("POST", "/api/account/step-up/options", None, access),
            ("POST", "/api/account/passkeys/options", {"name": "Laptop"}, access),
            ("PATCH", "/api/account/passkeys/{id}", {"name": "Laptop"}, access),
            ("DELETE", "/api/account/passkeys/{id}", None,
             ("auth.passkey_remove", {"outcome": "failure", "reason": "not_authenticated"})),
        )
        for method, path, body, (event, fields) in cases:
            with self.subTest(method=method, path=path):
                cookies = self.session_cookie()
                passkey_id = self.call("GET", "/api/account/passkeys", cookies=cookies).body["passkeys"][0]["id"]
                self.events.lines.clear()
                with mock.patch.object(account_factors, "_lock", ended_meanwhile):
                    res = self.call(method, path.format(id=passkey_id), body=body, cookies=cookies)
                self.assertEqual(res.status, 401, res.raw)
                self.assert_after_grant(event, actor=self.owner, library=self.lib, **fields)

    def test_a_privilege_refusal_a_factor_command_answers_itself_is_a_control_refusal(self) -> None:
        import psycopg

        from backend.db.errors import map_database_error
        from backend.domain.identity import account_factors

        cookies = self.session_cookie()
        passkey_id = self.call("GET", "/api/account/passkeys", cookies=cookies).body["passkeys"][0]["id"]
        cause = psycopg.errors.InsufficientPrivilege()

        def refused(*_args: Any, **_kwargs: Any) -> None:
            raise map_database_error(cause) from cause

        for failure, control in ((refused, 1), (DatabaseUnavailableError(sqlstate="57P01"), 0)):
            with self.subTest(control=control):
                self.events.lines.clear()
                with mock.patch.object(account_factors, "_lock", side_effect=failure):
                    res = self.call("DELETE", f"/api/account/passkeys/{passkey_id}", cookies=cookies)
                self.assertEqual(res.status, 503, res.raw)
                events = [(line["event"], line.get("reason"), line.get("actor"), line.get("library"))
                          for line in self.events.lines]
                self.assertEqual(events.count(("auth.passkey_remove", "unavailable", self.owner, self.lib)), 1)
                self.assertEqual(events.count(("control.refused", "database_privilege", self.owner, self.lib)),
                                 control)

    def test_a_privilege_refusal_a_password_change_answers_itself_is_a_control_refusal(self) -> None:
        import psycopg

        from backend.db.errors import map_database_error
        from backend.domain.identity import credentials

        cookies = self.session_cookie()
        self.events.lines.clear()
        cause = psycopg.errors.InsufficientPrivilege()

        def refused(*_args: Any, **_kwargs: Any) -> None:
            raise map_database_error(cause) from cause

        with mock.patch.object(credentials, "_lock_sessions", side_effect=refused):
            res = self.call("POST", "/api/account/password", cookies=cookies,
                            body={"current_password": PASSWORD, "new_password": "a new long passphrase 42"})
        self.assertEqual(res.status, 503, res.raw)
        self.assert_one("control.refused", outcome="refused", reason="database_privilege", actor=self.owner,
                        library=self.lib)

    def test_a_backup_progress_refused_after_its_stream_starts_is_an_access_refusal(self) -> None:
        from backend.domain.identity.authorization import AccessRefused, Refusal

        cookies = self.session_cookie()
        self.events.lines.clear()
        with mock.patch("backend.api.maintenance.stream_backup", side_effect=AccessRefused(Refusal.FORBIDDEN)):
            res = self.call("POST", "/api/backups/progress", body={}, cookies=cookies, epoch=self.library_epoch())
        self.assertEqual(res.status, 200, res.raw)
        self.assertIn(b'"phase":"failed"', res.raw)
        self.assert_one("access.refused", outcome="refused", reason="forbidden", actor=self.owner, library=self.lib)

    def privilege_error(self) -> Exception:
        import psycopg

        from backend.db.errors import map_database_error

        cause = psycopg.errors.InsufficientPrivilege()
        try:
            raise map_database_error(cause) from cause
        except Exception as exc:  # the cause chain is what the check walks
            return exc

    def test_a_privilege_refusal_a_session_route_answers_itself_is_a_control_refusal(self) -> None:
        from backend.api import session as session_api

        cookies = self.session_cookie()
        self.events.lines.clear()
        with mock.patch.object(session_api, "_session_payload", side_effect=self.privilege_error()):
            res = self.call("GET", "/api/session", cookies=cookies)
        self.assertEqual(res.status, 503, res.raw)
        self.assert_one("control.refused", outcome="refused", reason="database_privilege", actor=self.owner,
                        library=self.lib)
        with mock.patch.object(session_api, "_authorized", side_effect=self.privilege_error()):
            res = self.add_tag(cookies)
        self.assertEqual(res.status, 503, res.raw)
        self.assert_one("control.refused", outcome="refused", reason="database_privilege", actor=self.owner,
                        library=self.lib)

    def test_a_privilege_refusal_inside_the_backup_progress_stream_is_a_control_refusal(self) -> None:
        cookies = self.session_cookie()
        self.events.lines.clear()
        with mock.patch("backend.api.maintenance.stream_backup", side_effect=self.privilege_error()):
            res = self.call("POST", "/api/backups/progress", body={}, cookies=cookies, epoch=self.library_epoch())
        self.assertEqual(res.status, 200, res.raw)
        self.assertIn(b'"phase":"failed"', res.raw)
        self.assert_one("control.refused", outcome="refused", reason="database_privilege", actor=self.owner,
                        library=self.lib)

    def test_revoke_session_reports_whose_session_ended(self) -> None:
        cookies = self.session_cookie()
        revoked = sessions.revoke_session(self.db, cookies["prks_session"])
        assert revoked is not None
        self.assertEqual((revoked.user_id, revoked.library_id, revoked.live), (self.owner, self.lib, True))
        self.assertIsNone(sessions.revoke_session(self.db, cookies["prks_session"]))
