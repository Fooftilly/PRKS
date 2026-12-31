"""The video sites of a Library (#2367): ``/api/player-sites``."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field

_FORBID = ConfigDict(extra="forbid")
_IGNORE = ConfigDict(extra="ignore")


class PlayerSite(BaseModel):
    """A site the Owner added."""

    model_config = _FORBID

    id: str
    host: str = Field(description="The site its pages are on, without ``www.``.")
    player_host: str = Field(description="The only host its players load from.")
    page_forms: list[str] = Field(description="The addresses of its videos: ``{id}`` names the video, ``*`` is any one "
                                              "part of a path.")
    peertube: bool
    own_network: bool = Field(description="PRKS may ask this host in a private network.")
    enabled: bool


class PlayerSites(BaseModel):
    model_config = _FORBID

    off: list[str] = Field(description="The ``provider`` of each known site that is switched off.")
    added: list[PlayerSite]


class PlayerSiteCheckRequest(BaseModel):
    """The address of one video on the site."""

    model_config = _IGNORE

    url: str = Field(..., max_length=2048)
    own_network: bool = Field(False, description="The Owner says that the site is in their own network.")


class PlayerSiteCheck(BaseModel):
    """What the site says about its player; nothing is stored."""

    model_config = _FORBID

    host: str
    player_host: str
    player: str = Field(description="The player of this video, for ``GET /api/player-sites/test-frame``.")


class PlayerSiteAddRequest(PlayerSiteCheckRequest):
    player_host: str = Field(..., max_length=253, description="The host the Owner saw in the check.")


class PlayerSiteSwitchRequest(BaseModel):
    model_config = _IGNORE

    enabled: bool


class PlayerSiteRemoved(BaseModel):
    model_config = _FORBID

    deleted: str
