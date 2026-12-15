"""``prks admin`` membership commands (#1791): the host operator's recovery."""

from __future__ import annotations

import io
import json

import psycopg

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.identity import admin
from backend.domain.identity.root_pairing import OwnerSpec
from tests.pg.harness import fetch_one
from tests.pg.test_root_pairing import OWNER, RootPairingTestCase


class AdminMembersTests(RootPairingTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.name, self.root = self.database(), self.new_root("lib")
        self.bootstrap(self.name, self.root, owner=OwnerSpec("Owner", "Owner", "Library", OWNER.password_hash))
        self.lib = self.sql("SELECT library_id FROM prks.library_memberships")[0]
        # Ed has set a password and registered a passkey: an owner who can sign in keeps a Library.
        self.sql("INSERT INTO prks.users (id, login_name, display_name, password_hash) "
                 "VALUES ('U-' || repeat('A', 32), 'Ed', 'Ed', 'not a real hash') RETURNING id")
        self.sql("INSERT INTO prks.passkeys (user_id, credential_id, public_key, name) "
                 "VALUES ('U-' || repeat('A', 32), decode(repeat('ab', 32), 'hex'), '\\xa0', 'Key') RETURNING id")

    def sql(self, query: str, *params: object) -> tuple:
        with psycopg.connect(self.harness.conninfo(self.name)) as conn:
            conn.execute("SELECT set_config('prks.scope', 'instance', true)")
            return fetch_one(conn.execute(query, params) if params else conn.execute(query))  # type: ignore[arg-type]

    def open_db(self) -> Database:
        db = Database(DatabaseConfig(conninfo=self.harness.conninfo(self.name), role="test", pool_min=0))
        self.addCleanup(db.close)
        return db

    def run_cli(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        code = admin.main([*args, "--root", self.root, "--testing"], environ={}, stdin=io.StringIO(),
                          stdout=out, stderr=err, open_database=lambda _env: self.open_db())
        return code, out.getvalue(), err.getvalue()

    def test_add_promote_and_keep_an_owner(self) -> None:
        with self.assertLogs("prks.security", level="INFO") as logs:
            self.assertEqual(self.run_cli("add-member", "ed", "--library", self.lib, "--role", "reader"),
                             (admin.EXIT_OK, "Added the account as reader.\n", ""))
            self.assertEqual(self.run_cli("set-role", "Ed", "--library", self.lib, "--role", "owner"),
                             (admin.EXIT_OK, "The member is now owner.\n", ""))
            self.assertEqual(self.run_cli("remove-member", "Owner", "--library", self.lib),
                             (admin.EXIT_OK, "Removed the member; their sessions in that Library ended.\n", ""))
            code, out, err = self.run_cli("disable-account", "Ed")
        self.assertEqual((code, out), (admin.EXIT_REFUSED, ""))
        self.assertEqual(err, "disable-account: That would leave the Library without an owner who can sign in; "
                              "nothing was changed.\n")
        self.assertEqual(self.sql("SELECT role FROM prks.library_memberships"), ("owner",))
        events = [(line["event"], line["outcome"]) for line in map(json.loads, (r.getMessage() for r in logs.records))]
        self.assertEqual(events, [("member.add", "success"), ("member.role", "success"),
                                  ("member.remove", "success"), ("account.disable", "refused")])

    def test_disable_and_enable(self) -> None:
        self.run_cli("add-member", "Ed", "--library", self.lib, "--role", "editor")
        self.assertEqual(self.run_cli("disable-account", "Ed"),
                         (admin.EXIT_OK, "Disabled the account; its sessions and login devices ended.\n", ""))
        self.assertEqual(self.run_cli("disable-account", "Ed")[1], "The account was already disabled.\n")
        self.assertEqual(self.run_cli("enable-account", "Ed"),
                         (admin.EXIT_OK, "Enabled the account; earlier sessions stay ended.\n", ""))

    def test_unknown_names_change_nothing(self) -> None:
        for args, text in ((("set-role", "nobody", "--library", self.lib, "--role", "owner"),
                            "No account has that login, or it is not a member of that Library."),
                           (("add-member", "Ed", "--library", "LIB-" + "0" * 32, "--role", "owner"),
                            "No Library has that id."),
                           (("disable-account", "\x00"), "No account has that login, or it is not a member "
                                                         "of that Library.")):
            with self.subTest(args=args):
                code, out, err = self.run_cli(*args)
                self.assertEqual((code, out, err), (admin.EXIT_REFUSED, "", f"{args[0]}: {text}\n"))
        self.assertEqual(self.sql("SELECT count(*) FROM prks.library_memberships"), (1,))
