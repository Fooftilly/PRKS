"""Research Projects HTTP request/response DTOs (#315).

Shape and JSON types only. Text bounds, allowed states, parent cycles,
duplicate links and revisions are domain refusals
(``backend/domain/projects``). Projects are connection-required: there is no
durable operation and no sync state.
"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.api_contract.boundary import omittable
from backend.api_contract.looks import LookColor, LookSymbol
from backend.api_contract.passages import AssetState, SourceState

ProjectState = Literal["active", "paused", "completed", "archived"]
QuestionKind = Literal["question", "open_problem"]
QuestionState = Literal["open", "partly_answered", "resolved", "deferred"]
LinkRole = Literal["related", "supports", "contrary", "answer"]
TargetType = Literal["work", "person", "concept", "position", "argument", "question", "passage", "note"]

_REVISION = "Advanced by every change of this record's own fields; an edit sends it back as `base_revision`."


class ProjectSummary(BaseModel):
    """One row of ``GET /api/projects``."""

    model_config = ConfigDict(extra="forbid")

    id: str
    title: str
    purpose: str
    state: ProjectState
    color: LookColor
    symbol: LookSymbol
    revision: int = Field(..., ge=0, description=_REVISION)
    question_count: int = Field(..., ge=0, description="Questions, open problems left out.")
    open_question_count: int = Field(..., ge=0, description="Questions (not open problems) that are open or partly answered.")
    open_problem_count: int = Field(..., ge=0)
    link_count: int = Field(..., ge=0)
    created_at: str
    updated_at: str


class ProjectQuestion(BaseModel):
    """A research question or an open problem (the researcher's claim, never a verified fact)."""

    model_config = ConfigDict(extra="forbid")

    id: str
    parent_question_id: Optional[str]
    kind: QuestionKind
    statement: str
    notes: str
    state: QuestionState
    resolution: str = Field(..., description="The researcher's account of the answer, or of why it waits.")
    order_index: int = Field(..., ge=0)
    revision: int = Field(..., ge=0, description=_REVISION)
    created_at: str
    updated_at: str


class LinkedPassage(BaseModel):
    """What a Passage link shows of its Passage: the quote and its place in the Work."""

    model_config = ConfigDict(extra="forbid")

    title: str
    quote: str
    work_id: str
    work_title: str
    asset_id: str
    asset_state: AssetState
    asset_primary: bool = Field(..., description="The Work opens this file: its page can be shown.")
    source_sha256: Optional[str] = Field(..., description="The document the Passage was captured on.")
    source_state: SourceState = Field(
        ..., description="`replaced`: the file holds another document; the page no longer applies.")
    page_index_start: int = Field(..., ge=0)
    page_index_end: int = Field(..., ge=0)
    page_label_start: str = Field(..., description="The label the first page showed at capture.")
    page_label_end: str
    chapter: Optional[str] = Field(
        ..., description="For a text in an e-book: its chapter, or an empty text. Null for a Passage from a PDF.")


class LinkTarget(BaseModel):
    """The record a link names, with its current label. The record is never copied."""

    model_config = ConfigDict(extra="forbid")

    type: TargetType
    id: str
    label: str
    kind: Optional[str] = Field(default=None, description="An Argument's kind, or a linked question's kind.")
    project_id: Optional[str] = Field(default=None, description="A linked question's Research Project.")
    project_title: Optional[str] = None
    passage: Optional[LinkedPassage] = Field(default=None, description="Present on a link to a Passage.")


class ProjectLink(BaseModel):
    """A Project's reference to one record; ``question_id`` null is a Project-level association."""

    model_config = ConfigDict(extra="forbid")

    id: str
    question_id: Optional[str]
    role: LinkRole
    target: LinkTarget
    locator: str = Field(..., description="Pages or section of a linked Work; empty otherwise.")
    note: str = Field(..., description="The researcher's reading of the record, kept apart from the record.")
    revision: int = Field(..., ge=0, description=_REVISION + " A Work or Person merge that changes the link "
                                                             "advances it too.")
    created_at: str
    updated_at: str


class ProjectDetail(BaseModel):
    """``GET /api/projects/{id}``, and the answer of every write to the Project except a question create."""

    model_config = ConfigDict(extra="forbid")

    id: str
    title: str
    purpose: str
    description: str
    scope: str
    state: ProjectState
    color: LookColor
    symbol: LookSymbol
    revision: int = Field(..., ge=0, description=_REVISION)
    created_at: str
    updated_at: str
    questions: list[ProjectQuestion]
    links: list[ProjectLink]


class ProjectReference(BaseModel):
    """One link to a record, from ``GET /api/projects/references``."""

    model_config = ConfigDict(extra="forbid")

    link_id: str
    role: LinkRole
    question_id: Optional[str]
    question_statement: Optional[str]
    question_kind: Optional[QuestionKind]
    project_id: str
    project_title: str
    project_state: ProjectState


class ProjectGraphNode(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(description="``<type>:<record id>``.")
    record_id: str
    type: Literal["project", "work", "person", "concept", "position", "argument"]
    label: str
    route: str = Field(description="The record's app route, ``#/<plural>/<id>``.")
    state: ProjectState = omittable("A Project's state.")
    kind: Literal["argument", "stance"] = omittable("An Argument's kind.")
    doc_type: str = omittable("A Work's document type, when it has one.")


class ProjectGraphEdge(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(description="``project_link:<source>><target>``.")
    type: Literal["project_link"]
    source: str = Field(description="The Project's node.")
    target: str = Field(description="The linked record's node.")
    roles: list[LinkRole] = Field(description="The distinct roles of the Project's links to the record.")
    count: int = Field(description="The number of those links.")


class ProjectGraphMeta(BaseModel):
    model_config = ConfigDict(extra="forbid")

    node_count: int
    edge_count: int


class ProjectGraphLayer(BaseModel):
    """``GET /api/projects/graph``: every Project, the records its links name, and one edge per pair."""

    model_config = ConfigDict(extra="forbid")

    nodes: list[ProjectGraphNode]
    edges: list[ProjectGraphEdge]
    meta: ProjectGraphMeta


class ProjectCreateRequest(BaseModel):
    """``POST /api/projects``. Omitted text is empty; the state defaults to ``active``."""

    model_config = ConfigDict(extra="ignore")

    title: str
    purpose: str = omittable()
    description: str = omittable()
    scope: str = omittable()
    state: str = omittable("`active`, `paused`, `completed` or `archived` (domain-checked).")


class ProjectUpdateRequest(BaseModel):
    """``PATCH /api/projects/{id}``: the fields sent change; ``base_revision`` is the revision the form opened on."""

    model_config = ConfigDict(extra="ignore")

    base_revision: int = Field(..., ge=0)
    title: str = omittable()
    purpose: str = omittable()
    description: str = omittable()
    scope: str = omittable()
    state: str = omittable()
    color: str = omittable("A name of the palette; empty: none (domain-checked).")
    symbol: str = omittable("A name of the symbols; empty: none (domain-checked).")


class QuestionCreateRequest(BaseModel):
    """``POST /api/projects/{id}/questions``."""

    model_config = ConfigDict(extra="ignore")

    statement: str
    kind: str = omittable("`question` (default) or `open_problem`.")
    notes: str = omittable()
    state: str = omittable("`open` (default), `partly_answered`, `resolved` or `deferred`.")
    resolution: str = omittable()
    parent_question_id: Optional[str] = Field(default=None, description="A question of the same Project, or null.")


class QuestionUpdateRequest(BaseModel):
    """``PATCH /api/projects/{id}/questions/{question_id}``. ``parent_question_id`` null moves it to the top level."""

    model_config = ConfigDict(extra="ignore")

    base_revision: int = Field(..., ge=0)
    statement: str = omittable()
    kind: str = omittable()
    notes: str = omittable()
    state: str = omittable()
    resolution: str = omittable()
    parent_question_id: Optional[str] = Field(default=None)


class QuestionOrderRequest(BaseModel):
    """``PUT /api/projects/{id}/questions/order``: a new order for one list.

    The list is the questions under one parent, or only those of one kind when ``kind`` is set.
    """

    model_config = ConfigDict(extra="ignore")

    parent_question_id: Optional[str] = Field(default=None, description="The parent, or null for the top level.")
    kind: Optional[str] = Field(default=None, description="`question` or `open_problem`: only the questions of "
                                                          "that kind under the parent. Null: all of them.")
    question_ids: list[str] = Field(description="The questions of the list, in the new order.")
    base_question_ids: list[str] = Field(
        description="The questions of the list as the client showed them. When the current list is "
                    "another one, the answer is `order_changed`.")


class LinkTargetInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: str = Field(..., description="`work`, `person`, `concept`, `position`, `argument`, `question`, `passage` or `note`.")
    id: str


class LinkCreateRequest(BaseModel):
    """``POST /api/projects/{id}/links``. Without ``question_id`` the role is ``related``."""

    model_config = ConfigDict(extra="ignore")

    target: LinkTargetInput
    question_id: Optional[str] = Field(default=None)
    role: str = omittable("`related` (default), `supports`, `contrary` or `answer`.")
    locator: str = omittable("Pages or section; a Work only.")
    note: str = omittable()


class LinkUpdateRequest(BaseModel):
    """``PATCH /api/projects/{id}/links/{link_id}``: the fields sent change."""

    model_config = ConfigDict(extra="ignore")

    base_revision: int = Field(..., ge=0)
    role: str = omittable()
    locator: str = omittable()
    note: str = omittable()


class ProjectDeleted(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: str = Field(..., pattern=r"^deleted$")
