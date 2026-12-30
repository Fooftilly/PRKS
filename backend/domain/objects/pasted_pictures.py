"""The names of the pictures pasted into the Library's Markdown."""

from __future__ import annotations

import re
from typing import LiteralString

from backend.domain.identity.library_scope import LibraryScope

URL_PREFIX = "https://pasted.prks.invalid/"
ID = re.compile(r"[0-9a-f]{32}")
_NAMES = re.compile(re.escape(URL_PREFIX) + ID.pattern)

# The rows are locked in one order: two saves can name the same pictures.
_KEEP: LiteralString = """
UPDATE prks.remote_images SET unnamed_since = NULL
WHERE library_id = %(library_id)s AND source_url IN (
  SELECT source_url FROM prks.remote_images
  WHERE library_id = %(library_id)s AND source_url = ANY(%(urls)s) AND unnamed_since IS NOT NULL
  ORDER BY source_url FOR UPDATE)
"""


def keep_named(scope: LibraryScope, text: str) -> None:
    """Start the time an unused picture is kept anew for each picture ``text`` names.

    Every command that saves Markdown the prune reads calls this: a picture
    can be named and removed again between two prunes.
    """
    urls = sorted(set(_NAMES.findall(text)))
    if urls:
        scope.execute(_KEEP, {"urls": urls})
