"""A throwaway self-signed certificate for the TLS tests (#1339).

``openssl`` writes a P-256 key and a one-day certificate for ``127.0.0.1``
into a temporary directory the caller removes. Nothing here is a real
credential, and nothing is written into the repository.
"""

from __future__ import annotations

import os
import shutil
import ssl
import subprocess
import tempfile


def self_signed(directory: str) -> tuple[str, str]:
    """``(cert_file, key_file)`` in ``directory``: a self-signed pair for 127.0.0.1."""
    openssl = shutil.which("openssl")
    if openssl is None:
        raise RuntimeError("the TLS tests need the openssl command")
    cert = os.path.join(directory, "cert.pem")
    key = os.path.join(directory, "key.pem")
    subprocess.run(
        [
            openssl, "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
            "-nodes", "-keyout", key, "-out", cert, "-days", "1",
            "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
        ],
        check=True,
        capture_output=True,
    )
    return cert, key


def _openssl(*args: str) -> None:
    subprocess.run([shutil.which("openssl") or "openssl", *args], check=True, capture_output=True)


def rsa_self_signed(directory: str, bits: int) -> tuple[str, str]:
    """``(cert_file, key_file)``: a self-signed pair for 127.0.0.1 with an RSA key of ``bits``."""
    cert = os.path.join(directory, f"rsa{bits}-cert.pem")
    key = os.path.join(directory, f"rsa{bits}-key.pem")
    _openssl(
        "req", "-x509", "-newkey", f"rsa:{bits}", "-nodes", "-keyout", key, "-out", cert,
        "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    )
    return cert, key


def ca_signed_chain(directory: str, ca_key: str, leaf_key: str) -> tuple[str, str]:
    """``(chain_file, leaf_key_file)``: a leaf for 127.0.0.1 followed by the CA that signed it.

    ``ca_key`` and ``leaf_key`` are ``openssl req -newkey`` values, such as
    ``rsa:2048`` or ``ec`` (P-256).
    """
    def newkey(spec: str, path: str) -> list[str]:
        if spec == "ec":
            return ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-keyout", path]
        return ["-newkey", spec, "-keyout", path]

    tag = f"{ca_key}-{leaf_key}".replace(":", "")
    ca_cert = os.path.join(directory, f"{tag}-ca.pem")
    ca_private = os.path.join(directory, f"{tag}-ca-key.pem")
    leaf_csr = os.path.join(directory, f"{tag}-leaf.csr")
    leaf_cert = os.path.join(directory, f"{tag}-leaf.pem")
    leaf_private = os.path.join(directory, f"{tag}-leaf-key.pem")
    extensions = os.path.join(directory, f"{tag}-leaf.ext")
    with open(extensions, "w", encoding="ascii") as handle:
        handle.write("subjectAltName=IP:127.0.0.1\n")
    _openssl("req", "-x509", *newkey(ca_key, ca_private), "-nodes", "-out", ca_cert,
             "-days", "1", "-subj", "/CN=PRKS test CA")
    _openssl("req", *newkey(leaf_key, leaf_private), "-nodes", "-out", leaf_csr,
             "-subj", "/CN=127.0.0.1")
    _openssl("x509", "-req", "-in", leaf_csr, "-CA", ca_cert, "-CAkey", ca_private,
             "-CAcreateserial", "-out", leaf_cert, "-days", "1", "-sha256", "-extfile", extensions)
    chain = os.path.join(directory, f"{tag}-chain.pem")
    with open(chain, "wb") as out:
        for part in (leaf_cert, ca_cert):
            with open(part, "rb") as handle:
                out.write(handle.read())
    return chain, leaf_private


def encrypted_key(directory: str, key_file: str, passphrase: str = "not-asked-for") -> str:
    """``key_file`` re-encrypted (PKCS#8, AES-256) with ``passphrase``, beside it."""
    out = os.path.join(directory, f"key-encrypted-{len(passphrase)}.pem")
    subprocess.run(
        [shutil.which("openssl") or "openssl", "pkcs8", "-topk8", "-in", key_file, "-out", out,
         "-v2", "aes-256-cbc", "-passout", f"pass:{passphrase}"],
        check=True,
        capture_output=True,
    )
    return out


def temporary_pair(test) -> tuple[str, str]:
    """A self-signed pair removed when ``test`` (a ``TestCase``) ends."""
    directory = tempfile.mkdtemp(prefix="prks-tls-")
    test.addCleanup(shutil.rmtree, directory, True)
    return self_signed(directory)


def client_context(cert_file: str) -> ssl.SSLContext:
    """A client context that trusts only ``cert_file`` and checks the host name."""
    context = ssl.create_default_context(cafile=cert_file)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context
