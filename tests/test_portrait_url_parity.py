"""The durable store refuses exactly the portrait URLs the server refuses (#370).

A Person create is sent after its dialog closed, so the store checks the
portrait URL with the server's rule. Both run here on the same URLs.
"""

import ipaddress
import json
import pathlib
import subprocess
import unittest

from backend.media.person_image import PersonImageUrlError, normalize_person_image_url

ROOT = pathlib.Path(__file__).resolve().parents[1]

_JS = """
const store = require(process.argv[1] + '/frontend/js/local-store.js');
const urls = JSON.parse(process.argv[2]);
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


def store_answers(urls):
    proc = subprocess.run(['node', '-e', _JS, str(ROOT), json.dumps(urls)],
                          cwd=ROOT, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise AssertionError(proc.stdout + proc.stderr)
    return json.loads(proc.stdout)


def server_accepts(url):
    try:
        normalize_person_image_url(url)
    except PersonImageUrlError:
        return False
    return True


class PortraitUrlParityTests(unittest.TestCase):
    def test_the_store_and_the_server_agree_on_every_url(self):
        accepted = store_answers(URLS)['accepted']
        for url, store in zip(URLS, accepted):
            with self.subTest(url=url):
                self.assertEqual(store, server_accepts(url))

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
