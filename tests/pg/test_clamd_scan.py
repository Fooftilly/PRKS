"""The malware scan against a real clamd (``backend.domain.objects.malware_scan``).

It needs no database. It lives here because the PostgreSQL helper jobs
install clamd. The clamd is disposable: it loads one test signature, never
the ClamAV databases, and listens on a unix socket in a temporary directory.
"""

from __future__ import annotations

import hashlib
import io
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from unittest import mock

import pymupdf

from backend.domain.objects import malware_scan
from backend.domain.objects.malware_scan import ClamdAddress, ClamdScanner, ScanResult, Verdict
from backend.storage.objects import NAMESPACE_ASSET_OBJECTS, LocalFilesystemStorage, StorageKey

CLAMD = shutil.which("clamd") or ("/usr/sbin/clamd" if os.path.exists("/usr/sbin/clamd") else None)
SIGNATURE = "Prks.Test.Synthetic"
FLAGGED = b"%PDF-1.7\n% PRKS synthetic malware test file, harmless\n%%EOF\n"
STREAM_LIMIT = 1024 * 1024
FILE_LIMIT = 256 * 1024


@unittest.skipUnless(CLAMD, "clamd is not installed")
class RealClamdTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.dir = tempfile.mkdtemp(prefix="prks-clamd-")
        database = os.path.join(cls.dir, "db")
        os.mkdir(database)
        with open(os.path.join(database, "prks-test.hdb"), "w", encoding="ascii") as handle:
            handle.write(f"{hashlib.md5(FLAGGED).hexdigest()}:{len(FLAGGED)}:{SIGNATURE}\n")  # nosec B324 - ClamAV hash signature format
        cls.socket = os.path.join(cls.dir, "clamd.sock")
        config = os.path.join(cls.dir, "clamd.conf")
        with open(config, "w", encoding="ascii") as handle:
            handle.write(f"Foreground yes\nLocalSocket {cls.socket}\nDatabaseDirectory {database}\n"
                         f"StreamMaxLength {STREAM_LIMIT}\nMaxFileSize {FILE_LIMIT}\nAlertExceedsMax yes\nAlertEncryptedDoc yes\n"
                         f"AlertEncryptedArchive yes\nLogFile {os.path.join(cls.dir, 'clamd.log')}\n"
                         f"PidFile {os.path.join(cls.dir, 'clamd.pid')}\nTemporaryDirectory {cls.dir}\n")
        cls.process = subprocess.Popen([CLAMD or "clamd", "--config-file", config],  # nosec B603 - test-only fixed argv
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 60
        while not os.path.exists(cls.socket):
            if cls.process.poll() is not None or time.monotonic() > deadline:
                cls.tearDownClass()
                raise AssertionError("clamd did not start")
            time.sleep(0.1)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.process.terminate()
        try:
            cls.process.wait(10)
        except subprocess.TimeoutExpired:
            cls.process.kill()
        shutil.rmtree(cls.dir, True)

    def scanner(self) -> ClamdScanner:
        return ClamdScanner(ClamdAddress("unix", path=self.socket), 30)

    def test_a_signature_match_is_detected(self) -> None:
        self.assertEqual(self.scanner().scan(io.BytesIO(FLAGGED)),
                         ScanResult(Verdict.DETECTED, "clamd", f"{SIGNATURE}.UNOFFICIAL"))

    def test_other_bytes_are_clean(self) -> None:
        self.assertEqual(self.scanner().scan(io.BytesIO(FLAGGED + b"\n")).verdict, Verdict.CLEAN)

    def test_a_file_past_the_stream_limit_is_a_failed_scan(self) -> None:
        self.assertEqual(self.scanner().scan(io.BytesIO(b"%PDF-1.7\n" + b"0" * (2 * STREAM_LIMIT))).verdict,
                         Verdict.FAILED)

    def test_a_file_past_an_internal_scan_limit_is_a_failed_scan(self) -> None:
        result = self.scanner().scan(io.BytesIO(b"%PDF-1.7\n" + b"0" * (2 * FILE_LIMIT)))
        self.assertEqual(result.verdict, Verdict.FAILED)
        self.assertTrue((result.signature or "").startswith("Heuristics.Limits.Exceeded"), result)

    def test_a_password_protected_pdf_is_a_failed_scan(self) -> None:
        result = self.scanner().scan(io.BytesIO(encrypted_pdf()))
        self.assertEqual(result, ScanResult(Verdict.FAILED, "clamd", "Heuristics.Encrypted.PDF"))

    def screen(self, mode: malware_scan.Mode, content: bytes) -> ScanResult:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        storage = LocalFilesystemStorage(tmp.name)
        key = StorageKey(NAMESPACE_ASSET_OBJECTS, "upload.pdf")
        storage.put_new(key, lambda sink: sink.write(content))
        with mock.patch.object(malware_scan, "_settings", malware_scan.Settings(mode, self.scanner())):
            return malware_scan.screen(storage, key, context="test")

    def test_a_required_scan_refuses_the_stored_file(self) -> None:
        with self.assertRaises(malware_scan.MalwareRefused) as refused:
            self.screen(malware_scan.Mode.REQUIRED, FLAGGED)
        self.assertEqual(refused.exception.code, malware_scan.DETECTED_CODE)

    def test_only_a_required_scan_refuses_a_pdf_clamd_cannot_open(self) -> None:
        self.assertEqual(self.screen(malware_scan.Mode.ON, encrypted_pdf()).verdict, Verdict.FAILED)
        with self.assertRaises(malware_scan.MalwareRefused) as refused:
            self.screen(malware_scan.Mode.REQUIRED, encrypted_pdf())
        self.assertEqual((refused.exception.status, refused.exception.code), (503, malware_scan.INCOMPLETE_CODE))


def encrypted_pdf() -> bytes:
    document = pymupdf.open()
    document.new_page().insert_text((72, 72), "PRKS harmless test document")
    return document.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="synthetic", owner_pw="synthetic-owner")


if __name__ == "__main__":
    unittest.main()
