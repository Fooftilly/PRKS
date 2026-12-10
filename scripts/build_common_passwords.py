"""Write ``backend/domain/identity/common_passwords.txt.gz`` from a pinned public list.

The source is the xato.net 10 million password list from SecLists (MIT),
a frequency list from public breach dumps. Only entries that the password
policy would otherwise accept are kept: at least
``password_policy.MIN_PASSWORD_CHARS`` characters and at most
``passwords.MAX_PASSWORD_BYTES`` bytes. Each entry is stored as its policy
comparison form (NFKC, case-folded), sorted and unique, so the output is
reproducible byte for byte.

Usage: ``python scripts/build_common_passwords.py < SOURCE_FILE`` with the
file downloaded from ``SOURCE_URL``; the script checks its SHA-256 first.
"""

from __future__ import annotations

import gzip
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend.domain.identity import password_policy, passwords  # noqa: E402

SOURCE_URL = (
    "https://raw.githubusercontent.com/danielmiessler/SecLists/"
    "0d0d3f348bf35f373f50c033c05b1ef18c92e4c3/"
    "Passwords/Common-Credentials/xato-net-10-million-passwords.txt"
)
SOURCE_SHA256 = "c95989fecfae9c91aa9f5c730344d5cabd6335bb094c9c60aba16bf1742a72fe"
OUTPUT = ROOT / "backend" / "domain" / "identity" / password_policy.COMMON_PASSWORDS_FILE


def entries(source: bytes) -> list[str]:
    kept: set[str] = set()
    for raw in source.splitlines():
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            continue
        if not text or len(text.encode("utf-8")) > passwords.MAX_PASSWORD_BYTES:
            continue
        if password_policy.has_control_character(text):
            continue
        folded = password_policy.comparison_form(text)
        if len(folded) >= password_policy.MIN_PASSWORD_CHARS:
            kept.add(folded)
    return sorted(kept)


def main(argv: list[str]) -> int:
    if len(argv) != 1 or sys.stdin.isatty():
        print(__doc__, file=sys.stderr)
        return 2
    source = sys.stdin.buffer.read()
    digest = hashlib.sha256(source).hexdigest()
    if digest != SOURCE_SHA256:
        print(f"SHA-256 {digest} is not the pinned {SOURCE_SHA256}", file=sys.stderr)
        return 1
    body = "\n".join(entries(source)).encode("utf-8") + b"\n"
    OUTPUT.write_bytes(gzip.compress(body, compresslevel=9, mtime=0))
    print(f"wrote {OUTPUT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
