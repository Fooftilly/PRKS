"""People errors shared by every Library backend (PG-C2 #641)."""

from __future__ import annotations


class MissingPersonError(ValueError):
    """A role names a Person that does not exist (deleted, or never synced)."""


class PortraitChangedError(ValueError):
    """The portrait or ``image_url`` changed since the named revision; nothing was written."""


class PersonNotFoundError(LookupError):
    """The Person named by a write does not exist; nothing was written."""
