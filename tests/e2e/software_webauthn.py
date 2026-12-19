"""A page-level WebAuthn stand-in for engines without a virtual authenticator.

Playwright gives Chromium a virtual authenticator over CDP
(:func:`tests.e2e.postgres_identity.add_virtual_authenticator`). Firefox and
WebKit have none, so :func:`install_software_webauthn` replaces
``navigator.credentials.create`` and ``get`` in every page of a context with
calls to a :class:`tests.software_authenticator.SoftwareAuthenticator`. The
page's own WebAuthn code runs unchanged; only the engine's authenticator is
replaced.
"""

from __future__ import annotations

import base64
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from tests.software_authenticator import SoftwareAuthenticator

BINDING = "__prksSoftwareWebAuthn"

_INIT_SCRIPT = """(() => {
    const call = window.%(binding)s;
    const text = (data) => {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
        return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    };
    const buffer = (value) => {
        const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
        const binary = atob(base64 + '='.repeat((4 - (base64.length %% 4)) %% 4));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return bytes.buffer;
    };
    const plain = (value) => {
        if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return text(value);
        if (Array.isArray(value)) return value.map(plain);
        if (value && typeof value === 'object') {
            const out = {};
            Object.keys(value).forEach((key) => { if (value[key] !== undefined) out[key] = plain(value[key]); });
            return out;
        }
        return value;
    };
    const credential = (answer) => {
        const r = answer.response;
        const response = { clientDataJSON: buffer(r.clientDataJSON) };
        if (r.attestationObject) {
            response.attestationObject = buffer(r.attestationObject);
            response.getTransports = () => (r.transports || []).slice();
        } else {
            response.authenticatorData = buffer(r.authenticatorData);
            response.signature = buffer(r.signature);
            response.userHandle = r.userHandle ? buffer(r.userHandle) : null;
        }
        return {
            id: answer.id, rawId: buffer(answer.rawId), type: answer.type, response: response,
            authenticatorAttachment: answer.authenticatorAttachment,
            getClientExtensionResults: () => ({}),
        };
    };
    const ask = (kind) => (options) => call(kind, plain(options.publicKey)).then((answer) => {
        if (answer.error) throw new DOMException(answer.error, answer.error);
        return credential(answer);
    });
    if (!window.PublicKeyCredential) window.PublicKeyCredential = function PublicKeyCredential() {};
    Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: { create: ask('create'), get: ask('get') },
    });
})();""" % {"binding": BINDING}


def install_software_webauthn(context, authenticator: SoftwareAuthenticator, origin: str) -> None:
    """Answer every WebAuthn call of ``context``'s pages at ``origin`` with ``authenticator``.

    Install it before the context opens a page. Each ``get`` raises the
    counter by one, as a device-bound passkey does. A ``create`` that excludes
    the authenticator's credential fails with ``InvalidStateError``.
    """

    def answer(_source: Any, kind: str, options: dict[str, Any]) -> dict[str, Any]:
        if kind == "create":
            excluded = {entry["id"] for entry in options.get("excludeCredentials") or ()}
            if base64.urlsafe_b64encode(authenticator.credential_id).rstrip(b"=").decode() in excluded:
                return {"error": "InvalidStateError"}
            return authenticator.create(options, origin=origin)
        if kind == "get":
            return authenticator.get(options, origin=origin)
        raise ValueError(kind)

    context.expose_binding(BINDING, answer)
    context.add_init_script(_INIT_SCRIPT)
