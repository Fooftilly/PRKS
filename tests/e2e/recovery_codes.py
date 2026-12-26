"""Shared browser checks of the Copy, Download and Print buttons beside new recovery codes."""
from __future__ import annotations

from pathlib import Path


def assert_recovery_codes_can_be_saved(case, page, prefix, codes, login):
    """``prefix`` names the buttons: ``<prefix>-copy``, ``-download``, ``-print`` and the ``-status`` line."""
    case.assertEqual(len(codes), 10)
    page.evaluate("""() => {
        window.__prksCopied = [];
        prksCopyTextToClipboard = async (text) => { window.__prksCopied.push(text); };
        window.__prksPrints = 0;
        window.print = () => { window.__prksPrints = window.__prksPrints + 1; };
    }""")
    page.locator(f"#{prefix}-copy").click()
    page.locator(f"#{prefix}-status", has_text="The codes were copied.").wait_for(state="visible")
    case.assertEqual(page.evaluate("() => window.__prksCopied"), ["\n".join(codes)])

    with page.expect_download() as download:
        page.locator(f"#{prefix}-download").click()
    case.assertEqual(download.value.suggested_filename, "prks-recovery-codes.txt")
    text = Path(download.value.path()).read_text(encoding="utf-8")
    origin = page.evaluate("() => location.origin")
    for line in (f"Address: {origin}", f"Login: {login}", *codes):
        case.assertIn(line, text.splitlines())
    case.assertRegex(text, r"(?m)^Made: .*\d")
    case.assertIn("as safe as a password", text)

    # Paper holds the codes alone, and the sheet leaves the page after the print.
    page.locator(f"#{prefix}-print").click()
    case.assertEqual(page.evaluate("() => window.__prksPrints"), 1)
    sheet = page.locator("#prks-print-recovery-codes")
    case.assertFalse(sheet.is_visible())
    page.emulate_media(media="print")
    case.assertTrue(sheet.is_visible())
    case.assertEqual(sheet.locator("li").all_inner_texts(), codes)
    case.assertIn(f"Login: {login}", sheet.inner_text())
    others = page.evaluate("""() => [...document.body.children]
        .filter((el) => el.id !== 'prks-print-recovery-codes' && el.getClientRects().length).map((el) => el.id)""")
    case.assertEqual(others, [])
    page.emulate_media(media="screen")
    page.evaluate("() => { window.dispatchEvent(new Event('afterprint')); }")
    sheet.wait_for(state="detached")
