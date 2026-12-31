"""Run ``prks_app.py`` with every IIIF library answered by the test process (:mod:`tests.e2e.iiif_pages`).

Only the outbound connection is replaced: the routes, the checks and the answers are those of the server.
"""

from __future__ import annotations

import os
import runpy
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO = str(Path(__file__).resolve().parents[2])
#: The local port on which the test process stands for the libraries.
PORT = "PRKS_E2E_LIBRARY_PORT"

if __name__ == "__main__":
    sys.path[0] = REPO
    from backend.runtime import outbound
    from tests.iiif_library import Library

    class TestProcess(Library):
        def answer(self, url: str) -> tuple[int, str, bytes]:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            asked = f"http://127.0.0.1:{os.environ[PORT]}/?" + urllib.parse.urlencode({"url": url})
            try:
                with opener.open(asked, timeout=30) as found:
                    return found.status, found.headers.get_content_type(), found.read()
            except urllib.error.HTTPError as refused:
                return refused.code, refused.headers.get_content_type(), refused.read()

    outbound.visit = TestProcess().visit
    sys.argv[0] = os.path.join(REPO, "prks_app.py")
    runpy.run_path(sys.argv[0], run_name="__main__")
