"""The new-password policy (#1781; ``backend/domain/identity/password_policy.py``)."""

from __future__ import annotations

import ast
import gzip
import unittest
from pathlib import Path

from backend.domain.identity import password_policy as policy
from backend.domain.identity import passwords

ROOT = Path(__file__).resolve().parent.parent
CONTEXT = policy.context_words("alice", "Alice Example", "Lab Library")


def refusal(password: object, context: tuple[str, ...] = CONTEXT) -> str | None:
    try:
        policy.check_new_password(password, context=context)
    except policy.PasswordRefused as exc:
        return exc.reason
    return None


class PolicyTests(unittest.TestCase):
    def test_length_counts_code_points_and_allows_long_passphrases(self) -> None:
        self.assertEqual(refusal("fourteen chars"), policy.TOO_SHORT)
        self.assertIsNone(refusal("fifteen chars!!"))
        self.assertIsNone(refusal("čćžšđ" * 3))  # 15 code points, 25 bytes
        self.assertEqual(refusal("čćžšđ" * 2 + "abcd"), policy.TOO_SHORT)
        self.assertIsNone(refusal("w" * 64 + " plus a long tail"))
        self.assertIsNone(refusal("ž" * 512))  # 1024 bytes
        self.assertEqual(refusal("ž" * 512 + "a"), policy.TOO_LONG)

    def test_no_composition_rules(self) -> None:
        for password in ("lowercase words only here", "UPPERCASE WORDS ONLY HERE", "9473 1028 5561 2290"):
            with self.subTest(password=password):
                self.assertIsNone(refusal(password))

    def test_control_characters_and_non_text_are_refused(self) -> None:
        self.assertEqual(refusal(""), policy.EMPTY)
        self.assertEqual(refusal(None), policy.EMPTY)
        self.assertEqual(refusal(b"bytes are not text"), policy.EMPTY)
        self.assertEqual(refusal("a passphrase\x00here"), policy.INVALID)
        self.assertEqual(refusal("a passphrase\nhere"), policy.INVALID)
        self.assertEqual(refusal("a passphrase \ud800 here"), policy.INVALID)

    def test_breached_passwords_are_refused_in_any_case_or_width(self) -> None:
        for password in ("123456789qwerty", "123456789QWERTY", "１２３４５６７８９qwerty", "1q2w3e4r5t6y7u8i"):
            with self.subTest(password=password):
                self.assertEqual(refusal(password), policy.COMMON)

    def test_context_words_cannot_carry_the_password(self) -> None:
        for password in ("alice alice alice", "Alice Example 2026", "PRKS password 1!", "lab library 12345",
                         "alice" + "123456789qwerty", "Personal Research Knowledge System"):
            with self.subTest(password=password):
                self.assertEqual(refusal(password), policy.CONTEXT)
        self.assertIsNone(refusal("alice keeps a long private passphrase"))

    def test_the_documented_context_words(self) -> None:
        self.assertEqual(
            policy.context_words("bob", "Bob Ray", "Thesis"),
            ("personal research knowledge system", "bob ray", "thesis", "prks", "bob"),
        )
        doc = (ROOT / "docs" / "login-security.md").read_text(encoding="utf-8")
        for word in policy.PRODUCT_WORDS:
            self.assertIn(f"`{word}`", doc)
        self.assertIn(f"{policy.MIN_PASSWORD_CHARS} characters", doc)

    def test_the_policy_returns_the_password_unchanged(self) -> None:
        password = "  Spaces Kept, Case Kept  "
        self.assertIs(policy.check_new_password(password, context=CONTEXT), password)


class BreachedListTests(unittest.TestCase):
    def test_the_bundled_list_is_in_comparison_form_sorted_and_large_enough(self) -> None:
        path = ROOT / "backend" / "domain" / "identity" / policy.COMMON_PASSWORDS_FILE
        lines = gzip.decompress(path.read_bytes()).decode("utf-8").split("\n")
        self.assertEqual(lines[-1], "")
        entries = lines[:-1]
        # ASVS v5.0.0-6.2.4: at least the top 3000 that meet the policy.
        self.assertGreater(len(entries), 100_000)
        self.assertEqual(entries, sorted(set(entries)))
        for entry in entries[:: max(1, len(entries) // 2000)]:
            self.assertGreaterEqual(len(entry), policy.MIN_PASSWORD_CHARS)
            self.assertEqual(policy.comparison_form(entry), entry)
            self.assertFalse(policy.has_control_character(entry))


# Modules that hash a password. Every module but the two named below must run
# the policy first. login.py rehashes a password it just verified; web_start.py
# hashes a random secret that no one ever types.
HASH_CALLERS = {
    "backend/domain/identity/admin.py",
    "backend/domain/identity/credentials.py",
    "backend/domain/identity/web_setup.py",
}
NOT_A_NEW_PASSWORD = {"backend/domain/identity/login.py", "backend/domain/identity/web_start.py"}


def _calls(tree: ast.AST, name: str) -> bool:
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            func = node.func
            if (isinstance(func, ast.Attribute) and func.attr == name) or (
                isinstance(func, ast.Name) and func.id == name
            ):
                return True
    return False


class EveryNewPasswordPassesThePolicyTests(unittest.TestCase):
    def test_every_module_that_hashes_a_password_runs_the_policy(self) -> None:
        found = set()
        for path in sorted((ROOT / "backend").rglob("*.py")):
            rel = path.relative_to(ROOT).as_posix()
            if rel == "backend/domain/identity/passwords.py":
                continue
            tree = ast.parse(path.read_text(encoding="utf-8"))
            if _calls(tree, passwords.hash_password.__name__):
                found.add(rel)
                if rel not in NOT_A_NEW_PASSWORD:
                    self.assertTrue(_calls(tree, "check_new_password"), f"{rel} hashes without the policy")
        self.assertEqual(found, HASH_CALLERS | NOT_A_NEW_PASSWORD)


if __name__ == "__main__":
    unittest.main()
