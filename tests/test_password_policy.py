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

    def test_a_password_made_only_of_context_words_is_refused(self) -> None:
        for password in ("alice alice alice", "Alice Example 2026", "PRKS-PRKS-PRKS-1!", "lab library 12345",
                         "2026 alice.example.alice", "Personal Research Knowledge System", "ＡＬＩＣＥ_alice_alice"):
            with self.subTest(password=password):
                self.assertEqual(refusal(password), policy.CONTEXT)

    def test_a_context_name_with_digits_is_refused_as_it_is(self) -> None:
        numeric = policy.context_words("583921740615839", "Reader", "Library")
        self.assertEqual(refusal("583921740615839", numeric), policy.CONTEXT)
        self.assertEqual(refusal("5839-2174-0615-839", numeric), policy.CONTEXT)
        self.assertIsNone(refusal("583921740615839 is not my password", numeric))
        mixed = policy.context_words("8426175930owner2026", "Reader", "Library")
        self.assertEqual(refusal("8426175930owner2026", mixed), policy.CONTEXT)
        self.assertEqual(refusal("8426175930-Owner-2026", mixed), policy.CONTEXT)
        self.assertIsNone(refusal("8426175930owner2026 keeps notes", mixed))

    def test_a_context_word_inside_a_longer_password_is_allowed(self) -> None:
        for password in ("alice keeps a long private passphrase", "PRKS password 1!", "alice2026example2026",
                         "my lab library notes"):
            with self.subTest(password=password):
                self.assertIsNone(refusal(password))

    def test_a_short_login_does_not_shorten_the_minimum(self) -> None:
        context = policy.context_words("a", "a", "Library")
        self.assertIsNone(refusal("aX9!vQ7#sL2@kM5", context))
        self.assertEqual(refusal("a" * 15, context), policy.CONTEXT)

    def test_the_documented_context_words(self) -> None:
        self.assertEqual(
            policy.context_words("bob", "Bob Ray", "Thesis"),
            ("personal research knowledge system", "bob ray", "thesis", "prks", "bob"),
        )
        doc = (ROOT / "docs" / "login-security.md").read_text(encoding="utf-8")
        for word in policy.PRODUCT_WORDS:
            self.assertIn(f"`{word}`", doc)
        self.assertIn(f"{policy.MIN_PASSWORD_CHARS} characters", doc)

    def test_the_policy_returns_the_password_unchanged_and_hidden(self) -> None:
        password = "  Spaces Kept, Case Kept  "
        accepted = policy.check_new_password(password, context=CONTEXT)
        self.assertIs(accepted.text, password)
        self.assertNotIn("Spaces", repr(accepted))

    def test_only_an_accepted_password_is_hashed(self) -> None:
        with self.assertRaises(TypeError):
            policy.hash_new_password("a raw string that skipped the policy")  # type: ignore[arg-type]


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


# The only calls of passwords.hash_password. Every new password goes through
# password_policy.hash_new_password, which takes only the NewPassword that
# check_new_password returns. login.py rehashes a password it just verified;
# web_start.py hashes a random secret that no one ever types.
HASH_SITES = {
    ("backend/domain/identity/password_policy.py", "hash_new_password"),
    ("backend/domain/identity/login.py", "_commit"),
    ("backend/domain/identity/web_start.py", "bootstrap_testing_instance"),
}
NEW_PASSWORD_SITES = {("backend/domain/identity/password_policy.py", "check_new_password")}


def _sites(source: str, rel: str, name: str) -> list[tuple[str, str]]:
    """``(module, enclosing function)`` of every call or import of ``name``, one entry per occurrence."""
    sites: list[tuple[str, str]] = []

    def visit(node: ast.AST, function: str) -> None:
        for child in ast.iter_child_nodes(node):
            inner = child.name if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)) else function
            if isinstance(child, ast.Call):
                func = child.func
                if (isinstance(func, ast.Attribute) and func.attr == name) or (
                    isinstance(func, ast.Name) and func.id == name
                ):
                    sites.append((rel, function))
            elif isinstance(child, ast.ImportFrom) and any(alias.name == name for alias in child.names):
                sites.append((rel, f"import {name}"))
            visit(child, inner)

    visit(ast.parse(source), "<module>")
    return sites


def _backend_sites(name: str, *, extra: tuple[tuple[str, str], ...] = ()) -> list[tuple[str, str]]:
    sites: list[tuple[str, str]] = []
    for path in sorted((ROOT / "backend").rglob("*.py")):
        rel = path.relative_to(ROOT).as_posix()
        if rel != "backend/domain/identity/passwords.py":
            sites += _sites(path.read_text(encoding="utf-8"), rel, name)
    for rel, source in extra:
        sites += _sites(source, rel, name)
    return sorted(sites)


class EveryNewPasswordPassesThePolicyTests(unittest.TestCase):
    def test_only_the_known_sites_hash_a_password(self) -> None:
        self.assertEqual(_backend_sites(passwords.hash_password.__name__), sorted(HASH_SITES))

    def test_only_the_policy_makes_a_new_password(self) -> None:
        self.assertEqual(_backend_sites(policy.NewPassword.__name__), sorted(NEW_PASSWORD_SITES))

    def test_an_extra_unchecked_hash_in_an_allowed_module_fails_the_guard(self) -> None:
        rel = "backend/domain/identity/login.py"
        mutated = (ROOT / rel).read_text(encoding="utf-8") + (
            "\n\ndef _unchecked(password):\n    return passwords.hash_password(password)\n"
        )
        sites = _backend_sites(passwords.hash_password.__name__, extra=((rel, mutated),))
        self.assertIn((rel, "_unchecked"), sites)
        self.assertNotEqual(sorted(set(sites)), sorted(HASH_SITES))
        aliased = "from backend.domain.identity.passwords import hash_password as h\n"
        self.assertEqual(_sites(aliased, rel, "hash_password"), [(rel, "import hash_password")])


if __name__ == "__main__":
    unittest.main()
