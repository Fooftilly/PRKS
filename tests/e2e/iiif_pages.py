"""A library with a IIIF server for browser tests: it answers the requests that PRKS would pass on to it."""

from __future__ import annotations

import json
import re

from backend.domain.works import iiif_images, iiif_manifest, iiif_sources, pictures
from tests.e2e.library_store import library_for
from tests.iiif_library import Library, library

_PICTURE = re.compile(r"/api/assets/([^/]+)/iiif-picture(?:/(small)|/(\d+)/(\d+)/(\d+))?$")


class LibraryRoutes:
    """Stands between the page and the PRKS server for the routes that fetch. ``found.gone`` makes the library silent."""

    def __init__(self, page, server, found: Library | None = None) -> None:
        self.found = found or Library()
        self._store = library_for(server)
        page.route(re.compile(r"/api/(works/([^/]+/)?iiif-|assets/[^/]+/iiif-picture)"), self._answer)

    def _answer(self, route) -> None:
        with library(self.found):
            try:
                status, body = self._of(route.request)
            except iiif_images.Unavailable:
                status, body = 502, {"error": "The library did not answer.", "code": "IIIF_UNAVAILABLE"}
        if isinstance(body, bytes):
            route.fulfill(status=status, body=body, content_type="image/jpeg")
        else:
            route.fulfill(status=status, body=json.dumps(body), content_type="application/json")

    def _of(self, request) -> tuple[int, object]:
        path, _mark, query = request.url.partition("?")
        picture = _PICTURE.search(path)
        if picture:
            page = self._store.run(iiif_sources.page, picture[1])
            assert page is not None
            if picture[2]:
                return 200, iiif_images.small(page.picture, 0)[0]
            if picture[3]:
                tile = iiif_images.tile(page.picture, int(picture[3]), int(picture[4]), int(picture[5]))
                assert tile is not None
                return 200, tile[0]
            size = iiif_images.size(page.picture)
            return 200, {"width": size.width, "height": size.height, "tile": size.tile, "levels": size.levels, "frames": 1, "has_place": False}
        if path.endswith("/iiif-search"):
            return 200, self._store.run(iiif_sources.search, path.split("/")[-2], query.removeprefix("q="))
        url = request.post_data_json["url"]
        if request.method == "PUT":
            work = path.split("/")[-2]
            self._store.run(iiif_sources.add, work, url)
            return 200, {"pages": self._store.run(pictures.pages_of_work, work)}
        address, source = iiif_sources.describe(url)
        return 200, {
            "manifest_url": address, "fields": source.fields, "holder": source.holder, "shelfmark": source.shelfmark,
            "rights_url": source.rights_url, "rights_note": source.rights_note, "homepage": source.homepage,
            "page_count": len(source.pages), "may_keep": iiif_manifest.free(source.rights_url), "may_search": bool(source.search), "picture": None}
