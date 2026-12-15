"""A software WebAuthn authenticator for tests: one P-256 key, ``none`` attestation.

It answers ``navigator.credentials.create`` and ``get`` options as a browser
with a platform authenticator would, as the JSON that
``PublicKeyCredential.toJSON()`` gives. The flags and the counter can be set
to build answers a real authenticator would never send.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import struct
from dataclasses import dataclass, field
from typing import Any, Optional

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fido2 import cbor
from fido2.cose import ES256

UP, UV, AT = 0x01, 0x04, 0x40


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def unb64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


@dataclass
class SoftwareAuthenticator:
    origin: str
    rp_id: Optional[str] = None
    key: ec.EllipticCurvePrivateKey = field(default_factory=lambda: ec.generate_private_key(ec.SECP256R1()))
    credential_id: bytes = field(default_factory=lambda: os.urandom(32))
    counter: int = 0
    user_handle: Optional[bytes] = None

    def __post_init__(self) -> None:
        if self.rp_id is None:
            self.rp_id = self.origin.split("://", 1)[1].rsplit(":", 1)[0].strip("[]")

    @property
    def cose_key(self) -> bytes:
        """The public key as the server stores it (``prks.passkeys.public_key``)."""
        return cbor.encode(dict(ES256.from_cryptography_key(self.key.public_key())))

    @property
    def private_key_pkcs8(self) -> str:
        """The private key as Chromium's virtual authenticator takes it (``WebAuthn.addCredential``)."""
        der = self.key.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8,
                                     serialization.NoEncryption())
        return base64.b64encode(der).decode("ascii")

    def _rp_hash(self, rp_id: Optional[str]) -> bytes:
        return hashlib.sha256((rp_id or self.rp_id or "").encode()).digest()

    def _client_data(self, kind: str, challenge: str, origin: Optional[str], extra: dict[str, Any]) -> bytes:
        data = {"type": kind, "challenge": challenge, "origin": origin or self.origin, "crossOrigin": False}
        data.update(extra)
        return json.dumps(data).encode()

    def create(self, options: dict[str, Any], *, flags: int = UP | UV | AT, origin: Optional[str] = None,
               challenge: Optional[str] = None, client_extra: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        """The answer to ``PublicKeyCredentialCreationOptions`` JSON."""
        self.user_handle = unb64url(options["user"]["id"])
        cose = dict(ES256.from_cryptography_key(self.key.public_key()))
        attested = bytes(16) + struct.pack(">H", len(self.credential_id)) + self.credential_id + cbor.encode(cose)
        auth_data = self._rp_hash(options["rp"].get("id")) + bytes([flags]) + struct.pack(">I", self.counter) + attested
        client_data = self._client_data("webauthn.create", challenge or options["challenge"], origin, client_extra or {})
        attestation = cbor.encode({"fmt": "none", "attStmt": {}, "authData": auth_data})
        return {
            "id": b64url(self.credential_id), "rawId": b64url(self.credential_id), "type": "public-key",
            "response": {"clientDataJSON": b64url(client_data), "attestationObject": b64url(attestation),
                         "transports": ["internal"]},
            "clientExtensionResults": {}, "authenticatorAttachment": "platform",
        }

    def get(self, options: dict[str, Any], *, flags: int = UP | UV, origin: Optional[str] = None,
            challenge: Optional[str] = None, counter_step: int = 1, user_handle: Optional[bytes] = None,
            client_extra: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        """The answer to ``PublicKeyCredentialRequestOptions`` JSON."""
        self.counter += counter_step
        auth_data = self._rp_hash(options.get("rpId")) + bytes([flags]) + struct.pack(">I", self.counter)
        client_data = self._client_data("webauthn.get", challenge or options["challenge"], origin, client_extra or {})
        signature = self.key.sign(auth_data + hashlib.sha256(client_data).digest(), ec.ECDSA(hashes.SHA256()))
        handle = user_handle if user_handle is not None else self.user_handle
        response = {"clientDataJSON": b64url(client_data), "authenticatorData": b64url(auth_data),
                    "signature": b64url(signature)}
        if handle is not None:
            response["userHandle"] = b64url(handle)
        return {"id": b64url(self.credential_id), "rawId": b64url(self.credential_id), "type": "public-key",
                "response": response, "clientExtensionResults": {}, "authenticatorAttachment": "platform"}
