"""HTTP server settings, read once at startup (#1329).

PRKS serves HTTP with Uvicorn only. ``PRKS_HTTP_THREADS`` bounds the threads
that run PRKS request work. ``PRKS_TLS_CERT_FILE`` and ``PRKS_TLS_KEY_FILE``
(set together) make the server speak HTTPS itself (#1339); the pair is loaded
once here, so an unusable pair refuses to start, and a renewed certificate
takes effect only after a restart. The server accepts TLS 1.2 and 1.3 only,
with forward-secret AEAD suites, and refuses a certificate whose key is
weaker than 128 bits. Invalid values refuse to start; nothing
falls back silently. Errors name the variable, never a path or file contents.
"""

from __future__ import annotations

import os
import re
import ssl
import tempfile
from dataclasses import dataclass
from typing import Mapping, Optional

ENV_THREADS = "PRKS_HTTP_THREADS"
ENV_TLS_CERT_FILE = "PRKS_TLS_CERT_FILE"
ENV_TLS_KEY_FILE = "PRKS_TLS_KEY_FILE"

DEFAULT_THREADS = 16
MIN_THREADS = 1
MAX_THREADS = 256

# TLS 1.2 only; TLS 1.3 suites are all forward-secret AEAD and are not set here.
TLS12_CIPHERS = "ECDHE+AESGCM:ECDHE+CHACHA20"

_PEM_CERTIFICATE = re.compile(rb"-----BEGIN CERTIFICATE-----.+?-----END CERTIFICATE-----", re.S)


class HttpSettingsError(ValueError):
    """An invalid HTTP server setting; ``message`` names the variable and the fix."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


def _readable(variable: str, path: str) -> None:
    # A regular file only: opening a FIFO (or a device) could block startup.
    if not os.path.isfile(path):
        raise HttpSettingsError(f"{variable} names a file PRKS cannot read.")
    try:
        with open(path, "rb"):
            pass
    except OSError:
        raise HttpSettingsError(f"{variable} names a file PRKS cannot read.") from None


def _no_passphrase() -> str:
    # Asked only for an encrypted key (even one with an empty passphrase).
    # Uvicorn loads the key with no password, so OpenSSL would prompt on the
    # terminal at startup: refuse it here instead.
    raise ValueError("encrypted private key")


def tls_configured(env: Mapping[str, str]) -> bool:
    """Whether ``env`` asks for PRKS's own TLS; :meth:`HttpServerSettings.from_env` checks the pair."""
    return bool(env.get(ENV_TLS_CERT_FILE, "").strip() or env.get(ENV_TLS_KEY_FILE, "").strip())


def _tls_files(env: Mapping[str, str]) -> tuple[Optional[str], Optional[str]]:
    cert = env.get(ENV_TLS_CERT_FILE, "").strip()
    key = env.get(ENV_TLS_KEY_FILE, "").strip()
    if not cert and not key:
        return None, None
    if not cert or not key:
        missing = ENV_TLS_CERT_FILE if not cert else ENV_TLS_KEY_FILE
        raise HttpSettingsError(
            f"{ENV_TLS_CERT_FILE} and {ENV_TLS_KEY_FILE} must be set together; {missing} is not set."
        )
    _readable(ENV_TLS_CERT_FILE, cert)
    _readable(ENV_TLS_KEY_FILE, key)
    server_tls_context(cert, key)
    return cert, key


def server_tls_context(cert: str, key: str) -> ssl.SSLContext:
    """:func:`served_tls_context` without the chain."""
    return served_tls_context(cert, key)[0]


def served_tls_context(cert: str, key: str) -> tuple[ssl.SSLContext, bytes]:
    """The context PRKS serves HTTPS with: TLS 1.2 or 1.3, forward-secret AEAD suites only.

    The certificate file is read once; the key strength is checked on the
    same bytes the context serves, and the key must match them. Each listener
    calls this, so a renewed certificate is checked when it is loaded.
    Returns the context and the chain bytes it serves. Raises
    :class:`HttpSettingsError`, which names no path.
    """
    try:
        with open(cert, "rb") as handle:
            chain = handle.read()
    except OSError:
        raise HttpSettingsError(f"{ENV_TLS_CERT_FILE} cannot be read.") from None
    leaf = _PEM_CERTIFICATE.search(chain)
    try:
        with tempfile.TemporaryDirectory(prefix="prks-tls-") as directory:
            chain_file = os.path.join(directory, "chain.pem")
            leaf_file = os.path.join(directory, "leaf.pem")
            try:
                with open(chain_file, "wb") as handle:
                    handle.write(chain)
                with open(leaf_file, "wb") as handle:
                    handle.write(leaf.group(0) + b"\n" if leaf else b"")
                context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                context.minimum_version = ssl.TLSVersion.TLSv1_2
                context.set_ciphers(TLS12_CIPHERS)
                context.load_cert_chain(chain_file, key, password=_no_passphrase)
                strong = leaf is not None and _leaf_key_is_strong(leaf_file, key)
            except (ssl.SSLError, OSError, ValueError):
                raise HttpSettingsError(
                    f"{ENV_TLS_CERT_FILE} and {ENV_TLS_KEY_FILE} are not a matching PEM certificate "
                    "and unencrypted private key."
                ) from None
    except OSError:
        # Creating or removing the directory.
        raise HttpSettingsError(f"PRKS cannot stage {ENV_TLS_CERT_FILE} in its temporary directory.") from None
    if not strong:
        raise HttpSettingsError(
            f"{ENV_TLS_CERT_FILE} names a certificate with a key weaker than 128 bits. "
            "Use an RSA key of at least 3072 bits or an EC key of at least 256 bits (P-256)."
        )
    return context, chain


def _leaf_key_is_strong(leaf_file: str, key: str) -> bool:
    # OpenSSL security level 3 refuses an end-entity key below 128-bit
    # strength. Only the leaf is loaded: the level also refuses a 2048-bit RSA
    # intermediate, which public CAs still issue from.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.set_ciphers("DEFAULT:@SECLEVEL=3")
    try:
        context.load_cert_chain(leaf_file, key, password=_no_passphrase)
    except ssl.SSLError:
        return False
    return True


@dataclass(frozen=True)
class HttpServerSettings:
    threads: int = DEFAULT_THREADS
    # PEM paths; both set or both None (``from_env`` checks they load).
    tls_cert_file: Optional[str] = None
    tls_key_file: Optional[str] = None

    @property
    def tls(self) -> bool:
        return self.tls_cert_file is not None

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> "HttpServerSettings":
        raw_threads = env.get(ENV_THREADS, "").strip()
        threads = DEFAULT_THREADS
        if raw_threads:
            if not (raw_threads.isascii() and raw_threads.isdigit()) or len(raw_threads) > 4:
                raise HttpSettingsError(
                    f"{ENV_THREADS} must be a whole number from {MIN_THREADS} to {MAX_THREADS}."
                )
            threads = int(raw_threads)
            if not MIN_THREADS <= threads <= MAX_THREADS:
                raise HttpSettingsError(
                    f"{ENV_THREADS} must be a whole number from {MIN_THREADS} to {MAX_THREADS}."
                )
        cert, key = _tls_files(env)
        return cls(threads=threads, tls_cert_file=cert, tls_key_file=key)
