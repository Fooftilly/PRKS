"""Shared real-PDF readiness checks for Chromium and Firefox/WebKit E2E.

A PDF toolbar or a rendered DOM wrapper alone does not prove the viewer
mounted, produced a page image, and initialized its synchronization state.
Both browser suites use the exact same observable readiness contract.
"""

def _wait_pdf_page_image(page, scope):
    """Wait until the first PDF page inside ``scope`` shows a decoded, visible image."""
    selector = f"{scope} .prks-pdf-page > img"
    page.wait_for_selector(selector, timeout=30000)
    page.wait_for_function(
        """(selector) => {
            const img = document.querySelector(selector);
            return !!(img && img.complete && img.naturalWidth > 0);
        }""",
        arg=selector,
        timeout=30000,
    )


def _wait_pdf_viewer(page):
    _wait_pdf_page_image(page, '[data-prks-role="pdf-viewer"]')
    page.wait_for_function(
        """() => {
            const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
            const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
            const v = pdf && pdf.viewer;
            return !!(v && v.getPageCount && v.getPageCount() >= 1);
        }""",
        timeout=30000,
    )
    page.wait_for_function(
        """() => {
            const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
            const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
            return !!(pdf && pdf.syncState);
        }""",
        timeout=30000,
    )


def _wait_pdf_tab(page, tab_id):
    page.wait_for_function(
        """(tabId) => {
            const ctx = window.prksGetTabContext && window.prksGetTabContext(tabId);
            const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
            const v = pdf && pdf.viewer;
            return !!(v && v.getPageCount && v.getPageCount() >= 1 && pdf.syncState);
        }""",
        arg=tab_id,
        timeout=30000,
    )


_PDF_MARKUP_TOOLS_AVAILABLE_JS = """() => {
    const pdf = (window.prksGetFocusedTabContext &&
        window.prksGetFocusedTabContext().getResource('pdf'));
    // Coherent catch-up / materialization holds a gate and flips
    // setMutationEnabled(false) — mode may still be 'work' while tools are
    // hidden. Settlement requires the gate released AND tools reachable.
    // Catch-up releases its gate before materialization takes its own; the
    // handoff and the catch-up block cover that interval. A scheduled
    // stale-snapshot retry and a catch-up waiting for the gate are catch-ups
    // still to come. Settled means none of the PDF's annotation gates is held
    // or about to be.
    if (pdf && (pdf._annotationMaterializing || pdf._annotationMaterializationHandoff ||
        pdf._annotationCatchUpBlocksMutation || pdf._annotationMaterializationGate ||
        pdf._annotationStaleSnapshotRetryScheduled || pdf._annotationCatchUpsWaiting > 0)) return false;
    const root = document.querySelector('[data-prks-role="pdf-viewer"] .prks-pdf-toolbar');
    if (!root) return false;
    const primary = root.querySelector(
        '.prks-pdf-toolbar__group > button[aria-label="Highlight"]');
    if (primary && primary.offsetParent !== null) return true;
    const more = root.querySelector(
        '.prks-pdf-toolbar__more button[aria-label="More tools"]');
    return !!(more && more.offsetParent !== null);
}"""


def _wait_pdf_markup_tools_settled(page, timeout=20000):
    """Wait until catch-up/materialization unlocks and markup tools show."""
    page.wait_for_function(_PDF_MARKUP_TOOLS_AVAILABLE_JS, timeout=timeout)


def _wait_pdf_text_at(page, x, y, attempts=60):
    """Point at text until the reader shows the text cursor. It reads the text of a page
    after it draws the page, and it chooses the cursor only when the pointer moves."""
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError

    for attempt in range(attempts):
        page.mouse.move(x + attempt % 2, y)
        try:
            page.wait_for_function(
                "([x, y]) => getComputedStyle(document.elementFromPoint(x, y)).cursor === 'text'",
                arg=[x + attempt % 2, y], timeout=500)
            return
        except PlaywrightTimeoutError:
            continue
    raise AssertionError("no text at %s, %s" % (x, y))
