import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SYNCED = ('title', 'status', 'doc_type', 'thumb_page', 'author_text', 'year',
          'published_date', 'abstract', 'publisher', 'location', 'edition', 'journal',
          'volume', 'issue', 'pages', 'isbn', 'doi', 'source_url', 'citation_style',
          'language', 'my_summary', 'copy_kind', 'copy_place', 'borrowed_until',
          'quote_permission', 'archive_name', 'archive_collection', 'archive_box', 'archive_folder')
# Nothing user-editable remains outside the registry. `provider`, `provider_id`
# and `source_kind` are canonical VIDEO IDENTITY, which is an aggregate rather
# than a set of field-scoped scalars -- see work-source-identity.md.
DEFERRED = ('provider', 'provider_id', 'source_kind')

_REGISTRY_JS = """
require(process.argv[1] + '/frontend/js/date-format.js');
require(process.argv[1] + '/frontend/js/work-metadata-state.js');
process.stdout.write(JSON.stringify({
    fields: globalThis.PRKS_SYNCED_WORK_FIELDS,
    citationStyles: globalThis.PRKS_CITATION_STYLE_IDS,
    languages: globalThis.PRKS_WORK_LANGUAGES,
    styleValues: ['', 'apa', 'custom-' + 'a'.repeat(32), 'custom-x', 'harvard1', 'custom-' + 'A'.repeat(32)]
        .map(value => globalThis.prksWorkFieldToCanonical('citation_style', value)),
    projections: globalThis.PRKS_SYNCED_WORK_FIELD_PROJECTIONS,
    summary: globalThis.PRKS_WORK_SUMMARY_FIELDS,
    byteLimited: Array.from(globalThis.PRKS_BYTE_LIMITED_WORK_FIELDS),
    statuses: globalThis.PRKS_WORK_STATUSES,
    byteLimits: globalThis.PRKS_WORK_FIELD_BYTE_LIMITS,
    storeLimits: require(process.argv[1] + '/frontend/js/local-store.js')
        .PRKS_LOCAL_WORK_FIELD_VALUE_BYTES,
}));
"""


def client_registries():
    """The registries the client actually EXPORTS, not how its source is
    formatted. Slicing the module text for `const X = Object.freeze([` broke
    twice on ordinary edits -- a wrapped line, and a semicolon inside a
    comment -- which is a test failing for a reason the code is not
    responsible for."""
    import json
    proc = subprocess.run(['node', '-e', _REGISTRY_JS, str(ROOT)],
                          cwd=ROOT, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise AssertionError(proc.stdout + proc.stderr)
    return json.loads(proc.stdout)


class WorkMetadataSyncFrontendTests(unittest.TestCase):
    def test_runtime_selftests(self):
        result = subprocess.run(['node', str(ROOT / 'tests/browser/run_work_metadata_sync_selftest.js')],
                                cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_client_and_server_agree_on_the_synchronized_field_set(self):
        """Two registries that drift would mean the editor offering a field the
        server refuses, or silently online-only saving one it would accept."""
        from backend.domain.works import metadata_rules
        self.assertEqual(sorted(client_registries()['fields']),
                         sorted(metadata_rules.SYNCED_FIELDS))
        self.assertEqual(sorted(metadata_rules.SYNCED_FIELDS), sorted(SYNCED))

    def test_client_and_server_agree_on_the_citation_styles(self):
        from backend.domain.works.citation_styles import CITATION_STYLES
        self.assertEqual(client_registries()['citationStyles'], list(CITATION_STYLES))

    def test_client_and_server_agree_on_the_languages(self):
        from backend.domain.works.languages import LANGUAGES
        self.assertEqual(client_registries()['languages'], list(LANGUAGES))

    def test_client_and_server_accept_the_same_citation_style_values(self):
        """An imported style's id passes by shape on both sides (#41)."""
        from backend.domain.works import metadata_rules
        values = ['', 'apa', 'custom-' + 'a' * 32, 'custom-x', 'harvard1', 'custom-' + 'A' * 32]
        expected = [v if metadata_rules.is_valid_field_value('citation_style', v) else None for v in values]
        self.assertEqual(client_registries()['styleValues'], expected)
        self.assertEqual(expected, ['', 'apa', 'custom-' + 'a' * 32, None, None, None])

    def test_high_fan_out_fields_are_not_synchronized(self):
        """These need their pending values to propagate through several cached
        read models, which is a separate milestone -- not a quiet addition."""
        from backend.domain.works import metadata_rules
        for field in DEFERRED:
            self.assertNotIn(field, metadata_rules.SYNCED_FIELDS, field)

    def test_client_and_server_agree_on_which_fields_reach_another_projection(self):
        """A field the server thinks is Work-detail-only, but the client
        overlays into a list -- or the reverse -- is a silent coherence bug:
        one side reconciles a cached projection the other never updates."""
        from backend.domain.works import metadata_rules
        client = client_registries()
        server = metadata_rules.FIELD_PROJECTIONS
        self.assertEqual(sorted(client['projections']), sorted(server))
        for field, domains in server.items():
            self.assertEqual(list(client['projections'][field]), list(domains), field)
        self.assertEqual(server['publisher'], ('works-browse', 'recently-added'))
        self.assertEqual(server['abstract'], ('works-browse',))
        # Every Work card shows a year, a Status badge and a credit line, and
        # Status additionally decides Progress group membership -- so all four
        # reach every browse catalog.
        for field in ('year', 'published_date', 'status', 'author_text', 'thumb_page',
                      'doc_type', 'title', 'source_url', 'copy_kind'):
            self.assertEqual(server[field], ('works-browse', 'recent', 'recently-added'), field)
        # And nothing else claims a projection on either side.
        for field in SYNCED:
            if field not in ('publisher', 'abstract', 'year', 'published_date',
                             'status', 'author_text', 'thumb_page', 'doc_type', 'title',
                             'source_url', 'copy_kind'):
                self.assertNotIn(field, client['projections'], field)
                self.assertNotIn(field, server, field)

    def test_thumb_page_codecs_agree_across_the_boundary(self):
        """The client and the server decide separately what a page number is.
        If they disagree, one of them accepts a value the other refuses --
        which is the split contract the whole architecture removes."""
        import json
        from backend.domain.works import metadata_rules
        server = metadata_rules.codec_for('thumb_page')
        cases = ['', '1', '3', '003', ' 3 ', '  ', '0', '-1', '1.5', 'abc',
                 '3abc', '+3', '\uff13', '1_0', '1e3', '٣', '2147483647', '2147483648',
                 '9007199254740993']
        js = """
        require(process.argv[1] + '/frontend/js/date-format.js');
        require(process.argv[1] + '/frontend/js/work-metadata-state.js');
        const out = {};
        for (const v of JSON.parse(process.argv[2])) {
            out[v] = [globalThis.prksWorkFieldToCanonical('thumb_page', v),
                      globalThis.prksWorkFieldToEntity('thumb_page', v)];
        }
        process.stdout.write(JSON.stringify(out));
        """
        proc = subprocess.run(['node', '-e', js, str(ROOT), json.dumps(cases)],
                              cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        client = json.loads(proc.stdout)
        for value in cases:
            with self.subTest(value=value):
                accepted = server.is_valid_wire(value)
                canonical, entity = client[value]
                self.assertEqual(canonical is not None, accepted,
                                 '%r: client accepts=%s server accepts=%s'
                                 % (value, canonical is not None, accepted))
                if accepted:
                    self.assertEqual(canonical, server.to_wire(server.to_database(value)))
                    self.assertEqual(entity, server.to_database(value))

    def test_video_identity_columns_are_deliberately_not_field_scoped(self):
        """`prksYoutubeEmbedUrl` short-circuits on `provider_id`, so changing a
        video's URL alone would move the stored value while the video that
        plays stays the same. Identity is an aggregate; only PROVENANCE is
        field-scoped, and the server refuses a field-scoped write to a video
        Work's URL."""
        from backend.domain.works import metadata_rules
        for field in ('provider', 'provider_id', 'source_kind'):
            self.assertNotIn(field, metadata_rules.SYNCED_FIELDS, field)
            self.assertNotIn(field, client_registries()['fields'], field)
        self.assertEqual(metadata_rules.FIELD_KIND_GUARDS, {'source_url': 'video'})

    def test_every_byte_limit_is_one_number_on_every_path(self):
        """A value savable online and refused offline -- or accepted by the
        editor and rejected by the durable store -- is the split contract that
        moving a field to local-first removes. Three registries hold these
        numbers (server, client, durable store) and all three must agree."""
        from backend.domain.works import metadata_rules
        client = client_registries()
        server = dict(metadata_rules.BYTE_LIMITS)
        self.assertEqual(server, {'abstract': 1024 * 1024, 'author_text': 64 * 1024,
                                  'title': 64 * 1024, 'source_url': 64 * 1024, 'my_summary': 64 * 1024})
        self.assertEqual(client['byteLimits'], server, 'client registry drifted')
        self.assertEqual(client['storeLimits'], server, 'durable store registry drifted')
        # The byte-limited SET is derived from the registry, never listed twice.
        self.assertEqual(sorted(client['byteLimited']), sorted(server))
        self.assertEqual(sorted(metadata_rules.BYTE_LIMITED_FIELDS), sorted(server))
        # And each one is the field's entry in the size registry too.
        for field, limit in server.items():
            self.assertEqual(metadata_rules.SYNCED_FIELDS[field], limit, field)

    def test_a_conflict_result_never_carries_a_byte_limited_value(self):
        """The durable row bounds a structured result to 2 KB; a conflict the
        browser cannot store is a conflict the user never sees."""
        from backend.domain.works import metadata_rules
        self.assertEqual(
            sorted(metadata_rules.disagreement('abstract', 'a' * 5000, 'b' * 5000)),
            ['current_bytes', 'current_preview', 'requested_bytes'])
        self.assertEqual(
            sorted(metadata_rules.disagreement('doi', '10.1/a', '10.1/b')),
            ['current_value', 'requested_value'])

    def test_summary_field_registries_agree(self):
        from backend.domain.works import metadata_rules
        self.assertEqual(sorted(client_registries()['summary']),
                         sorted(metadata_rules.SUMMARY_FIELDS))
        self.assertEqual(sorted(metadata_rules.SUMMARY_FIELDS),
                         ['author_text', 'copy_kind', 'doc_type', 'published_date', 'publisher',
                          'source_url', 'status', 'thumb_page', 'title', 'year'])
        for field in metadata_rules.SUMMARY_FIELDS:
            self.assertIn(field, metadata_rules.SYNCED_FIELDS, field)

