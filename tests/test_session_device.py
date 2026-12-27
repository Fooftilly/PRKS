"""The browser and the system that a session shows, from the User-Agent header."""

from __future__ import annotations

import unittest

from backend.domain.identity.session_device import DeviceNameRefused, device_name, device_of

_WEBKIT = "AppleWebKit/537.36 (KHTML, like Gecko)"
_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"
_CASES = (
    (f"Mozilla/5.0 (X11; Linux x86_64) {_WEBKIT} Chrome/150.0.0.0 Safari/537.36", "Chrome", "Linux"),
    (f"Mozilla/5.0 (Windows NT 10.0; Win64; x64) {_WEBKIT} Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0", "Edge", "Windows"),
    (f"{_MAC} {_WEBKIT} Chrome/150.0.0.0 Safari/537.36 OPR/120.0.0.0", "Opera", "macOS"),
    (f"{_MAC} AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15", "Safari", "macOS"),
    ("Mozilla/5.0 (Android 16; Mobile; rv:145.0) Gecko/145.0 Firefox/145.0", "Firefox", "Android"),
    (f"Mozilla/5.0 (Linux; Android 10; K) {_WEBKIT} SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36",
     "Samsung Internet", "Android"),
    (f"Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) {_WEBKIT} Chrome/150.0.0.0 Safari/537.36", "Chrome", "ChromeOS"),
    ("Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) "
     "CriOS/150.0.0.0 Mobile/15E148 Safari/604.1", "Chrome", "iPhone"),
    ("Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/145.0 "
     "Mobile/15E148 Safari/605.1.15", "Firefox", "iPad"),
    ("curl/8.0", None, None),
    ("", None, None),
)


class SessionDeviceTests(unittest.TestCase):
    def test_the_header_gives_a_browser_and_a_system(self) -> None:
        for header, browser, system in _CASES:
            with self.subTest(header=header):
                device = device_of(header, None)
                self.assertEqual((device.browser, device.system), (browser, system))

    def test_only_a_boolean_says_whether_the_device_is_trusted(self) -> None:
        self.assertEqual([device_of("", value).trusted for value in (True, False, None, 1, "true")],
                         [True, False, None, None, None])

    def test_a_name_is_trimmed_and_an_empty_one_is_none(self) -> None:
        self.assertEqual([device_name(value) for value in (" Laptop ", "  ", "", None)], ["Laptop", None, None, None])
        self.assertEqual(device_name("x" * 60), "x" * 60)
        for value in ("x" * 61, "two\nlines", "\u202eright", 5, ["a"]):
            with self.subTest(value=value), self.assertRaises(DeviceNameRefused):
                device_name(value)
