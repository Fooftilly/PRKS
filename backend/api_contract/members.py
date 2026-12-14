"""Library members wire shapes (#1791).

Shape and JSON types only. The rules live in ``backend/domain/identity/members.py``.
"""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

_FORBID = ConfigDict(extra="forbid")
_IGNORE = ConfigDict(extra="ignore")

Role = Literal["owner", "editor", "reader"]


class Member(BaseModel):
    model_config = _FORBID

    user_id: str
    login: str
    display_name: str
    role: Role
    disabled: bool
    setup_pending: bool = Field(description="True while the account has no password.")
    setup_code_expires_at: Optional[str] = Field(description="When the unused setup code expires; null when none.")
    created_at: Optional[str]
    you: bool = Field(description="True for the signed-in owner.")


class MemberList(BaseModel):
    model_config = _FORBID
    members: list[Member]


class MemberAnswer(BaseModel):
    model_config = _FORBID
    member: Member


class CreateMemberRequest(BaseModel):
    model_config = _IGNORE

    login: str
    display_name: Optional[str] = Field(default=None, description="Defaults to the login.")
    role: Role


class MemberCreated(BaseModel):
    model_config = _FORBID

    member: Member
    setup_code: str = Field(description="Shown once. The holder sets the account's password with it.")


class SetRoleRequest(BaseModel):
    model_config = _IGNORE
    role: Role


class SetupCodeIssued(BaseModel):
    model_config = _FORBID

    setup_code: str = Field(description="Shown once. It replaces any earlier code of the account.")
    expires_at: str


class SetupCodeAnswer(BaseModel):
    model_config = _FORBID
    expires_at: str


class MemberRemoved(BaseModel):
    model_config = _FORBID
    removed: str


class MemberRefusal(BaseModel):
    model_config = _FORBID

    error: str
    field: Optional[str] = None
