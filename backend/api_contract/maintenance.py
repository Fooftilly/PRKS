"""Backup and restore wire shapes: ``/api/backups/*`` (#1431).

The archive checks (R0), the restore and its refusals stay in
``backend/domain/maintenance``; ``backend/api/maintenance.py`` maps them.
"""

from __future__ import annotations

from typing import Annotated, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, RootModel


class BackupWorking(BaseModel):
    model_config = ConfigDict(extra="forbid")

    phase: Literal["snapshot", "objects"]
    percent: int = Field(ge=0, le=100)


class BackupReady(BaseModel):
    model_config = ConfigDict(extra="forbid")

    phase: Literal["ready"]
    percent: int = Field(ge=0, le=100)
    token: str = Field(description="The download token.")
    warnings: list[str]


class BackupFailed(BaseModel):
    model_config = ConfigDict(extra="forbid")

    phase: Literal["failed"]
    percent: int = Field(ge=0, le=100)
    error: str = Field(description="What to tell the user.")


class BackupProgressLine(RootModel[Annotated[Union[BackupWorking, BackupReady, BackupFailed],
                                             Field(discriminator="phase")]]):
    """One NDJSON line of ``POST /api/backups/progress``; ``ready`` or ``failed`` is the last."""


class BackupRefusal(BaseModel):
    """A backup or restore refusal: ``reason`` is the stable code."""

    model_config = ConfigDict(extra="forbid")

    error: str
    reason: Optional[str] = None
    code: Optional[str] = None
    message: Optional[str] = None
    request_id: Optional[str] = None


class BackupRequest(BaseModel):
    """``POST /api/backups/progress``."""

    model_config = ConfigDict(extra="ignore")

    without_recordings: bool = Field(False, description="Leaves out the sound files and videos of Works. The archive names them.")


class LeftOutFiles(BaseModel):
    """The files that an archive names and does not hold."""

    model_config = ConfigDict(extra="forbid")

    files: int
    bytes: int
    works: int = Field(description="How many Works they belong to.")
    titles: list[str] = Field(description="The first 50 titles of these Works.")


class StagedSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")

    created_at: Optional[str] = Field(description="When the archive was made, from its manifest.")
    works: Optional[int]
    pdf_files: int
    persons: Optional[int]
    annotations: Optional[int]
    left_out: LeftOutFiles


class LastBackup(BaseModel):
    model_config = ConfigDict(extra="forbid")

    created_at: str
    created_by: Optional[str] = Field(
        description="Display name of who asked for it. null: the host operator, or an account that is gone.")
    left_out_files: int = Field(description="How many recordings it was made without.")


class LibraryContents(BaseModel):
    """The counts of ``StagedSummary`` for the Library as it is now."""

    model_config = ConfigDict(extra="forbid")

    works: int
    pdf_files: int
    persons: int
    annotations: int
    changed_at: Optional[str] = Field(description="The newest date of a stored record. A deletion does not move it. null: no records.")


class BackupRecordings(BaseModel):
    """What a backup without recordings leaves out."""

    model_config = ConfigDict(extra="forbid")

    files: int
    bytes: int


class BackupOverview(BaseModel):
    """``GET /api/backups``: the last backup, and what a restore would replace."""

    model_config = ConfigDict(extra="forbid")

    last_backup: Optional[LastBackup]
    library: LibraryContents
    recordings: BackupRecordings


class BackupStaged(BaseModel):
    """``POST /api/backups/stage``: the verified archive's summary and the token a restore names."""

    model_config = ConfigDict(extra="forbid")

    token: str
    verified: bool
    summary: StagedSummary
    warnings: list[str]


class RestoreRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    token: str = Field(description="The staged archive's token.")
    confirm: Literal["RESTORE"] = Field(description="Confirms the restore over the Library.")


class Restored(BaseModel):
    """``POST /api/backups/restore``: the new epoch fences the browser's earlier pending work."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["restored"]
    epoch: int
    objects_held: int
    files_left_out: int = Field(description="How many recordings the Library names and the server does not have.")
    warnings: list[str]


EntryKind = Literal["work", "folder", "playlist", "person", "person_group", "concept", "position", "argument",
                    "project", "note"]


class NeededEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Union[EntryKind, Literal["tag"]]
    id: str


class BackupEntry(NeededEntry):
    title: str
    changed_at: str
    state: Literal["missing", "same", "older", "newer", "merged", "name_taken"] = Field(
        description="The backup's entry beside the Library's. merged and name_taken: the Library lacks the id, "
                    "and another entry stands for it.")
    needs: list[NeededEntry] = Field(description="Missing entries it names, which come back with it.")


class BackupEntries(BaseModel):
    """``POST /api/backups/contents``."""

    model_config = ConfigDict(extra="forbid")

    entries: list[BackupEntry]


class ContentsRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    token: str = Field(description="The staged archive's token.")


class ChosenEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: EntryKind
    id: str = Field(max_length=64)


class BringBackRequest(ContentsRequest):
    entries: list[ChosenEntry] = Field(min_length=1)


class BroughtBack(BaseModel):
    """``POST /api/backups/bring-back``: how many entries were added, by kind."""

    model_config = ConfigDict(extra="forbid")

    added: dict[str, int]
