"""Sign a disposable image-check owner in, as a browser with a passkey would.

The image checks run it inside a PRKS image (which has fido2 and
cryptography) on the host network:

- ``enroll``: spend the owner's one-time code (``admin bootstrap complete``
  prints it), keep the password and register a software passkey. Its key
  and counter go into the state file.
- ``sign-in``: the password, then the passkey from the state file when the
  server asks for one. An image without passkeys signs in with the password
  alone. The session cookie goes into a curl cookie jar. Exit status 3
  means the account has no passkey yet, as after an upgrade from an image
  without passkeys.

Secrets come from files, never from the command line.
"""

from __future__ import annotations

import argparse
import http.cookiejar
import json
import ssl
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Optional

from cryptography.hazmat.primitives import serialization

# The repository root, or the mount that copies its layout in an image check.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from tests.software_authenticator import SoftwareAuthenticator, b64url, unb64url  # noqa: E402


class Refused(Exception):
    pass


class NeedsCode(Refused):
    """The account has no passkey yet: only a one-time code adds one."""


class Client:
    def __init__(self, origin: str, cacert: Optional[str], jar: http.cookiejar.CookieJar) -> None:
        self.origin = origin
        context = ssl.create_default_context(cafile=cacert)
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=context), urllib.request.HTTPCookieProcessor(jar)
        )

    def post(self, path: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        request = urllib.request.Request(
            self.origin + path, data=json.dumps(body).encode(), method="POST",
            headers={"Content-Type": "application/json", "Origin": self.origin},
        )
        try:
            with self.opener.open(request, timeout=10) as answer:
                return answer.status, json.loads(answer.read() or b"{}")
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read() or b"{}")


def save(state: Path, authenticator: SoftwareAuthenticator) -> None:
    key = authenticator.key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    state.write_text(json.dumps({
        "key": key.decode("ascii"), "credential_id": b64url(authenticator.credential_id),
        "counter": authenticator.counter, "user_handle": b64url(authenticator.user_handle or b""),
    }))


def load(state: Path, origin: str) -> SoftwareAuthenticator:
    stored = json.loads(state.read_text())
    key = serialization.load_pem_private_key(stored["key"].encode("ascii"), password=None)
    return SoftwareAuthenticator(
        origin, key=key, credential_id=unb64url(stored["credential_id"]),  # type: ignore[arg-type]
        counter=stored["counter"], user_handle=unb64url(stored["user_handle"]) or None,
    )


def enroll(args: argparse.Namespace) -> None:
    client = Client(args.origin, args.cacert, http.cookiejar.CookieJar())
    code = Path(args.code_file).read_text().strip()
    password = Path(args.password_file).read_text()
    status, answer = client.post("/api/account/setup/passkey", {"code": code, "new_password": password})
    if status != 200 or not answer.get("passkey"):
        raise Refused(f"passkey options: {status} {answer.get('error')}")
    authenticator = SoftwareAuthenticator(args.origin)
    credential = authenticator.create(answer["passkey"])
    status, answer = client.post(
        "/api/account/setup", {"code": code, "new_password": password, "passkey": credential}
    )
    if status != 200 or len(answer.get("recovery_codes") or ()) != 10:
        raise Refused(f"setup: {status} {answer.get('error')}")
    save(Path(args.state), authenticator)


def sign_in(args: argparse.Namespace) -> None:
    jar = http.cookiejar.MozillaCookieJar(args.jar)
    client = Client(args.origin, args.cacert, jar)
    password = Path(args.password_file).read_text()
    status, answer = client.post("/api/login", {"login": args.login, "password": password})
    if status == 403 and answer.get("error") == "passkey_setup_required":
        raise NeedsCode("the account has no passkey: enroll it with a one-time code")
    if status == 200 and answer.get("signed_in") is False:
        state = Path(args.state)
        if not state.exists():
            raise Refused("the server asks for a passkey, and none was enrolled")
        authenticator = load(state, args.origin)
        credential = authenticator.get(answer["passkey"])
        save(state, authenticator)
        status, answer = client.post("/api/login/passkey", {"credential": credential})
    if status != 200 or answer.get("signed_in") is not True:
        raise Refused(f"sign-in: {status} {answer.get('error')}")
    jar.save(ignore_discard=True, ignore_expires=True)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Sign a disposable image-check owner in with a passkey.")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("enroll", "sign-in"):
        command = commands.add_parser(name)
        command.add_argument("--origin", required=True)
        command.add_argument("--cacert", help="the CA file of a disposable TLS certificate")
        command.add_argument("--state", required=True)
        command.add_argument("--password-file", required=True)
    commands.choices["enroll"].add_argument("--code-file", required=True)
    commands.choices["sign-in"].add_argument("--login", required=True)
    commands.choices["sign-in"].add_argument("--jar", required=True)
    args = parser.parse_args(argv)
    try:
        (enroll if args.command == "enroll" else sign_in)(args)
    except (Refused, OSError) as exc:
        print(f"passkey_client {args.command}: {exc}", file=sys.stderr)
        return 3 if isinstance(exc, NeedsCode) else 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
