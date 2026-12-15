"""Passkeys: the WebAuthn credentials every account signs in with after its password (#1782).

``docs/login-security.md`` "Passkeys" is the design. This module is the
ceremony side, through ``fido2`` (Yubico's maintained WebAuthn server):

- :func:`registration_options` and :func:`verify_registration` create a
  passkey. Only the spend of a one-time setup code registers the first
  passkey of an account (:mod:`setup_codes`), so the password alone never
  adds one.
- :func:`assertion_options` and :func:`verify_assertion` check a sign-in
  (:mod:`login`).

Every ceremony needs user verification (a PIN or a biometric on the
authenticator), refuses a cross-origin frame and accepts only the origin the
caller passes, the same expected origin as the CSRF check. Attestation is
not asked for: PRKS trusts no authenticator vendor, only the key the
account registered. A signature counter that does not grow is refused
when the authenticator keeps one, since it can mean a cloned key.

Challenges are 256 random bits from :func:`new_challenge`. The caller
stores each one with its ceremony and deletes it at the first answer, so a
challenge is answered at most once. Nothing here logs.
"""

from __future__ import annotations

import logging
import secrets
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any

from fido2 import cbor
from fido2.cose import CoseKey
from fido2.server import Fido2Server, reject_cross_origin
from fido2.utils import websafe_encode
from fido2.webauthn import (
    Aaguid,
    AttestationConveyancePreference,
    AttestedCredentialData,
    AuthenticationResponse,
    PublicKeyCredentialDescriptor,
    PublicKeyCredentialRpEntity,
    PublicKeyCredentialType,
    PublicKeyCredentialUserEntity,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

RP_NAME = "PRKS"
CHALLENGE_BYTES = 32
CEREMONY_TIMEOUT = timedelta(minutes=5)
MAX_NAME_CHARS = 100
DEFAULT_NAME = "Passkey"
# fido2 logs credential ids at INFO; PRKS logs carry no account identifiers from a ceremony.
logging.getLogger("fido2").setLevel(logging.WARNING)

# ES256, EdDSA and RS256: what platform authenticators and security keys use.
ALGORITHMS = (-7, -8, -257)


class PasskeyRefused(Exception):
    """A ceremony answer that does not prove the passkey. The text is never shown or logged."""


@dataclass(frozen=True)
class RelyingParty:
    """The site a ceremony is for: its RP ID (the host name) and the one origin it accepts."""

    rp_id: str
    accepts_origin: Callable[[str], bool] = field(repr=False)


@dataclass(frozen=True)
class NewPasskey:
    credential_id: bytes
    public_key: bytes  # the COSE key, CBOR-encoded
    sign_count: int


@dataclass(frozen=True)
class StoredPasskey:
    passkey_id: uuid.UUID
    credential_id: bytes
    public_key: bytes
    sign_count: int


@dataclass(frozen=True)
class Assertion:
    """A verified sign-in: which passkey answered, and its new signature counter."""

    passkey_id: uuid.UUID
    sign_count: int


def new_challenge() -> bytes:
    return secrets.token_bytes(CHALLENGE_BYTES)


def _server(rp: RelyingParty) -> Fido2Server:
    return Fido2Server(
        PublicKeyCredentialRpEntity(name=RP_NAME, id=rp.rp_id),
        attestation=AttestationConveyancePreference.NONE,
        verify_origin=rp.accepts_origin,
        verify_top_origin=reject_cross_origin,
        timeout=int(CEREMONY_TIMEOUT.total_seconds() * 1000),
        allowed_algorithms=ALGORITHMS,
    )


def _state(challenge: bytes) -> dict[str, Any]:
    """The ``fido2`` ceremony state for a stored challenge."""
    return {
        "challenge": websafe_encode(challenge),
        "user_verification": UserVerificationRequirement.REQUIRED,
        "allowed_algorithms": list(ALGORITHMS),
    }


def user_handle(user_id: str) -> bytes:
    """The WebAuthn user handle: the account id, which carries nothing personal."""
    return user_id.encode("ascii")


def registration_options(
    rp: RelyingParty, *, user_id: str, login: str, display_name: str, challenge: bytes,
    existing: Sequence[bytes] = (),
) -> dict[str, Any]:
    """``PublicKeyCredentialCreationOptions`` as JSON, for ``navigator.credentials.create``."""
    options, _ = _server(rp).register_begin(
        PublicKeyCredentialUserEntity(name=login, id=user_handle(user_id), display_name=display_name),
        credentials=_descriptors(existing),
        user_verification=UserVerificationRequirement.REQUIRED,
        resident_key_requirement=ResidentKeyRequirement.PREFERRED,
        challenge=challenge,
    )
    return dict(options.public_key)


def verify_registration(rp: RelyingParty, challenge: bytes, response: object) -> NewPasskey:
    """The passkey a ``navigator.credentials.create`` answer registers; raises :class:`PasskeyRefused`."""
    if not isinstance(response, Mapping):
        raise PasskeyRefused("not a credential")
    try:
        auth_data = _server(rp).register_complete(_state(challenge), response)
    except Exception as exc:  # fido2 raises ValueError, KeyError, TypeError on a bad answer
        raise PasskeyRefused("registration refused") from exc
    credential = auth_data.credential_data
    if credential is None:  # pragma: no cover - register_complete refuses it
        raise PasskeyRefused("no credential")
    return NewPasskey(credential.credential_id, cbor.encode(dict(credential.public_key)), auth_data.counter)


def assertion_options(rp: RelyingParty, *, challenge: bytes, credential_ids: Sequence[bytes]) -> dict[str, Any]:
    """``PublicKeyCredentialRequestOptions`` as JSON, for ``navigator.credentials.get``."""
    options, _ = _server(rp).authenticate_begin(
        _descriptors(credential_ids),
        user_verification=UserVerificationRequirement.REQUIRED,
        challenge=challenge,
    )
    return dict(options.public_key)


def _descriptors(credential_ids: Sequence[bytes]) -> list[PublicKeyCredentialDescriptor]:
    return [PublicKeyCredentialDescriptor(type=PublicKeyCredentialType.PUBLIC_KEY, id=credential_id)
            for credential_id in credential_ids]


def _cose_map(encoded: bytes) -> Mapping[int, Any]:
    decoded = cbor.decode(encoded)
    if not isinstance(decoded, Mapping):
        raise PasskeyRefused("stored key is not a COSE map")
    return decoded


def _attested(passkey: StoredPasskey) -> AttestedCredentialData:
    return AttestedCredentialData.create(
        Aaguid.NONE, passkey.credential_id, CoseKey.parse(_cose_map(passkey.public_key))
    )


def verify_assertion(
    rp: RelyingParty, challenge: bytes, user_id: str, passkeys: Sequence[StoredPasskey], response: object
) -> Assertion:
    """Which of ``passkeys`` of ``user_id`` signed ``challenge``; raises :class:`PasskeyRefused`."""
    if not isinstance(response, Mapping) or not passkeys:
        raise PasskeyRefused("not a credential")
    try:
        answer = AuthenticationResponse.from_dict(response)
        handle = answer.response.user_handle
        if handle is not None and handle != user_handle(user_id):
            raise PasskeyRefused("another account")
        _server(rp).authenticate_complete(_state(challenge), [_attested(p) for p in passkeys], response)
    except PasskeyRefused:
        raise
    except Exception as exc:  # fido2 raises ValueError, KeyError, TypeError on a bad answer
        raise PasskeyRefused("assertion refused") from exc
    used = next(p for p in passkeys if p.credential_id == answer.raw_id)
    count = answer.response.authenticator_data.counter
    if (count or used.sign_count) and count <= used.sign_count:
        raise PasskeyRefused("signature counter did not grow")
    return Assertion(used.passkey_id, count)

