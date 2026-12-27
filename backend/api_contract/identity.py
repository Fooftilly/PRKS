"""Sign-in, session and first-run setup wire shapes (#1431).

Shape and JSON types only. Admission answers these paths before any route
runs (``backend/api/session.py``, ``backend/api/setup.py``); the login,
session and setup rules stay in ``backend/domain/identity``.
"""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.api_contract.boundary import omittable

_FORBID = ConfigDict(extra="forbid")
# A request names the fields it sends; the handlers ignore keys they do not know.
_IGNORE = ConfigDict(extra="ignore")


class LoginRequest(BaseModel):
    model_config = _IGNORE

    login: str
    password: str


class SessionUser(BaseModel):
    model_config = _FORBID

    id: str
    login: str = Field(description="What the user signs in with.")
    display_name: str


class SessionLibrary(BaseModel):
    model_config = _FORBID

    id: str
    name: str
    role: str = Field(description="The user's role in the Library.")
    epoch: int = Field(description="The Library epoch a mutation sends as PRKS-Library-Epoch.")
    content: str = Field(description="Where the Library's content is kept (postgres).")


class SessionState(BaseModel):
    """``GET /api/session``: who is signed in, to which Library, until when."""

    model_config = _FORBID

    auth_mode: Literal["session", "loopback-owner"]
    instance_id: str
    user: SessionUser
    library: SessionLibrary
    expires_at: str = Field(description="ISO 8601, UTC.")


class AccountNotice(BaseModel):
    """What happened to the account, counted per kind since the holder last dismissed it."""

    model_config = _FORBID
    kind: Literal["sign_in_failed", "second_step_missed", "new_device", "password_changed", "password_reset",
                  "passkey_added", "passkey_removed", "passkeys_reset", "recovery_codes_replaced"]
    count: int
    first_at: str = Field(description="ISO 8601, UTC.")
    last_at: str = Field(description="ISO 8601, UTC.")
    version: int = Field(description="Changes on every repeat. POST /api/account/notices/dismiss names it.")


class AccountNotices(BaseModel):
    """The account's security notices, newest first."""

    model_config = _FORBID
    notices: list[AccountNotice]


class DismissNoticesRequest(BaseModel):
    model_config = _IGNORE
    versions: list[int] = Field(
        max_length=9, description="The versions of the notices shown. A notice repeated since has a new version.")


class NoticesDismissed(BaseModel):
    model_config = _FORBID
    dismissed: int


class SignedIn(BaseModel):
    model_config = _FORBID

    signed_in: Literal[True]
    session: SessionState
    notices: AccountNotices = Field(description="The account's notices before this sign-in.")
    recovery_codes_left: int = omittable("After a recovery code: how many unused codes the account has left.")


# WebAuthn options and answers are the browser's own JSON (PublicKeyCredential*OptionsJSON,
# PublicKeyCredential.toJSON()); the domain checks them, not the wire contract.
_WEBAUTHN = ConfigDict(extra="allow")


class PasskeyRequestOptions(BaseModel):
    """``PublicKeyCredentialRequestOptionsJSON`` for ``navigator.credentials.get``."""

    model_config = _WEBAUTHN
    challenge: str
    rpId: str
    userVerification: Literal["required"]


class PasskeyCreationOptions(BaseModel):
    """``PublicKeyCredentialCreationOptionsJSON`` for ``navigator.credentials.create``."""

    model_config = _WEBAUTHN
    challenge: str


class PasskeyCredential(BaseModel):
    """A ``PublicKeyCredential`` as ``toJSON()`` gives it."""

    model_config = _WEBAUTHN
    id: str
    rawId: str
    type: Literal["public-key"]


class PasskeyStep(BaseModel):
    model_config = _FORBID

    signed_in: Literal[False]
    passkey: PasskeyRequestOptions


_TRUSTED_NOTE = "The \"Trusted device\" choice, only for the user's list of sessions; null or left out: not known."


class PasskeySignInRequest(BaseModel):
    model_config = _IGNORE
    credential: PasskeyCredential
    trusted: Optional[bool] = Field(default=None, description=_TRUSTED_NOTE)


class RecoverySignInRequest(BaseModel):
    model_config = _IGNORE
    code: str = Field(description="One unused recovery code; spaces and hyphens are ignored.")
    trusted: Optional[bool] = Field(default=None, description=_TRUSTED_NOTE)


class SignedOut(BaseModel):
    model_config = _FORBID

    signed_out: Literal[True]


class PasswordChangeRequest(BaseModel):
    model_config = _IGNORE
    current_password: str
    new_password: str = Field(description="At least 15 characters; checked against the password policy.")


class PasswordSetupRequest(BaseModel):
    model_config = _IGNORE
    code: str = Field(description="The one-time setup code the Library owner handed over.")
    new_password: str = Field(description="At least 15 characters; checked against the password policy.")
    passkey: Optional[PasskeyCredential] = Field(
        default=None, description="The answer to the setup passkey options; needed when the account has no passkey.")
    passkey_name: Optional[str] = Field(default=None, description="A name for the new passkey, up to 100 characters.")


class PasswordSet(BaseModel):
    model_config = _FORBID
    password_set: Literal[True]
    recovery_codes: Optional[list[str]] = Field(
        description="When the spend registered the account's first passkey: its recovery codes, shown once.")


class SetupPasskeyRequest(BaseModel):
    model_config = _IGNORE
    code: str = Field(description="The one-time setup code.")
    new_password: str = Field(description="The password the spend will set; the policy checks it first.")


class SetupPasskeyOptions(BaseModel):
    model_config = _FORBID
    passkey: Optional[PasskeyCreationOptions] = Field(
        description="Registration options, or null when the account has a passkey already.")


class PasswordChanged(BaseModel):
    model_config = _FORBID
    changed: Literal[True]


_BROWSER_NOTE = "The browser's product name, from the User-Agent header at sign-in; null when not known."
_SYSTEM_NOTE = "The operating system or kind of device, from the same header; null when not known."
_DEVICE_TRUST_NOTE = "True when the user signed in with Trusted device on, false with it off; null when not known."


class AccountSession(BaseModel):
    """One live session of the signed-in user."""

    model_config = _FORBID
    id: str
    created_at: str
    last_used_at: str
    expires_at: str
    browser: Optional[str] = Field(description=_BROWSER_NOTE)
    system: Optional[str] = Field(description=_SYSTEM_NOTE)
    trusted: Optional[bool] = Field(description=_DEVICE_TRUST_NOTE)
    name: Optional[str] = Field(description="The user's own name for the device. Only the user sees it.")
    current: bool = Field(description="True for the session that made this request.")


class AccountSessions(BaseModel):
    """``GET /api/account/sessions``: the signed-in user's live sessions, most recently used first."""

    model_config = _FORBID
    sessions: list[AccountSession]


class NameSessionRequest(BaseModel):
    model_config = _IGNORE
    name: Optional[str] = Field(
        description="Up to 60 printable characters after trimming; null or empty removes the name.")


class AccountPasskey(BaseModel):
    """One passkey of the signed-in user."""

    model_config = _FORBID
    id: str
    name: str
    created_at: str
    last_used_at: Optional[str] = Field(description="The last sign-in or step-up with it; null when never used.")


class AccountFactors(BaseModel):
    """``GET /api/account/passkeys``: the signed-in user's passkeys and recovery codes."""

    model_config = _FORBID
    passkeys: list[AccountPasskey] = Field(description="Oldest first.")
    recovery_codes_left: int
    recovery_codes_set: Optional[str] = Field(
        description="The id of the current set of recovery codes; null when no code is left. "
                    "POST /api/account/recovery-codes names it.")
    step_up_seconds_left: int = Field(
        description="How long this session's last passkey or recovery code still admits a step-up route; 0 when none.")


class PasskeyOptions(BaseModel):
    model_config = _FORBID
    passkey: PasskeyRequestOptions


class NewPasskeyOptions(BaseModel):
    model_config = _FORBID
    passkey: PasskeyCreationOptions


class StepUpRequest(BaseModel):
    model_config = _IGNORE
    credential: PasskeyCredential


class SteppedUp(BaseModel):
    model_config = _FORBID
    step_up_seconds_left: int


class NewPasskeyOptionsRequest(BaseModel):
    model_config = _IGNORE
    name: Optional[str] = Field(default=None, description="The name the registration will send, checked now.")


class AddPasskeyRequest(BaseModel):
    model_config = _IGNORE
    credential: PasskeyCredential
    name: Optional[str] = Field(default=None, description="Up to 100 characters; empty or left out: Passkey.")


class RenamePasskeyRequest(BaseModel):
    model_config = _IGNORE
    name: str = Field(description="1 to 100 printable characters after trimming.")


class PasskeyRemoved(BaseModel):
    model_config = _FORBID
    removed: Literal[True]


class NewRecoveryCodesRequest(BaseModel):
    model_config = _IGNORE
    replaces: Optional[str] = Field(
        description="The recovery_codes_set this replaces, as GET /api/account/passkeys read it; null when no code is left.")


class RecoveryCodes(BaseModel):
    model_config = _FORBID
    recovery_codes: list[str] = Field(description="The new codes, shown once; every earlier code no longer works.")
    recovery_codes_set: str = Field(
        description="The id of the new set. A later GET /api/account/passkeys that names another set means "
                    "these codes were replaced.")
    login: str = Field(description="The user's login, for the copy of the codes that the user saves.")


class MemberSession(BaseModel):
    """One live session of a member in the owner's Library."""

    model_config = _FORBID
    id: str
    created_at: str
    last_used_at: str
    expires_at: str
    browser: Optional[str] = Field(description=_BROWSER_NOTE)
    system: Optional[str] = Field(description=_SYSTEM_NOTE)
    trusted: Optional[bool] = Field(description=_DEVICE_TRUST_NOTE)


class MemberSessions(BaseModel):
    """``GET /api/members/{user_id}/sessions``: most recently used first."""

    model_config = _FORBID
    sessions: list[MemberSession]


class EndMemberSessionsRequest(BaseModel):
    model_config = _IGNORE
    current_password: str = Field(description="The owner's own current password.")
    session_id: Optional[str] = Field(default=None, description="The session to end. Omit with all=true.")
    all: Optional[bool] = Field(default=None, description="True ends every session of the member here.")


class MemberSessionsEnded(BaseModel):
    model_config = _FORBID
    ended: int


class EndSessionsRequest(BaseModel):
    model_config = _IGNORE
    current_password: str
    session_id: Optional[str] = Field(default=None, description="The session to end. Omit with others=true.")
    others: Optional[bool] = Field(default=None, description="True ends every session except this one.")


class SessionsEnded(BaseModel):
    model_config = _FORBID
    ended: int
    signed_out: bool = Field(description="True when this browser's own session was ended.")


class PasswordRefusal(BaseModel):
    """A new password the policy refused, or the current password given as the new one."""

    model_config = _FORBID
    error: Literal["password_refused"]
    reason: Literal[
        "password_empty", "password_invalid", "password_too_short", "password_too_long",
        "password_common", "password_context", "password_unchanged",
    ]


SetupStateName = Literal["unconfigured", "bootstrapping", "ready"]


class SetupState(BaseModel):
    """``GET /api/setup``: how far first-run setup is, and whether the storage folder may be chosen."""

    model_config = _FORBID

    state: SetupStateName
    storage: Literal["choosable", "fixed", "restart_required"]


class SetupRequest(BaseModel):
    model_config = _IGNORE

    token: str = Field(description="The bootstrap token the server printed.")
    login: str
    password: str
    display_name: Optional[str] = omittable("Left out or blank: the login.")
    library_name: Optional[str] = omittable("Left out or blank: Library.")


class SetupDone(BaseModel):
    model_config = _FORBID

    state: Literal["ready"]
    created: bool = Field(description="False when an earlier attempt had already completed setup.")
    setup_code: Optional[str] = Field(
        description="The owner's one-time setup code, to register a passkey on the sign-in page; null when no "
                    "account was created, the server has no sign-in, or no code could be issued.")
    setup_code_unavailable: bool = Field(
        description="True when setup created the owner but could not issue the code: the host operator "
                    "issues one with admin reset-passkeys before the owner can sign in.")


class StorageChoiceRequest(BaseModel):
    model_config = _IGNORE

    token: str = Field(description="The bootstrap token the server printed.")
    folder: str = Field(description="The storage folder: up to 4096 characters, no NUL.")


class StorageChosen(BaseModel):
    model_config = _FORBID

    folder: str
    created: bool
    restart_required: Literal[True]


class SetupRefusal(BaseModel):
    """A refused setup step: ``error``, and for a bad field or a refused pairing what was wrong."""

    model_config = _FORBID

    error: str
    field: str = omittable("The request field that was refused.")
    reason: str = omittable("Why the field or the pairing was refused.")
    message: str = omittable("A fixed explanation of a refused pairing or storage folder.")
