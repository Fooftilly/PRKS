"""What a service sees of its database URL credential; run inside a systemd unit by ``test_systemd_credentials``.

Prints one JSON line of facts about ``$PRKS_DATABASE_URL_FILE``.
"""

from __future__ import annotations

import json
import os
import stat
import struct
import sys
from typing import Any

from psycopg.conninfo import conninfo_to_dict

_ACL_XATTR = "system.posix_acl_access"
_USER_OBJ, _USER, _GROUP_OBJ, _GROUP, _MASK, _OTHER = 0x01, 0x02, 0x04, 0x08, 0x10, 0x20
_READ, _WRITE = 4, 2


def _acl(path: str) -> list[tuple[int, int, int]]:
    """``(tag, permissions, id)`` of the access ACL, or [] when the file has none."""
    try:
        raw = os.getxattr(path, _ACL_XATTR)
    except OSError:
        return []
    return [struct.unpack_from("<HHI", raw, offset) for offset in range(4, len(raw), 8)]


def access(path: str) -> dict[str, Any]:
    """Which users other than root and which groups may read the file, and whether anyone may write it."""
    st = os.stat(path)
    mode = stat.S_IMODE(st.st_mode)
    entries = _acl(path)
    if not entries:
        entries = [(_USER_OBJ, mode >> 6 & 7, st.st_uid), (_GROUP_OBJ, mode >> 3 & 7, st.st_gid),
                   (_OTHER, mode & 7, 0)]
    mask = next((perm for tag, perm, _ in entries if tag == _MASK), 7)
    users, groups, other, writable = set(), set(), False, False
    for tag, perm, ident in entries:
        if tag in (_USER, _GROUP_OBJ, _GROUP):
            perm &= mask
        if tag == _MASK:
            continue
        writable = writable or bool(perm & _WRITE)
        if not perm & _READ:
            continue
        if tag == _USER_OBJ:
            users.add(st.st_uid)
        elif tag == _USER:
            users.add(ident)
        elif tag == _GROUP_OBJ:
            groups.add(st.st_gid)
        elif tag == _GROUP:
            groups.add(ident)
        elif tag == _OTHER:
            other = True
    return {"users": users - {0}, "groups": groups, "other": other, "writable": writable}


def only_user_reads(seen: dict[str, Any], uid: int) -> bool:
    """Apart from root, only ``uid`` may read: no other user and no group, the owner's group included."""
    return seen["users"] <= {uid} and not seen["groups"]


def secret_in(environ: bytes, url: str) -> bool:
    """The URL, or its password alone, appears in ``environ``."""
    text = environ.decode("utf-8", "replace")
    password = conninfo_to_dict(url).get("password") or ""
    return url in text or (bool(password) and str(password) in text)


def facts(path: str, environ: bytes, credentials_directory: str | None) -> dict[str, Any]:
    with open(path, encoding="utf-8") as handle:
        url = handle.read().strip()
    seen = access(path)
    return {
        "in_credentials_directory": os.path.dirname(path) == credentials_directory,
        "readable": os.access(path, os.R_OK),
        "readers_are_the_service": only_user_reads(seen, os.getuid()),
        "other_can_read": seen["other"],
        "writable": seen["writable"],
        "secret_in_environment": secret_in(environ, url),
    }


if __name__ == "__main__":
    with open("/proc/self/environ", "rb") as handle:
        environ = handle.read()
    print(json.dumps(facts(os.environ["PRKS_DATABASE_URL_FILE"], environ, os.environ.get("CREDENTIALS_DIRECTORY"))))
    sys.exit(0)
