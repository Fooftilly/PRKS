"""Work roles, Persons and Person groups wire shapes (#1431).

Shape and JSON types only. The rows are the queries of
``backend/domain/people``; names, role types, credit lengths and the merge
and group rules stay in that package, which refuses them with its own message.
"""

from __future__ import annotations

from typing import Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, StrictInt

from backend.api_contract.boundary import omittable
from backend.api_contract.organization import Revision
from backend.api_contract.works import WorkSummary

_FORBID = ConfigDict(extra="forbid")
# A request names the fields it sends; the routes ignore keys they do not know.
_IGNORE = ConfigDict(extra="ignore")


# -- Work roles ----------------------------------------------------------------------

class RoleAddRequest(BaseModel):
    model_config = _IGNORE

    person_id: str
    work_id: str
    role_type: str
    credit_name: Optional[str] = omittable("The name as credited on this Work; left out or null: none.")


class RoleCreditRequest(BaseModel):
    model_config = _IGNORE

    person_id: str
    role_type: str
    credit_name: Optional[str] = omittable("The new credit; left out or null: none.")
    order_index: Optional[Union[StrictInt, str]] = omittable("Checked to be an integer, else ignored.")


class RoleAdded(BaseModel):
    model_config = _FORBID

    status: Literal["success"]


class RoleDone(BaseModel):
    model_config = _FORBID

    status: Literal["updated", "removed"]


class RoleScope(BaseModel):
    """One Person-role relationship of the Work: its revision, and whether it is live."""

    model_config = _FORBID

    person_id: str
    role_type: str
    revision: int
    present: bool


class WorkPeopleState(BaseModel):
    """``GET /api/works/{id}/people-state``: role revisions, tombstones included."""

    model_config = _FORBID

    work_id: str
    scopes: list[RoleScope]


# -- Persons -------------------------------------------------------------------------

class PersonProfile(BaseModel):
    """A Person's profile row."""

    model_config = _FORBID

    id: str
    first_name: Optional[str]
    last_name: Optional[str]
    aliases: str = Field(description="The aliases, comma-separated; empty when none.")
    about: Optional[str]
    image_url: Optional[str]
    link_wikipedia: Optional[str]
    link_stanford_encyclopedia: Optional[str]
    link_iep: Optional[str]
    links_other: Optional[str]
    birth_date: Optional[str]
    death_date: Optional[str]
    portrait: Optional[str] = Field(
        description="The version of the portrait PRKS holds, for `profile-image?v=`; null for none. With an empty "
                    "`image_url` it is an uploaded picture.")
    created_at: str
    updated_at: str


class PersonPortraitStored(PersonProfile):
    """The profile after a change of the portrait."""

    image_url_revision: int = Field(description="The revision to name in the next change.")


class GroupChip(BaseModel):
    model_config = _FORBID

    id: str
    name: str


class PersonCard(PersonProfile):
    """``GET /api/persons``: a profile with its role types and groups, by last name."""

    assigned_roles: list[str] = Field(description="The Person's distinct role types, sorted.")
    groups: list[GroupChip]


class PersonGroupRef(GroupChip):
    parent_id: Optional[str]


class PersonWork(WorkSummary):
    """One credit of the Person: the Work row, its people columns and the role."""

    text_content: Optional[str]
    private_notes: Optional[str]
    hide_pdf_link_annotations: Literal[0, 1]
    citation_style: str
    language: str
    copy_place: str
    borrowed_until: str
    quote_permission: str
    archive_name: Optional[str]
    archive_collection: Optional[str]
    archive_box: Optional[str]
    archive_folder: Optional[str]
    canonical_annotation_set_revision: int
    materialized_pdf_annotation_revision: int
    role_type: str
    order_index: int
    credit_name: Optional[str]


class PersonFieldRevisions(BaseModel):
    model_config = _FORBID

    first_name: int
    last_name: int
    aliases: int
    about: int
    image_url: int
    link_wikipedia: int
    link_stanford_encyclopedia: int
    link_iep: int
    links_other: int
    birth_date: int
    death_date: int


class PersonDetail(PersonProfile):
    """``GET /api/persons/{id}``: the profile with one Work row per credit and its groups."""

    works: list[PersonWork]
    groups: list[PersonGroupRef]
    field_revisions: PersonFieldRevisions = Field(description="Each profile field's revision, read with the values.")
    merged_from: str = omittable("The id asked for, when it was merged into this Person; left out otherwise.")


class PersonMergePreviewRequest(BaseModel):
    model_config = _IGNORE

    target_person_id: str


class PersonMergeRequest(BaseModel):
    """``POST /api/persons/:id/merge``: the plan the user confirmed."""

    model_config = _IGNORE

    target_person_id: str
    plan_token: str = Field(description="The preview's ``plan_token``.")


class MergePersonRef(BaseModel):
    model_config = _FORBID

    id: str
    name: str
    aliases: str


class MergeCredits(BaseModel):
    model_config = _FORBID

    moved: int = Field(description="Credits that become the kept Person's.")
    shared: int = Field(description="Credits both hold on one Work, role and Version: the kept one stays.")
    works: int


class MergeGroup(BaseModel):
    model_config = _FORBID

    id: str
    name: str


class MergeGroups(BaseModel):
    model_config = _FORBID

    added: list[MergeGroup]
    shared: list[MergeGroup]


class MergeAliases(BaseModel):
    model_config = _FORBID

    added: list[str]
    after: str = Field(description="The kept Person's aliases after the merge, comma-separated.")


class MergeFilled(BaseModel):
    model_config = _FORBID

    field: str
    value: str = Field(description="The first 200 characters.")


class MergeDropped(MergeFilled):
    kept: str = Field(description="The kept Person's value; the first 200 characters.")


class MergeFields(BaseModel):
    model_config = _FORBID

    filled: list[MergeFilled] = Field(description="Empty fields of the kept Person that take this one's value.")
    dropped: list[MergeDropped] = Field(description="Values of this Person that differ from the kept one's and go.")


class PersonMergePreview(BaseModel):
    """What merging the source into the target changes, as the user confirms it."""

    model_config = _FORBID

    source: MergePersonRef
    target: MergePersonRef
    plan_token: str
    credits: MergeCredits
    groups: MergeGroups
    aliases: MergeAliases
    fields: MergeFields
    portrait: Literal["none", "moved", "dropped"] = Field(
        description="An uploaded portrait: the kept Person takes it (`moved`), or keeps its own (`dropped`).")
    drafts: int = Field(description="Processing drafts that credit this Person.")


class PersonMerged(BaseModel):
    model_config = _FORBID

    status: Literal["merged"]
    person_id: str
    target_person_id: str
    credits_moved: int


class PersonMergeRefusal(BaseModel):
    """A refused merge: its ``code`` and the pair."""

    model_config = ConfigDict(extra="allow")

    error: str
    code: str
    project_id: Optional[str] = Field(
        default=None, description="MERGE_LINK_NOTE_TOO_LONG: the Research Project with the notes to shorten.")
    link_ids: Optional[list[str]] = Field(
        default=None, description="MERGE_LINK_NOTE_TOO_LONG: the two links whose notes would join, merged away first.")


class PersonCreateRequest(BaseModel):
    """The profile; a field left out or null is empty."""

    model_config = _IGNORE

    first_name: Optional[str] = omittable()
    last_name: Optional[str] = omittable()
    aliases: Optional[str] = omittable("Comma-separated.")
    about: Optional[str] = omittable()
    image_url: Optional[str] = omittable("A public https URL of at most 2048 bytes (else 400).")
    link_wikipedia: Optional[str] = omittable()
    link_stanford_encyclopedia: Optional[str] = omittable()
    link_iep: Optional[str] = omittable()
    links_other: Optional[str] = omittable()
    birth_date: Optional[str] = omittable()
    death_date: Optional[str] = omittable()


class PersonPatch(PersonCreateRequest):
    """The profile fields to change, and with ``group_ids`` the exact group set, together."""

    group_ids: Optional[list[str]] = omittable("The Person's whole group set; left out or null: unchanged.")


# -- Person groups -------------------------------------------------------------------

class PersonGroup(BaseModel):
    model_config = _FORBID

    id: str
    name: str
    parent_id: Optional[str]
    description: Optional[str]
    created_at: str
    updated_at: str


class PersonGroupCard(PersonGroup):
    """``GET /api/person-groups``: a group with its counts."""

    member_count: int
    child_count: int


class PersonGroupChild(BaseModel):
    model_config = _FORBID

    id: str
    name: str
    parent_id: Optional[str]
    description: Optional[str]
    member_count: int


class PersonGroupDetail(PersonGroup):
    """``GET /api/person-groups/{id}``: the group, its children, members and parent."""

    member_count: int
    children: list[PersonGroupChild]
    members: list[PersonCard]
    parent: Optional[GroupChip]


class PersonGroupCreateRequest(BaseModel):
    model_config = _IGNORE

    name: str
    parent_id: Optional[str] = omittable("The parent group; empty or null: none (then ``parent_name``).")
    parent_name: Optional[str] = omittable("A parent by name, found or created, when no ``parent_id``.")
    description: Optional[str] = omittable()


class PersonGroupPatch(BaseModel):
    """The fields to change; a ``parent_name`` is found or created."""

    model_config = _IGNORE

    name: Optional[str] = omittable()
    description: Optional[str] = omittable()
    parent_id: Optional[str] = omittable("Null or empty: a top-level group.")
    parent_name: Optional[str] = omittable("A parent by name, found or created; empty: top level.")


class GroupMemberRequest(BaseModel):
    model_config = _IGNORE

    person_id: str


class PersonGroupFieldRevisions(BaseModel):
    model_config = _FORBID

    description: Revision
    name: Revision
    parent_id: Revision


class GroupMemberScope(BaseModel):
    model_config = _FORBID

    person_id: str
    revision: int
    present: bool


class PersonGroupState(BaseModel):
    """``GET /api/person-groups/{id}/sync-state``: field and membership revisions, tombstones included."""

    model_config = _FORBID

    group_id: str
    fields: PersonGroupFieldRevisions
    members: list[GroupMemberScope]


class PersonMembershipScope(BaseModel):
    model_config = _FORBID

    group_id: str
    revision: int
    present: bool


class PersonMembershipState(BaseModel):
    """``GET /api/persons/{id}/group-state``: membership revisions, tombstones included."""

    model_config = _FORBID

    person_id: str
    groups: list[PersonMembershipScope]
