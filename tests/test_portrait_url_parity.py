"""The durable store refuses exactly the portrait URLs the server refuses (#370).

A Person create is sent after its dialog closed, so the store checks the
portrait URL with the server's rule. Both run here on the same URLs.
"""

import ipaddress
import json
import pathlib
import random
import stringprep
import subprocess
import unittest
from unicodedata import ucd_3_2_0

from backend.media.person_image import PersonImageUrlError, normalize_person_image_url

ROOT = pathlib.Path(__file__).resolve().parents[1]

_JS = """
const store = require(process.argv[1] + '/frontend/js/local-store.js');
const urls = JSON.parse(require('fs').readFileSync(0).toString('utf8'));
process.stdout.write(JSON.stringify({
    accepted: urls.map(url => store.prksServerRuleRefusal('CREATE_PERSON', { image_url: url }) === null),
    networks: store.PRKS_LOCAL_PORTRAIT_NETWORKS,
}));
"""

URLS = [
    '', '   ', 'https://example.org/a.jpg', 'HTTP://Example.org/a.jpg', 'http://example.org',
    'https://example.org?x=1', 'https://example.org/a.jpg?size=2&x=%20',
    'https:///example.org/a.jpg', 'https://', 'http://:80/a', 'https://example.org:443/a',
    'http://example.org:80/a', 'https://example.org:80/a', 'http://example.org:8080/a',
    'https://example.org:/a', 'https://example.org:0443/a', 'https://example.org:x/a',
    'https://example.org:99999/a', 'javascript:alert(1)', 'ftp://example.org/a', 'data:image/png;base64,x',
    'https://user@example.org/a', 'https://user:pw@example.org/a', 'https://example.org/a#x',
    'https://example.org/a b', 'https://example.org/a\tb', 'https://exa\\mple.org/a', 'https://exa%41mple.org/a',
    'https://exa<mple.org/a', 'https://example..org/a', 'https://example.org./a', 'https://.example.org/a',
    'https://' + 'a' * 63 + '.org/a', 'https://' + 'a' * 64 + '.org/a', 'https://bücher.example/a',
    'https://пример.рф/a', 'https://例え.テスト/a', 'https://' + 'ü' * 60 + '.de/a',
    'https://8.8.8.8/a', 'https://1.1.1.1:443/a', 'https://10.0.0.1/a', 'https://127.0.0.1/a',
    'https://169.254.1.1/a', 'https://172.16.5.4/a', 'https://192.168.1.1/a', 'https://100.64.0.1/a',
    'https://192.0.0.9/a', 'https://192.0.0.10/a', 'https://192.0.0.11/a', 'https://192.0.2.1/a',
    'https://198.18.0.1/a', 'https://224.0.0.1/a', 'https://240.0.0.1/a', 'https://255.255.255.255/a',
    'https://0.0.0.0/a', 'https://01.2.3.4/a', 'https://1.2.3/a', 'https://1.2.3.256/a', 'https://1.2.3.4.5/a',
    'https://[2606:4700:4700::1111]/a', 'https://[2606:4700:4700::1111]:443/a', 'https://[::1]/a',
    'https://[::]/a', 'https://[fe80::1]/a', 'https://[fec0::1]/a', 'https://[fc00::1]/a', 'https://[ff02::1]/a',
    'https://[2001:db8::1]/a', 'https://[2001:4:112::1]/a', 'https://[2001:20::1]/a', 'https://[2002::1]/a',
    'https://[::ffff:8.8.8.8]/a', 'https://[::ffff:10.0.0.1]/a', 'https://[64:ff9b::8.8.8.8]/a',
    'https://[1:2:3:4:5:6:7:8]/a', 'https://[1:2:3:4:5:6:7:8:9]/a', 'https://[1::2::3]/a', 'https://[:1:2]/a',
    'https://[12345::1]/a', 'https://[::1.2.3.4]/a', 'https://[1.2.3.4]/a', 'https://[v1.abc]/a',
    'https://[2606:4700::1/a', 'https://2606:4700::1]/a', 'https://[2606:4700::1%25eth0]/a',
    'https://ab[2606:4700::1]/a', 'https://[2606:4700::1]x/a', 'https://[2606:4700::1]:80/a',
]


# Unicode hosts: Python's urlsplit NFKC check, its str.strip set, and the
# IDNA 2003 codec (nameprep, bidi, ACE prefix, punycode length).
URLS += [
    'https://example\uff1aorg.example/a.jpg', 'https://\u2100.example/a', 'https://a\uff0fb.example/a',
    'https://' + '\u00df' * 32 + '.de/a', 'https://' + '\u00df' * 31 + '.de/a', 'https://' + '\u00fc' * 56 + '.de/a',
    'https://' + '\u00fc' * 57 + '.de/a', 'https://b\u00fccher\u3002example/a', 'https://b\u00fccher\uff0eexample\uff61/a',
    'https://B\u00dcCHER.example/a', 'https://\u0130stanbul.example/a', 'https://\u212aelvin.example/a',
    'https://\ufb00.example/a', 'https://e\u0301.example/a', 'https://\u2121.example/a', 'https://\u00ad.example/a',
    'https://a\u00adb.example/a', 'https://xn--b\u00fccher.example/a', 'https://xn--bcher-kva.example/a',
    'https://\u05d0\u05d1.example/a', 'https://\u05d0a\u05d1.example/a', 'https://\u05d01.example/a',
    'https://\u0627\u0644\u0639\u0631\u0628\u064a\u0629.example/a', 'https://\u0661\u0662.example/a',
    'https://\U0001f600.example/a', 'https://a\U0001f600\u0301.example/a', 'https://\ue000.example/a',
    'https://\u0340.example/a', 'https://\u200b.example/a', 'https://\u2ff0.example/a', 'https://\ufffd.example/a',
    'https://\uff11.\uff12.\uff13.\uff14/a', 'https://\uff21\uff22.example/a', 'https://\u3002/a',
    'https://a\u3002\u3002b/a', 'https://\U0002f868.example/a', 'https://\U0002f9bf.example/a',
    '\ufeffhttps://example.org/a', 'https://example.org/a\ufeff', '\x85https://example.org/a',
    'https://example.org/a\x85', '\u3000https://example.org/a\u2028', 'https://exa\u200ample.org/a',
    'https://example.org:' + '0' * 4297 + '443/a', 'https://example.org:' + '0' * 4298 + '443/a',
    'https://example.org/' + 'a' * 2028, 'https://example.org/' + 'a' * 2029,
    'https://example.org/' + '\u00fc' * 1014, 'https://example.org/' + '\u00fc' * 1015,
    ' https://example.org/' + 'a' * 2028 + ' ', 'https://example.org/\ud800', 'https://example.org/\udc00a',
    'https://example.org/\U0001f600',
]


# IDNA 2003 refuses all of them by one table (stringprep C.3).
PRIVATE_USE = ((0xe000, 0xf8ff), (0xf0000, 0xffffd), (0x100000, 0x10fffd))


def store_answers(urls):
    proc = subprocess.run(['node', '-e', _JS, str(ROOT)], input=json.dumps(urls),
                          cwd=ROOT, capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(proc.stdout + proc.stderr)
    answers = json.loads(proc.stdout)
    if len(answers['accepted']) != len(urls):
        raise AssertionError('%d answers for %d URLs' % (len(answers['accepted']), len(urls)))
    return answers


def server_accepts(url):
    try:
        normalize_person_image_url(url)
    except PersonImageUrlError:
        return False
    return True


def unicode_32_code_points():
    for cp in range(0x80, 0x110000):
        if not 0xD800 <= cp <= 0xDFFF and not stringprep.in_table_a1(chr(cp)):
            yield chr(cp)


class PortraitUrlParityTests(unittest.TestCase):
    def assertSameAnswers(self, urls):
        store = store_answers(urls)['accepted']
        differ = [url for url, answer in zip(urls, store) if answer != server_accepts(url)]
        self.assertEqual(differ[:20], [], '%d of %d URLs differ' % (len(differ), len(urls)))

    def assertSameLabelAnswers(self, labels):
        """Like assertSameAnswers, for `https://<label>.example/a`. The server
        reads each label of a host alone, so one host proves all the labels
        the store accepts in it."""
        store = store_answers(['https://' + label + '.example/a' for label in labels])['accepted']
        one_by_one = [label for label, answer in zip(labels, store) if not answer]
        accepted = [label for label, answer in zip(labels, store) if answer]
        for start in range(0, len(accepted), 200):
            group = accepted[start:start + 200]
            if not server_accepts('https://' + '.'.join(group) + '.example/a'):
                one_by_one += group
        store_accepts = set(accepted)
        differ = [label for label in one_by_one
                  if (label in store_accepts) != server_accepts('https://' + label + '.example/a')]
        self.assertEqual(differ[:20], [], '%d of %d labels differ' % (len(differ), len(labels)))

    def test_the_store_and_the_server_agree_on_every_url(self):
        accepted = store_answers(URLS)['accepted']
        for url, store in zip(URLS, accepted):
            with self.subTest(url=url):
                self.assertEqual(store, server_accepts(url))

    def test_every_unicode_32_character_in_a_host(self):
        """Each character IDNA 2003 knows, alone and inside a label."""
        private = [chr(cp) for start, end in PRIVATE_USE for cp in range(start, end + 1)]
        self.assertFalse(any(store_answers(['https://' + ch + '.example/a' for ch in private])['accepted']))
        for edge in {cp for area in PRIVATE_USE for cp in area}:
            self.assertFalse(server_accepts('https://' + chr(edge) + '.example/a'))
        chars = [ch for ch in unicode_32_code_points() if not stringprep.in_table_c3(ch)]
        self.assertSameLabelAnswers(chars)
        composing = [ch for ch in chars if ucd_3_2_0.decomposition(ch) or ucd_3_2_0.combining(ch)]
        self.assertSameLabelAnswers(['a' + ch + '\u0301b' for ch in composing])

    def test_mixed_labels_near_the_length_limit(self):
        rng = random.Random(370)
        pools = [
            [chr(cp) for cp in range(0x61, 0x7b)] + ['-', '0', '9'],
            [chr(cp) for cp in range(0xc0, 0x250)],
            [chr(cp) for cp in range(0x391, 0x3ca)] + [chr(cp) for cp in range(0x410, 0x450)],
            [chr(cp) for cp in range(0x4e00, 0x4e80)] + [chr(cp) for cp in range(0x3041, 0x3097)],
            [chr(cp) for cp in range(0x5d0, 0x5eb)] + [chr(cp) for cp in range(0x621, 0x64b)] + ['1', '\u0660'],
            [chr(cp) for cp in range(0x300, 0x370)] + [chr(cp) for cp in range(0xac00, 0xac40)],
            [chr(cp) for cp in range(0x10400, 0x10450)] + ['\U0001f600', '\u2121', '\ufb01'],
        ]
        urls = []
        for _ in range(3000):
            alphabet = sum(rng.sample(pools, rng.randint(1, 3)), [])
            label = ''.join(rng.choice(alphabet) for _ in range(rng.randint(1, 60)))
            urls.append('https://' + label + '.example/a')
        self.assertSameAnswers(urls)

    def test_a_huge_pasted_label_is_refused_without_an_error(self):
        urls = ['https://' + ch * 500000 + '.example/a' for ch in ('\u00fc', '\u00df', '\u00ad\u00fc')]
        self.assertEqual(store_answers(urls)['accepted'], [False, False, False])
        self.assertFalse(any(server_accepts(url) for url in urls))

    def test_the_store_networks_are_pythons(self):
        networks = store_answers([])['networks']
        v4 = getattr(ipaddress, '_IPv4Constants')
        v6 = getattr(ipaddress, '_IPv6Constants')

        def names(nets):
            return [str(net) for net in nets]

        self.assertEqual(networks['ipv4'], {
            'public': [str(v4._public_network)],
            'private': names(v4._private_networks),
            'privateExceptions': names(v4._private_networks_exceptions),
            'multicast': [str(v4._multicast_network)],
            'loopback': [str(v4._loopback_network)],
            'linkLocal': [str(v4._linklocal_network)],
            'reserved': [str(v4._reserved_network)],
        })
        self.assertEqual(networks['ipv6'], {
            'private': names(v6._private_networks),
            'privateExceptions': names(v6._private_networks_exceptions),
            'multicast': [str(v6._multicast_network)],
            'siteLocal': [str(v6._sitelocal_network)],
            'linkLocal': [str(v6._linklocal_network)],
            'reserved': names(v6._reserved_networks),
        })


if __name__ == '__main__':
    unittest.main()
