"""A sound file as a source (#2370): adding it, playing it, marks, and links to its times."""
from __future__ import annotations

import io
import math
import os
import re
import struct
import unittest
import wave
from urllib.parse import parse_qs, urlsplit

from tests.e2e.fixtures import seed_playlists_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from backend.domain.people import person_commands, role_commands


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


SECONDS = 600


def _sound() -> bytes:
    """Ten minutes: a tone, silence from 4:00 to 6:00, and a louder tone from 8:00 to 9:00."""
    rate = 4000

    def second(loud: float) -> bytes:
        return b"".join(struct.pack("<h", int(loud * 32000 * math.sin(math.tau * 200 * at / rate))) for at in range(rate))

    parts = {loud: second(loud) for loud in (0.0, 0.3, 0.9)}
    file = io.BytesIO()
    with wave.open(file, "wb") as sound:
        sound.setparams((1, 2, rate, 0, "NONE", ""))
        for at in range(SECONDS):
            sound.writeframes(parts[0.0 if 240 <= at < 360 else 0.9 if 480 <= at < 540 else 0.3])
    return file.getvalue()


class RecordingTests(unittest.TestCase):
    def setUp(self):
        self.server = AppServer(seed_fn=seed_playlists_library)
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.page, self.context, collector = open_app_page(_BROWSER, self.server.origin)
        self.addCleanup(self.context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.position = self.page.get_by_role("slider", name="Position in the recording")
        self.play = self.page.locator("[data-sound-play]")

    def add(self) -> str:
        page = self.page
        page.locator("#prks-ribbon-new-file").click()
        with page.expect_file_chooser() as chooser:
            page.locator("#work-modal").get_by_role("button", name="choose").click()
        chooser.value.set_files({"name": "Interview.wav", "mimeType": "audio/x-wav", "buffer": _sound()})
        page.locator("#upload-selected-file", has_text="Interview.wav").wait_for()
        page.locator("#save-work-btn").click()
        page.locator(".sound-shape .prks-sr-only").wait_for(state="attached")
        wait_for_async(page, "async () => !(await prksSync.store.listOperations()).length")
        return page.evaluate("() => String(prksFocusedEntity('work').id)")

    def wait_past(self, seconds: float) -> None:
        self.page.wait_for_function(
            "from => Number(document.querySelector('[data-sound-position]')?.getAttribute('aria-valuenow')) > from", arg=seconds)

    def test_a_recording_is_added_played_and_marked_with_the_keyboard(self):
        from playwright.sync_api import expect

        page = self.page
        work = self.add()
        expect(page.locator("#page-content")).to_contain_text("10:00 · WAV")
        expect(self.position).to_have_accessible_description(
            re.compile(r"^The loudest part is 8:0\d to 8:3\d\. Quiet parts: 4:0\d to 6:0\d\.$"))
        self.position.focus()
        for _ in range(5):
            page.keyboard.press("PageUp")
        page.keyboard.press("Space")
        self.wait_past(301)
        page.keyboard.press("Space")
        expect(self.play).to_have_accessible_name("Play")
        page.keyboard.press("Home")
        page.keyboard.press("PageUp")
        mark = page.get_by_role("button", name="Add mark")
        mark.focus()
        page.keyboard.press("Enter")
        expect(page.locator("[data-mark-name]")).to_be_focused()
        page.keyboard.type("The storm")
        page.keyboard.press("Enter")
        edit = page.get_by_role("button", name="Edit mark The storm, 1:00")
        expect(edit).to_be_focused()
        page.keyboard.press("Enter")
        page.locator("[data-mark-time]").fill("2:30")
        # A page that would drop the typed time asks first.
        page.evaluate("() => { prksNavigate('#/recent'); }")
        page.get_by_role("button", name="Keep editing", exact=True).click()
        page.locator("[data-mark-time]").press("Enter")
        expect(page.get_by_role("button", name="Edit mark The storm, 2:30")).to_be_focused()

        page.reload()
        page.wait_for_function("id => String(prksFocusedEntity('work')?.id) === id", arg=work)
        expect(self.position).to_have_attribute("aria-valuetext", "1:00 of 10:00")
        page.get_by_role("button", name="Play from 2:30, The storm").click()
        self.wait_past(150)
        page.get_by_role("button", name="Delete mark The storm, 2:30").click()
        page.get_by_role("button", name="Undo").click()
        expect(page.get_by_role("button", name="Edit mark The storm, 2:30")).to_be_focused()

    def test_a_large_recording_goes_on_after_a_lost_connection_while_the_form_is_closed(self):
        from playwright.sync_api import expect

        page = self.page
        file = io.BytesIO()
        with wave.open(file, "wb") as sound:
            sound.setparams((1, 2, 16000, 0, "NONE", ""))
            sound.writeframes(bytes(32000 * 700))
        offsets: list[str] = []
        cut = [True]

        def part(route):
            offset = parse_qs(urlsplit(route.request.url).query)["offset"][0]
            if cut[0] and offset == "8388608":
                route.abort()
                return
            offsets.append(offset)
            route.continue_()

        page.route("**/api/file-uploads/*offset=*", part)
        page.locator("#prks-ribbon-new-file").click()
        with page.expect_file_chooser() as chooser:
            page.locator("#work-modal").get_by_role("button", name="choose").click()
        chooser.value.set_files({"name": "Storm.wav", "mimeType": "audio/x-wav", "buffer": file.getvalue()})
        form = page.locator("#work-modal")
        expect(form.locator("[data-large-upload-waiting]")).to_be_visible()
        expect(form).to_contain_text("8 MB of 21 MB")
        page.locator("#save-work-btn").click()
        expect(page.locator("#work-modal-footer")).to_contain_text("You can close this window")
        page.keyboard.press("Escape")
        expect(form).to_be_hidden()
        page.locator("#main-nav a[href='#/processing-files'], nav a[href='#/processing-files']").first.click()
        going_up = page.locator("[data-processing-uploads] [data-large-upload]")
        expect(going_up).to_contain_text("Storm.wav")
        cut[0] = False
        expect(page.locator(".change-message__text")).to_have_text("File Storm created", timeout=30000)
        expect(going_up).to_have_count(0)
        self.assertEqual(offsets, [str(at) for at in range(0, len(file.getvalue()), 4194304)])
        page.get_by_role("link", name="Open file").click()
        expect(page.locator("#page-content")).to_contain_text("11:40 · WAV")

    def test_an_interview_is_cited_and_says_what_may_be_quoted(self):
        from playwright.sync_api import expect

        page = self.page
        work = self.add()
        library = library_for(self.server)
        for role, first, last in (("Interviewee", "Marija", "Horvat"), ("Interviewer", "Jana", "Novak")):
            person = library.run(person_commands.create, {"first_name": first, "last_name": last})
            library.run(role_commands.add, person, work, role)
        page.reload()
        page.locator("[data-prks-role='work-header-doc-type']", has_text="Recording").wait_for()
        page.locator("#panel-content").get_by_role("button", name="Edit metadata", exact=True).click()
        page.locator("#meta-doc-type-trigger").click()
        page.locator('#panel-content .prks-doc-type-menu__option[data-value="interview"]').click()
        page.locator("#meta-date").fill("03/05/2024")
        page.locator("#meta-location").fill("Rijeka")
        page.locator("#meta-quote-permission").fill("Only without the name")
        page.locator("#save-work-metadata-btn").click()
        expect(page.locator("[data-sound-permission]")).to_have_text("May I quote this? Only without the name")
        page.locator("#panel-content").get_by_role("button", name="Close", exact=True).click()
        page.locator("details:has([data-prks-role='work-citation']) > summary").click()
        expect(page.locator('[data-prks-role="work-citation-text"]')).to_have_text(
            "(M. Horvat, personal communication, May 3, 2024)")
        page.evaluate("() => { prksNavigate('#/recent'); }")
        expect(page.locator(".project-card--work-card", has_text="Interview")).to_contain_text("Marija Horvat")

    def test_a_transcript_is_added_followed_and_found_by_the_search(self):
        from playwright.sync_api import expect

        page = self.page
        self.add()
        rows = [(at, f"Part {at} about the harbour.") for at in range(0, 600, 10)]
        rows[30] = (300, "Then Đorđe counted the lighthouses.")
        subtitles = "\n\n".join(f"{n}\n00:{at // 60:02}:{at % 60:02},000 --> 00:{at // 60:02}:{at % 60 + 9:02},000\n{text}"
                                for n, (at, text) in enumerate(rows, 1))
        transcript = page.get_by_role("region", name="Transcript", exact=True)
        transcript.locator("input[type=file]").set_input_files(
            {"name": "port.en.srt", "mimeType": "application/x-subrip", "buffer": subtitles.encode()})
        words = transcript.get_by_role("region", name="port.en.srt")
        words.get_by_text("Part 0 about").wait_for()
        # The list follows the sound, and a click on what is said plays it.
        transcript.get_by_role("button", name="Play from 0:10").click()
        self.wait_past(10)
        words.locator('[aria-current="true"]', has_text="Part 10 about").wait_for()
        find = transcript.get_by_role("searchbox", name="Find in transcript…")
        find.fill("djordje")
        words.get_by_text("counted the lighthouses").click()
        self.wait_past(300)
        find.press("Escape")
        wait_for_async(page, "() => { const box = document.querySelector('.sound-transcript__list');"
                             " const now = box?.querySelector('[aria-current=true]')?.getBoundingClientRect();"
                             " const own = box?.getBoundingClientRect();"
                             " return !!now && now.top >= own.top && now.bottom <= own.bottom && box.scrollTop > 0 }")
        self.play.click()
        # The search finds it and opens the page at the same words, also below many marks.
        library_for(self.server).execute(
            "INSERT INTO prks.time_marks (library_id, id, asset_id, at_ms, name)"
            " SELECT library_id, 'MK-' || upper(md5(n::text)), asset_id, n * 1000, 'Mark ' || n"
            " FROM prks.transcripts, generate_series(1, 40) AS n")
        wait_for_async(page, "async () => (await window.prksRequest('/api/search?any=1&q=lighthouses').then(r => r.json())).length === 1")
        page.evaluate("() => { location.hash = '#/search?any=1&q=lighthouses' }")
        page.get_by_text("In the transcript").wait_for()
        page.locator(".work-card__link, .work-card a").first.click()
        words.get_by_text("counted the lighthouses").wait_for()
        self.assertEqual(find.input_value(), "lighthouses")
        self.assertEqual(words.locator("[data-cue]").count(), 1)
        expect(page.locator(".work-sound-pane").get_by_text("Mark 40", exact=True)).to_have_count(1)
        expect(words.get_by_text("counted the lighthouses")).to_be_in_viewport(ratio=0.9)
        transcript.get_by_role("button", name="Delete", exact=True).click()
        transcript.get_by_role("button", name="Undo").click()
        words.get_by_text("Part 0 about").wait_for()

    def test_the_sound_goes_on_while_the_user_writes_and_looks_around(self):
        from playwright.sync_api import expect

        page = self.page
        work = self.add()
        page.wait_for_function("() => !!prksGetFocusedTabContext().getResource('workNotes')")
        self.position.focus()
        for _ in range(3):
            page.keyboard.press("PageUp")
        page.locator("[data-sound-insert]").click()
        page.keyboard.type(" He first says twenty ships.")
        note = page.evaluate("() => prksGetFocusedTabContext().getResource('workNotes').editor.value()")
        self.assertEqual(note, f"[[work:{work}#t=180|3:00]] He first says twenty ships.")
        self.position.focus()
        page.keyboard.press("Home")
        page.locator(".editor-toolbar .preview").click()
        page.locator(".editor-preview-active").get_by_role("link", name="3:00").click()
        self.wait_past(181)
        page.locator(".editor-toolbar .preview").click()
        page.locator(".CodeMirror textarea").focus()
        page.keyboard.type("Ask again. ")
        expect(self.play).to_have_accessible_name("Pause")
        now = page.get_by_role("region", name="Now playing")
        expect(now).to_have_count(0)

        page.evaluate("() => { prksNavigate('#/recent'); }")
        expect(now).to_contain_text("Interview")
        expect(now.get_by_role("button", name="Pause")).to_be_visible()
        card = page.locator(".project-card--work-card", has_text="Interview")
        expect(card.locator(".work-card__thumb")).to_have_attribute("data-cover-label", "Sound")
        now.get_by_role("link", name="Interview").click()
        expect(self.play).to_have_accessible_name("Pause")
        expect(now).to_have_count(0)

    def test_without_a_connection_the_place_stays_and_retry_goes_on(self):
        from playwright.sync_api import expect

        page = self.page
        self.add()
        self.position.focus()
        page.keyboard.press("PageUp")
        page.route("**/api/assets/*/content*", lambda route: route.abort("internetdisconnected"))
        self.play.click()
        problem = page.locator(".work-sound__problem")
        expect(problem).to_contain_text("Your place is kept")
        expect(self.position).to_have_attribute("aria-valuetext", "1:00 of 10:00")
        page.unroute("**/api/assets/*/content*")
        problem.get_by_role("button", name="Retry").click()
        self.wait_past(60)
        expect(problem).to_have_count(0)

    def test_a_reader_listens_and_changes_nothing(self):
        from playwright.sync_api import expect

        page = self.page
        self.add()
        page.locator("[data-sound-mark]").click()
        page.locator("[data-mark-name]").fill("The storm")
        page.keyboard.press("Enter")
        page.get_by_role("button", name="Edit mark The storm, 0:00").wait_for()
        library_for(self.server).execute("UPDATE prks.library_memberships SET role = 'reader'")
        page.reload()
        page.get_by_role("button", name="Play from 0:00, The storm").click()
        self.wait_past(0)
        for control in ("[data-sound-mark]", "[data-sound-insert]", "[data-mark-edit]"):
            expect(page.locator(control)).to_be_hidden()

    def test_a_sound_waits_in_files_for_processing(self):
        from playwright.sync_api import expect

        page = self.page
        page.evaluate("() => { prksNavigate('#/processing-files'); }")
        page.locator("[data-processing-picker]").set_input_files(
            [{"name": "Interview.wav", "mimeType": "audio/wav", "buffer": _sound()}])
        card = page.locator("[data-processing-item-id]")
        expect(card).to_contain_text("WAV")
        sound = card.locator("[data-processing-sound]")
        page.wait_for_function("() => Math.round(document.querySelector('[data-processing-sound]')?.duration) === 600")
        self.assertTrue(sound.is_visible())
        card.locator("[data-processing-import]").click()
        expect(card).to_have_count(0)
        work = library_for(self.server).query("SELECT id FROM prks.works WHERE title = 'Interview'")[0]["id"]
        page.evaluate("id => { prksNavigate('#/works/' + id); }", work)
        expect(self.play).to_be_visible()

    def test_a_library_restored_from_a_backup_without_recordings_names_the_missing_one(self):
        from playwright.sync_api import expect

        page, work = self.page, self.add()
        page.locator("button.settings-btn").click()
        page.locator("#prks-settings-tab-backup").click()
        without = page.get_by_role("switch", name="Leave out recordings and videos")
        without.press("Space")
        expect(without).to_be_checked()
        with page.expect_download(timeout=120000) as made:
            page.locator("#prks-backup-download-btn").click()
        archive = os.path.join(self.server.storage_root, os.pardir, "small.prks-backup")
        made.value.save_as(archive)
        self.assertLess(os.path.getsize(archive), len(_sound()))
        expect(page.locator("#prks-backup-last")).to_contain_text("It was made without 1 recording or video.")

        # Another server never had the recording.
        sounds = [os.path.join(folder, name) for folder, _, names in os.walk(self.server.storage_root)
                  for name in names if name.endswith(".wav")]
        self.assertEqual(len(sounds), 1)
        os.unlink(sounds[0])
        page.locator("#prks-backup-file-input").set_input_files(archive)
        page.locator("#prks-backup-verify-btn").click()
        page.locator("#prks-backup-restore-btn").click(timeout=60000)
        note = page.locator("#prks-restore-confirm-modal [data-prks-left-out]")
        note.get_by_text("Show which entries").click()
        expect(note.get_by_role("listitem")).to_have_text(["Interview"])
        page.locator("#prks-restore-confirm-input").fill("RESTORE")
        with page.expect_navigation(timeout=120000):
            page.locator("#prks-restore-confirm-submit:not([disabled])").click()
        done = page.get_by_role("alertdialog", name="Library restored")
        expect(done).to_contain_text("1 recording or video was not in the backup.")
        done.get_by_role("button", name="OK").click()

        page.locator("button.settings-btn").click()
        page.locator("#prks-settings-tab-storage").click()
        page.locator("#prks-storage-left-out").get_by_role("link", name="Interview").click()
        page.wait_for_function("(id) => prksGetFocusedTabContext()?.getEntity('work')?.id === id", arg=work)
        expect(page.locator("[data-sound-left-out]")).to_be_visible()
        expect(self.play).to_be_disabled()


if __name__ == "__main__":
    unittest.main()
