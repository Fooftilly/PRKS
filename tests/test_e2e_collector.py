"""Console classification without launching Chromium."""
from types import SimpleNamespace
import unittest

from tests.e2e.harness import PageCollector


class CollectorConsoleTests(unittest.TestCase):
    def test_only_revoked_blob_resource_error_is_suppressed(self):
        for url, message, ignored in (
            ('blob:http://localhost/id', 'Failed to load resource: net::ERR_FILE_NOT_FOUND', True),
            ('blob:http://localhost/id', 'Failed to load resource: net::ERR_FAILED', False),
            ('blob:http://localhost/id', 'ERR_FILE_NOT_FOUND', False),
            ('http://localhost/file', 'Failed to load resource: net::ERR_FILE_NOT_FOUND', False),
        ):
            with self.subTest(url=url, message=message):
                collector = PageCollector.__new__(PageCollector)
                collector.console_errors = []
                collector._on_console(SimpleNamespace(type='error', text=message, location={'url': url}))
                self.assertEqual(len(collector.console_errors), 0 if ignored else 1)


class StaleMaterializationNoticeTests(unittest.TestCase):
    PDF = '/api/works/W-1/pdf'
    LINE = 'Failed to load resource: the server responded with a status of 409 (Conflict)'

    def collector(self, responses, console):
        collector = PageCollector.__new__(PageCollector)
        collector.origin = 'http://127.0.0.1:1'
        collector.console_errors = []
        collector.pageerrors = []
        collector.failed_requests = []
        collector.http_5xx = []
        collector.external = []
        collector._pdf_posts = []
        collector._ann_posts = []
        collector._stale_pdf_paths = []
        for method, path, status, *code in responses:
            body = {'code': code[0] if code else 'ANNOTATION_MATERIALIZATION_STALE'}
            collector._on_response(SimpleNamespace(
                url='http://127.0.0.1:1' + path, status=status, request=SimpleNamespace(method=method),
                json=lambda body=body: body))
        for text, url in console:
            collector._on_console(SimpleNamespace(type='error', text=text, location={'url': url}))
        return collector

    def test_each_stale_pdf_answer_excuses_its_own_line(self):
        collector = self.collector(
            [('POST', self.PDF, 409)], [(self.LINE, 'http://127.0.0.1:1' + self.PDF)])
        collector.assert_clean()

    def test_a_second_line_without_its_own_answer_still_fails(self):
        line = (self.LINE, 'http://127.0.0.1:1' + self.PDF)
        collector = self.collector([('POST', self.PDF, 409)], [line, line])
        with self.assertRaises(AssertionError):
            collector.assert_clean()

    def test_another_conflict_still_fails(self):
        for responses, url in (
            ([], self.PDF),
            ([('POST', self.PDF, 409)], '/api/works/W-1/annotations'),
            ([('POST', '/api/works/W-2/pdf', 409)], self.PDF),
            ([('POST', self.PDF, 409, 'LIBRARY_EPOCH_CHANGED')], self.PDF),
        ):
            with self.subTest(responses=responses, url=url):
                collector = self.collector(responses, [(self.LINE, 'http://127.0.0.1:1' + url)])
                with self.assertRaises(AssertionError):
                    collector.assert_clean()
