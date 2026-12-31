/**
 * PRKS sign-in -- the page a browser with no session sees (PG-C2 #641).
 *
 * Every web process authenticates (`PRKS_AUTH=session` by default), so a
 * browser that is not signed in gets 401 from every `/api/` route. When the
 * page's first session read answers 401 (`prksBrowserScope.needsSignIn()`),
 * this module shows one dialog over the application: Login, Password and
 * Sign in, and a "Trusted device" box, off by default: the page records the
 * choice for the account that signs in (browser-scope.js "Device trust").
 * A successful `POST /api/login` reloads the page, so the browser
 * scope and every store bind to the signed-in account from the start (a
 * page's scope is fixed once resolved). An unreachable
 * server and a testing instance in `loopback-owner`
 * mode (whose session read always succeeds) never see it.
 *
 * When the session of an open page ends (`{ type: 'signed-out' }`), the same
 * dialog opens over the page and keeps it: the page shows through the
 * backdrop, the login is filled in, "Copy my text" copies what the server
 * does not have, and "Not now" or Escape closes the dialog. The same account
 * signing in closes it, and the page goes on with its tabs, text and
 * scroll position. Another account reloads the page, so nothing of the first
 * one is sent or shown. A sign-in in one window ends the wait in the others.
 *
 * The dialog uses the shared dialog family (`.modal-backdrop`, `.modal`,
 * `.modal-header`, `.modal-body`) and the field and button primitives
 * (DESIGN.md "Dialogs", "Fields and forms", "Buttons"). Without a page
 * behind it, it has no close control and ignores Escape, and its
 * backdrop is opaque, so the failed reads of that page do not show. The
 * application behind it is `inert` while it is open, and its keyboard
 * handlers see no key (stopped at the window in the capture phase). Both are
 * a documented DESIGN.md exception ("Documented exceptions": sign-in dialog).
 *
 * A right password leads to the passkey step (#1782): the dialog asks the
 * browser for the account's passkey (`navigator.credentials.get`) and
 * sends the answer to `POST /api/login/passkey`. "Use a recovery code"
 * sends a recovery code to `POST /api/login/recovery` instead. A refused
 * answer ends the waiting sign-in on the server, so the dialog returns to
 * the password.
 *
 * A person who got a one-time code (a new account, a forgotten password or a
 * lost passkey, #1791 #1782) switches the dialog to "Set up with a code":
 * Code, New password, New password again. When the account has no passkey,
 * `POST /api/account/setup/passkey` gives registration options and the
 * browser creates one (`navigator.credentials.create`); `POST
 * /api/account/setup` spends the code with it. The dialog then shows the
 * recovery codes once, and returns to sign-in. First-run setup spends the
 * owner's code itself (`prksCreateOwnerPasskey`). It also hands the code over
 * in `sessionStorage` (`prks-setup-code`), so when the setup page closes
 * before that, the code form opens here filled in, with text for the owner. The tab keeps it until a spend ends it. From the
 * moment its spend is sent until an answer settles it, `prks-setup-lost`
 * keeps the passkey that spend made, so a reload returns to the sign-in form. Only one form is in
 * the dialog at a time.
 *
 * Messages are fixed text: the server's code chooses one; a password, a code
 * or a login is never logged or echoed.
 */
(function (root) {
    'use strict';
    const T = (key, params) => root.prksI18n.t(key, params);

    const DIALOG_ID = 'prks-sign-in';
    const BACKDROP_ID = 'prks-sign-in-backdrop';
    const PRINT_ID = 'prks-print-recovery-codes';
    const SETUP_PATH = '/api/account/setup';
    const SETUP_PASSKEY_PATH = '/api/account/setup/passkey';
    const PASSKEY_PATH = '/api/login/passkey';
    const RECOVERY_PATH = '/api/login/recovery';
    const TYPING_PAUSE_MS = 1200;
    const TYPING_WAIT_MAX_MS = 8000;
    const DISMISS_NOTICES_PATH = '/api/account/notices/dismiss';
    // Keep in step with Notice in backend/domain/identity/account_notices.py.
    const NOTICE_KEYS = {
        sign_in_failed: 'account.notices.signInFailed',
        second_step_missed: 'account.notices.secondStepMissed',
        new_device: 'account.notices.newDevice',
        password_changed: 'account.notices.passwordChanged',
        password_reset: 'account.notices.passwordReset',
        passkey_added: 'account.notices.passkeyAdded',
        passkey_removed: 'account.notices.passkeyRemoved',
        passkeys_reset: 'account.notices.passkeysReset',
        recovery_codes_replaced: 'account.notices.recoveryCodesReplaced',
    };
    const HANDOFF_KEY = 'prks-setup-code';
    const HANDOFF_LOST_KEY = 'prks-setup-lost';
    // Keep in step with MIN_PASSWORD_CHARS on the server.
    const MIN_PASSWORD_CHARS = 15;
    const PASSWORD_REASONS = {
        empty: 'required', required: 'required', too_short: 'tooShort', too_long: 'tooLong',
        common: 'common', context: 'context',
    };

    /** The request coordinator (request-coordinator.js) owns the network, as for sign-in itself. */
    function coordinatedFetch(url, init) {
        if (typeof root.prksRequest !== 'function') return Promise.reject(new Error('the request coordinator is unavailable'));
        return root.prksRequest(url, init, { dedupe: false });
    }

    /** The fixed message for a refused sign-in (`result` from `prksBrowserScope.signIn`). */
    function messageFor(result) {
        if (!result || result.ok) return '';
        if (result.status === 429) {
            const wait = result.retryAfter;
            return wait
                ? T('signIn.throttledWait', { count: wait })
                : T('signIn.throttled');
        }
        if (result.error === 'invalid_credentials') return T('signIn.invalidCredentials');
        if (result.error === 'passkey_setup_required') return T('signIn.passkeySetupRequired');
        if (result.error === 'passkey_refused') return T('signIn.passkeyRefused');
        if (result.error === 'recovery_code_invalid') return T('signIn.recoveryInvalid');
        if (result.error === 'sign_in_expired') return T('signIn.signInExpired');
        if (result.error === 'passkey_unsupported') return T('signIn.passkeyUnsupported');
        if (result.error === 'unreachable' || result.error === 'unavailable') {
            return T('signIn.unreachable');
        }
        if (result.error === 'invalid_request') return T('signIn.missing');
        return T('signIn.failed');
    }

    /** The fixed message for a refused code (`result` from `setPasswordWithCode`). */
    function setupMessageFor(result) {
        if (!result || result.ok) return '';
        if (result.error === 'setup_code_invalid') return T('signIn.codeInvalid');
        if (result.error === 'passkey_unsupported') return T('signIn.passkeyUnsupported');
        if (result.error === 'passkey_cancelled') return T('signIn.passkeyNotCreated');
        if (result.error === 'passkey_refused' || result.error === 'passkey_required') {
            return T('signIn.passkeyRegistrationRefused');
        }
        if (result.error === 'password_refused') {
            const reason = String(result.reason || '').replace(/^password_/, '');
            return T('account.password.' + (PASSWORD_REASONS[reason] || 'invalid'));
        }
        if (result.error === 'unreachable' || result.error === 'unavailable') return T('signIn.unreachable');
        return T('signIn.codeFailed');
    }

    function bytesFrom(text) {
        const base64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
        const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return bytes.buffer;
    }

    function textFrom(buffer) {
        if (!buffer) return null;
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    }

    /** The WebAuthn API of `win`, or null where passkeys cannot work (no API, or not a secure context). */
    function webAuthn(win) {
        const nav = win && win.navigator;
        if (!win || !win.PublicKeyCredential || !nav || !nav.credentials || win.isSecureContext === false) return null;
        return nav.credentials;
    }

    function descriptors(list) {
        return (list || []).map(function (entry) {
            return { type: entry.type, id: bytesFrom(entry.id), transports: entry.transports };
        });
    }

    /** `navigator.credentials.get` for the server's request options; resolves the answer as JSON. An aborted `signal` closes the prompt. */
    function getPasskey(win, options, signal) {
        const credentials = webAuthn(win);
        if (!credentials) return Promise.reject(Object.assign(new Error('unsupported'), { name: 'NotSupportedError' }));
        const publicKey = Object.assign({}, options, {
            challenge: bytesFrom(options.challenge),
            allowCredentials: descriptors(options.allowCredentials),
        });
        const request = { publicKey: publicKey };
        if (signal) request.signal = signal;
        return credentials.get(request).then(function (credential) {
            const response = credential.response;
            return {
                id: credential.id, rawId: textFrom(credential.rawId), type: credential.type,
                response: {
                    clientDataJSON: textFrom(response.clientDataJSON),
                    authenticatorData: textFrom(response.authenticatorData),
                    signature: textFrom(response.signature),
                    userHandle: textFrom(response.userHandle),
                },
                clientExtensionResults: {},
            };
        });
    }

    /** `navigator.credentials.create` for the server's creation options; resolves the answer as JSON. */
    function createPasskey(win, options) {
        const credentials = webAuthn(win);
        if (!credentials) return Promise.reject(Object.assign(new Error('unsupported'), { name: 'NotSupportedError' }));
        const publicKey = Object.assign({}, options, {
            challenge: bytesFrom(options.challenge),
            user: Object.assign({}, options.user, { id: bytesFrom(options.user.id) }),
            excludeCredentials: descriptors(options.excludeCredentials),
        });
        return credentials.create({ publicKey: publicKey }).then(function (credential) {
            const response = credential.response;
            return {
                id: credential.id, rawId: textFrom(credential.rawId), type: credential.type,
                response: {
                    clientDataJSON: textFrom(response.clientDataJSON),
                    attestationObject: textFrom(response.attestationObject),
                    transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
                },
                clientExtensionResults: {},
            };
        });
    }

    /** Why a WebAuthn call failed: the person stopped it, or passkeys cannot work in this browser here. */
    function webAuthnFailure(err) {
        const name = err && err.name;
        if (name === 'NotSupportedError' || name === 'SecurityError') return 'passkey_unsupported';
        return 'passkey_cancelled';
    }

    function postJson(fetchImpl, path, body) {
        return Promise.resolve().then(function () {
            return fetchImpl(path, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
        }).then(function (response) {
            if (!response || response.status >= 502) return { ok: false, error: 'unreachable' };
            return Promise.resolve(response.json()).then(function (data) {
                if (response.ok) return { ok: true, body: data || {} };
                return {
                    ok: false,
                    error: data && typeof data.error === 'string' ? data.error : 'refused',
                    reason: data && typeof data.reason === 'string' ? data.reason : null,
                    status: response.status,
                };
            }, function () { return { ok: false, error: 'refused', status: response.status }; });
        }, function () { return { ok: false, error: 'unreachable' }; });
    }

    /**
     * Spends a one-time code on a new password (`POST /api/account/setup`),
     * creating the account's first passkey when the server asks for one.
     * Resolves `{ ok: true, recoveryCodes, login }` or `{ ok: false, error, reason }`;
     * `result_lost` when the spend may have happened but its answer did not arrive,
     * with `passkeyId`, the passkey it sent (`null` for a password reset).
     * `onSend(passkeyId)` runs just before the spend is sent.
     */
    function setPasswordWithCode(fetchImpl, code, newPassword, win, onSend) {
        const trimmed = String(code || '').trim();
        const password = String(newPassword || '');
        return postJson(fetchImpl, SETUP_PASSKEY_PATH, { code: trimmed, new_password: password }).then(function (options) {
            if (!options.ok) return options;
            const creation = options.body.passkey;
            const passkey = creation
                ? createPasskey(win, creation).then(function (answer) { return { answer: answer }; },
                    function (err) { return { error: webAuthnFailure(err) }; })
                : Promise.resolve({ answer: null });
            return passkey.then(function (made) {
                if (made.error) return { ok: false, error: made.error };
                const body = { code: trimmed, new_password: password };
                if (made.answer) body.passkey = made.answer;
                if (onSend) onSend(made.answer ? made.answer.rawId : null);
                return postJson(fetchImpl, SETUP_PATH, body).then(function (result) {
                    // A lost, unreadable or server-error answer may follow a committed spend,
                    // whose recovery codes were only in that answer: it is no refusal.
                    const lost = result.ok ? result.body.password_set !== true
                        : result.error === 'unreachable' || result.status >= 500
                            || (result.status >= 200 && result.status < 300);
                    if (lost) return { ok: false, error: 'result_lost', passkeyId: made.answer ? made.answer.rawId : null };
                    if (!result.ok) return result;
                    const codes = Array.isArray(result.body.recovery_codes) ? result.body.recovery_codes : null;
                    return { ok: true, recoveryCodes: codes, login: (creation && creation.user && creation.user.name) || '' };
                });
            });
        });
    }

    /**
     * `setPasswordWithCode` that also keeps the code handed over by first-run setup in step:
     * a spend that ended the code forgets it, and a spend without an answer is kept with it.
     */
    function spendCode(fetchImpl, win, code, password) {
        const sent = String(code || '').trim();
        let spendSent = false;
        // Kept before the spend is sent: a reload while it commits must not offer the code as unused.
        function recordSpend(passkeyId) {
            spendSent = true;
            rememberLostSpend(win, { code: sent, passkeyId: passkeyId });
        }
        return setPasswordWithCode(fetchImpl, sent, password, win, recordSpend).then(function (result) {
            if (result.ok || result.error === 'setup_code_invalid') forgetHandoff(win, sent);
            else if (spendSent && result.error !== 'result_lost') forgetLostSpend(win, sent);
            return result;
        });
    }

    /**
     * The second step: the passkey answer, or a recovery code. Resolves like
     * `postJson`, with `passkeyId` for a passkey answer. `trusted` only labels
     * the session in the user's list; this browser keeps its own choice.
     */
    function finishSignIn(fetchImpl, win, options, trusted, recoveryCode) {
        if (recoveryCode !== undefined) {
            return postJson(fetchImpl, RECOVERY_PATH, { code: String(recoveryCode), trusted: trusted }).then(signedInIfSuccess);
        }
        return getPasskey(win, options).then(function (answer) {
            return postJson(fetchImpl, PASSKEY_PATH, { credential: answer, trusted: trusted }).then(function (result) {
                return Object.assign(signedInIfSuccess(result), { passkeyId: answer.rawId });
            });
        }, function (err) { return { ok: false, error: webAuthnFailure(err), local: true }; });
    }

    // A 2xx whose body did not arrive still signed in (a recovery code is then spent):
    // the reload's session read shows the result, so it is no refusal.
    function signedInIfSuccess(result) {
        if (!result.ok && result.status >= 200 && result.status < 300) return { ok: true, body: {}, unread: true };
        return result;
    }

    /**
     * The code first-run setup handed over. It stays in this tab until a
     * spend ends it, so a reload before then does not lose it.
     */
    function readHandoff(win) {
        try {
            const store = win && win.sessionStorage;
            return (store && store.getItem(HANDOFF_KEY)) || '';
        } catch (_e) {
            return '';
        }
    }

    /** Forgets the handed-over code once `spent` (the code a spend sent) has ended it; another code leaves it. */
    function forgetHandoff(win, spent) {
        try {
            const store = win && win.sessionStorage;
            if (store && (store.getItem(HANDOFF_KEY) || '').trim() === spent) {
                store.removeItem(HANDOFF_KEY);
                store.removeItem(HANDOFF_LOST_KEY);
            }
        } catch (_e) {
            // Storage refused: nothing was kept.
        }
    }

    /** Keeps a lost spend of the handed-over code with it; a spend of another code is not kept. */
    function rememberLostSpend(win, spend) {
        try {
            const store = win && win.sessionStorage;
            if (store && (store.getItem(HANDOFF_KEY) || '').trim() === spend.code) {
                store.setItem(HANDOFF_LOST_KEY, JSON.stringify(spend));
            }
        } catch (_e) {
            // Storage refused: the notice lasts until a reload.
        }
    }

    /** Forgets the lost spend of `code` once a refusal proved that no spend of it happened. */
    function forgetLostSpend(win, code) {
        try {
            const store = win && win.sessionStorage;
            const spend = JSON.parse((store && store.getItem(HANDOFF_LOST_KEY)) || 'null');
            if (spend && spend.code === code) store.removeItem(HANDOFF_LOST_KEY);
        } catch (_e) {
            // Storage refused or the value is not ours: nothing to forget.
        }
    }

    /** The lost spend kept with the handed-over code `handedOver`, or null. */
    function readLostSpend(win, handedOver) {
        try {
            const store = win && win.sessionStorage;
            const spend = JSON.parse((store && store.getItem(HANDOFF_LOST_KEY)) || 'null');
            if (spend && typeof spend === 'object' && spend.code === handedOver.trim()
                && (spend.passkeyId === null || typeof spend.passkeyId === 'string')) {
                return { code: spend.code, passkeyId: spend.passkeyId };
            }
        } catch (_e) {
            // Storage refused or the value is not ours: no lost spend.
        }
        return null;
    }


    /** One line per security notice of a sign-in answer; a kind this page does not know is left out. */
    // A kind added on the server before this page knows it is left out, and stays for Settings.
    function knownNotices(notices) {
        return ((notices && notices.notices) || []).filter(function (notice) {
            return notice && Object.prototype.hasOwnProperty.call(NOTICE_KEYS, notice.kind);
        });
    }

    function noticeLines(notices) {
        const format = root.prksI18n && root.prksI18n.format;
        return knownNotices(notices).map(function (notice) {
            const time = (format && format.dateTime(notice.last_at)) || notice.last_at;
            return T(NOTICE_KEYS[notice.kind], { count: notice.count, time: time });
        });
    }

    function element(doc, tag, attrs, text) {
        const el = doc.createElement(tag);
        Object.keys(attrs || {}).forEach(function (name) { el.setAttribute(name, attrs[name]); });
        if (text) el.textContent = text;
        return el;
    }

    /** What a saved copy of the codes says around them. `login` may be empty. */
    function recoverySheet(codes, login) {
        const format = root.prksI18n && root.prksI18n.format;
        const now = new Date().toISOString();
        const facts = [T('account.recoveryCodes.address', { address: root.location.origin })];
        if (login) facts.push(T('account.recoveryCodes.login', { login: login }));
        facts.push(T('account.recoveryCodes.made', { time: (format && format.dateTime(now)) || now }));
        return {
            title: T('account.recoveryCodes.title'), facts: facts, codes: codes, warning: T('account.recoveryCodes.warning'),
        };
    }

    function copyRecoveryCodes(codes) {
        return Promise.resolve().then(function () {
            const text = codes.join('\n');
            // The setup page loads no ui.js. Codes exist only where passkeys work, so the Clipboard API does too.
            if (typeof root.prksCopyTextToClipboard === 'function') return root.prksCopyTextToClipboard(text);
            return root.navigator.clipboard.writeText(text);
        });
    }

    function downloadRecoveryCodes(codes, login) {
        const doc = root.document;
        const sheet = recoverySheet(codes, login);
        const lines = [sheet.title].concat(sheet.facts, '', sheet.codes, '', sheet.warning, '');
        const url = root.URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }));
        const link = element(doc, 'a', { href: url, download: 'prks-recovery-codes.txt', hidden: '' });
        doc.body.appendChild(link);
        link.click();
        link.remove();
        root.setTimeout(function () { root.URL.revokeObjectURL(url); }, 0);
    }

    /** Prints only the codes. The sheet leaves the page after the print, or with `prksForgetPrintedRecoveryCodes`. */
    function printRecoveryCodes(codes, login) {
        const doc = root.document;
        forgetPrintedRecoveryCodes();
        const sheet = recoverySheet(codes, login);
        const page = element(doc, 'section', { id: PRINT_ID });
        page.appendChild(element(doc, 'h1', {}, sheet.title));
        sheet.facts.forEach(function (text) { page.appendChild(element(doc, 'p', {}, text)); });
        const list = element(doc, 'ul', { class: 'prks-recovery-codes', translate: 'no' });
        sheet.codes.forEach(function (text) { list.appendChild(element(doc, 'li', {}, text)); });
        page.appendChild(list);
        page.appendChild(element(doc, 'p', {}, sheet.warning));
        doc.body.appendChild(page);
        root.addEventListener('afterprint', forgetPrintedRecoveryCodes, { once: true });
        root.print();
    }

    function forgetPrintedRecoveryCodes() {
        const page = root.document.getElementById(PRINT_ID);
        if (page) page.remove();
    }

    /**
     * Builds the dialog in `doc` and wires it to `scope.signIn`. Returns
     * `{ dialog, submit }`; `reload({ trusted, signedIn, until })` runs once
     * a sign-in succeeds, with the person's device choice and the sign-in
     * answer's body. `until`, when given, settles when the page may go on.
     *
     * `resume` keeps the page behind the dialog: `{ login, trusted,
     * typing, unsentText() }`. While the user is `typing`, no field takes the
     * focus, so their next keys do not go into the password. The returned `close()` gives the page back, and
     * `whenIdle(done)` runs `done` now, or once this window's own request,
     * recovery codes or typed code no longer need the dialog.
     */
    function showSignIn(doc, scope, reload, resume) {
        const existing = doc.getElementById(DIALOG_ID);
        if (existing) return { dialog: existing, submit: null };
        const returnFocus = doc.activeElement;

        // Everything else in the body is inert, also what mounts later.
        const madeInert = [];
        function isOwn(el) { return el.id === DIALOG_ID || el.id === BACKDROP_ID; }
        function makeInert(el) {
            if (el.nodeType !== 1 || isOwn(el) || (resume && el.hasAttribute('inert'))) return;
            el.setAttribute('inert', '');
            madeInert.push(el);
        }
        Array.prototype.slice.call(doc.body.children).forEach(makeInert);
        const Observer = doc.defaultView && doc.defaultView.MutationObserver;
        const observer = typeof Observer === 'function' ? new Observer(function (records) {
            records.forEach(function (rec) { Array.prototype.slice.call(rec.addedNodes).forEach(makeInert); });
        }) : null;
        if (observer) observer.observe(doc.body, { childList: true });

        const backdrop = element(doc, 'div', {
            id: BACKDROP_ID, class: 'modal-backdrop' + (resume ? ' prks-sign-in-backdrop--resume' : ' prks-front-page'),
        });
        const dialog = element(doc, 'div', {
            id: DIALOG_ID,
            class: 'modal',
            // The first sign-in is a page: its picture has a button that a modal dialog would hide.
            role: resume ? 'dialog' : 'main',
            'aria-labelledby': DIALOG_ID + '-title',
        });
        if (resume) dialog.setAttribute('aria-modal', 'true');
        const header = element(doc, 'div', { class: 'modal-header' });
        const title = element(doc, 'h3', { id: DIALOG_ID + '-title' }, T(resume ? 'signIn.resume.title' : 'signIn.title'));
        header.appendChild(title);
        dialog.appendChild(header);

        const body = element(doc, 'div', { class: 'modal-body' });
        const form = element(doc, 'form', { class: 'prks-stack', novalidate: '' });
        if (resume) {
            const intro = element(doc, 'p', { id: DIALOG_ID + '-resume', class: 'prks-field__help' }, T('signIn.resume.intro'));
            form.appendChild(intro);
            dialog.setAttribute('aria-describedby', intro.id);
        }

        function field(id, label, type, autocomplete, into, errorId) {
            const wrap = element(doc, 'div', { class: 'prks-field' });
            wrap.appendChild(element(doc, 'label', { class: 'prks-field__label', for: id }, label));
            const input = element(doc, 'input', {
                id: id,
                class: 'prks-input',
                type: type,
                name: id,
                autocomplete: autocomplete,
                required: '',
                'aria-required': 'true',
                'aria-describedby': errorId || DIALOG_ID + '-error',
                spellcheck: 'false',
            });
            wrap.appendChild(input);
            (into || form).appendChild(wrap);
            return input;
        }
        const login = field(DIALOG_ID + '-login', T('signIn.login'), 'text', 'username');
        const password = field(DIALOG_ID + '-password', T('signIn.password'), 'password', 'current-password');
        login.setAttribute('autocapitalize', 'none');
        if (resume) login.value = resume.login;

        // Off by default: a shared device keeps nothing of the account after sign-out (#1784).
        const trustWrap = element(doc, 'div', { class: 'prks-field prks-field--check' });
        const trustLabel = element(doc, 'label', { class: 'prks-field__check' });
        const trusted = element(doc, 'input', {
            id: DIALOG_ID + '-trusted',
            type: 'checkbox',
            name: DIALOG_ID + '-trusted',
            'aria-describedby': DIALOG_ID + '-trusted-help',
        });
        // The choice belongs to one account: another login starts as a shared device.
        const trustOf = function (name) { return !!resume && resume.trusted === true && name === resume.login; };
        let trustedLogin = login.value;
        trusted.checked = trustOf(trustedLogin);
        if (resume) login.addEventListener('input', function () {
            if (login.value === trustedLogin) return;
            trustedLogin = login.value;
            trusted.checked = trustOf(trustedLogin);
        });
        trustLabel.appendChild(trusted);
        trustLabel.appendChild(element(doc, 'span', {}, T('signIn.trustedDevice')));
        trustWrap.appendChild(trustLabel);
        trustWrap.appendChild(element(doc, 'p', { id: DIALOG_ID + '-trusted-help', class: 'prks-field__help' },
            T('signIn.trustedDeviceHelp')));
        form.appendChild(trustWrap);
        function signedIn(body, until) { reload({ trusted: trusted.checked, signedIn: body, until: until }); }
        let noticesRead = null;

        const error = element(doc, 'p', {
            id: DIALOG_ID + '-error',
            class: 'prks-field__error',
            role: 'alert',
            'aria-live': 'polite',
        });
        error.hidden = true;
        form.appendChild(error);

        const notice = element(doc, 'p', { id: DIALOG_ID + '-notice', class: 'prks-field__help', role: 'status' });
        notice.hidden = true;
        form.appendChild(notice);

        const actions = element(doc, 'div', { class: 'prks-form-actions' });
        const button = element(doc, 'button', { type: 'submit', class: 'prks-btn prks-btn--primary' }, T('signIn.submit'));
        actions.appendChild(button);
        const toCode = element(doc, 'button', { id: DIALOG_ID + '-use-code', type: 'button', class: 'prks-btn prks-btn--ghost' },
            T('signIn.useCode'));
        const copyText = element(doc, 'button', { id: DIALOG_ID + '-copy-text', type: 'button', class: 'prks-btn prks-btn--ghost' },
            T('signIn.resume.copyText'));
        const later = element(doc, 'button', { id: DIALOG_ID + '-later', type: 'button', class: 'prks-btn prks-btn--ghost' },
            T('signIn.resume.notNow'));
        if (resume) {
            actions.appendChild(later);
            actions.appendChild(copyText);
        }
        actions.appendChild(toCode);
        form.appendChild(actions);
        body.appendChild(form);

        // Only the owner of a new PRKS has a handed-over code.
        const handedOver = readHandoff(doc.defaultView);
        const codeForm = element(doc, 'form', { id: DIALOG_ID + '-code-form', class: 'prks-stack', novalidate: '' });
        codeForm.appendChild(element(doc, 'p', { class: 'prks-field__help' }, T(handedOver ? 'signIn.ownerHint' : 'signIn.codeHint')));
        const codeErrorId = DIALOG_ID + '-code-error';
        const code = field(DIALOG_ID + '-code', T('signIn.code'), 'text', 'one-time-code', codeForm, codeErrorId);
        code.setAttribute('autocapitalize', 'none');
        const newPassword = field(DIALOG_ID + '-new-password', T(handedOver ? 'signIn.ownerPassword' : 'signIn.newPassword'), 'password', 'new-password',
            codeForm, codeErrorId);
        if (!handedOver) codeForm.appendChild(element(doc, 'p', { class: 'prks-field__help' }, T('account.password.help')));
        const again = field(DIALOG_ID + '-new-again', T(handedOver ? 'signIn.ownerPasswordAgain' : 'signIn.newPasswordAgain'), 'password', 'new-password',
            codeForm, codeErrorId);
        const codeError = element(doc, 'p', { id: codeErrorId, class: 'prks-field__error', role: 'alert', 'aria-live': 'polite' });
        codeError.hidden = true;
        codeForm.appendChild(codeError);
        const codeActions = element(doc, 'div', { class: 'prks-form-actions' });
        const codeButton = element(doc, 'button', { type: 'submit', class: 'prks-btn prks-btn--primary' },
            T(handedOver ? 'signIn.ownerSubmit' : 'signIn.finishSetup'));
        const back = element(doc, 'button', { id: DIALOG_ID + '-back', type: 'button', class: 'prks-btn prks-btn--ghost' },
            T('signIn.back'));
        codeActions.appendChild(codeButton);
        codeActions.appendChild(back);
        codeForm.appendChild(codeActions);

        const passkeyForm = element(doc, 'form', { id: DIALOG_ID + '-passkey-form', class: 'prks-stack', novalidate: '' });
        passkeyForm.appendChild(element(doc, 'p', { class: 'prks-field__help' }, T('signIn.passkeyPrompt')));
        const recoveryErrorId = DIALOG_ID + '-passkey-error';
        const recoveryWrap = element(doc, 'div', { class: 'prks-stack' });
        const recovery = field(DIALOG_ID + '-recovery-code', T('signIn.recoveryCode'), 'text', 'one-time-code',
            recoveryWrap, recoveryErrorId);
        recovery.setAttribute('autocapitalize', 'characters');
        recoveryWrap.hidden = true;
        passkeyForm.appendChild(recoveryWrap);
        const passkeyError = element(doc, 'p', { id: recoveryErrorId, class: 'prks-field__error', role: 'alert', 'aria-live': 'polite' });
        passkeyError.hidden = true;
        passkeyForm.appendChild(passkeyError);
        const passkeyActions = element(doc, 'div', { class: 'prks-form-actions' });
        const passkeyButton = element(doc, 'button', { id: DIALOG_ID + '-use-passkey', type: 'submit', class: 'prks-btn prks-btn--primary' },
            T('signIn.usePasskey'));
        const toRecovery = element(doc, 'button', { id: DIALOG_ID + '-use-recovery', type: 'button', class: 'prks-btn prks-btn--ghost' },
            T('signIn.useRecoveryCode'));
        const passkeyBack = element(doc, 'button', { id: DIALOG_ID + '-passkey-back', type: 'button', class: 'prks-btn prks-btn--ghost' },
            T('signIn.back'));
        passkeyActions.appendChild(passkeyButton);
        passkeyActions.appendChild(toRecovery);
        passkeyActions.appendChild(passkeyBack);
        passkeyForm.appendChild(passkeyActions);

        const codesView = element(doc, 'div', { id: DIALOG_ID + '-recovery-codes', class: 'prks-stack' });
        codesView.appendChild(element(doc, 'h4', {}, T('signIn.recoveryCodesTitle')));
        codesView.appendChild(element(doc, 'p', { class: 'prks-field__help' }, T('signIn.recoveryCodesHint')));
        const codesList = element(doc, 'ul', { id: DIALOG_ID + '-recovery-code-list', class: 'prks-recovery-codes', translate: 'no' });
        codesView.appendChild(codesList);
        const codesCopies = element(doc, 'div', { class: 'prks-form-actions' });
        const codesStatus = element(doc, 'p', { id: DIALOG_ID + '-recovery-codes-status', class: 'prks-field__help', role: 'status' });
        // The codes on screen and whose they are; null once the holder closed them.
        let shownCodes = null;
        function saveButton(name, run) {
            const save = element(doc, 'button', {
                id: DIALOG_ID + '-recovery-codes-' + name, type: 'button', class: 'prks-btn prks-btn--secondary',
            }, T('account.recoveryCodes.' + name));
            save.addEventListener('click', function () {
                codesStatus.textContent = '';
                if (shownCodes) run(shownCodes.codes, shownCodes.login);
            });
            codesCopies.appendChild(save);
        }
        saveButton('copy', function (codes) {
            copyRecoveryCodes(codes).then(function () { codesStatus.textContent = T('account.recoveryCodes.copied'); },
                function () { codesStatus.textContent = T('account.recoveryCodes.copyFailed'); });
        });
        saveButton('download', downloadRecoveryCodes);
        saveButton('print', printRecoveryCodes);
        codesView.appendChild(codesCopies);
        codesView.appendChild(codesStatus);
        const codesActions = element(doc, 'div', { class: 'prks-form-actions' });
        const codesDone = element(doc, 'button', { id: DIALOG_ID + '-recovery-codes-done', type: 'button', class: 'prks-btn prks-btn--primary' },
            T('signIn.recoveryCodesDone'));
        codesActions.appendChild(codesDone);
        codesView.appendChild(codesActions);

        const noticesView = element(doc, 'div', { id: DIALOG_ID + '-notices', class: 'prks-stack' });
        const noticesTitle = element(doc, 'h4', { id: DIALOG_ID + '-notices-title', tabindex: '-1' },
            T('account.notices.signInTitle'));
        noticesView.appendChild(noticesTitle);
        const noticesList = element(doc, 'ul', { id: DIALOG_ID + '-notice-list' });
        noticesView.appendChild(noticesList);
        noticesView.appendChild(element(doc, 'p', { class: 'prks-field__help' }, T('account.notices.hint')));
        const noticesActions = element(doc, 'div', { class: 'prks-form-actions' });
        const noticesDone = element(doc, 'button', { id: DIALOG_ID + '-notices-done', type: 'button', class: 'prks-btn prks-btn--primary' },
            T('account.notices.continue'));
        noticesActions.appendChild(noticesDone);
        noticesView.appendChild(noticesActions);
        dialog.appendChild(body);

        doc.body.appendChild(backdrop);
        if (resume) {
            doc.body.appendChild(dialog);
        } else {
            // Nothing of the page is behind it, so the sign-in is a page of its own, with a picture.
            const picture = element(doc, 'div', { class: 'prks-front-page__picture' });
            backdrop.appendChild(dialog);
            backdrop.appendChild(picture);
            if (typeof root.prksMountReadingRoom === 'function') root.prksMountReadingRoom(picture);
        }
        // The application's own keys (Escape closing modals, shortcuts) never
        // reach it while this dialog is open: stopped at the window, before the
        // document listeners. Default actions (typing, Enter) still happen.
        const win = doc.defaultView;
        function holdKeys(event) {
            if (!dialog.isConnected) return;
            event.stopPropagation();
            if (resume && event.key === 'Escape' && form.isConnected && !pending) {
                event.preventDefault();
                close();
            }
        }
        if (win && typeof win.addEventListener === 'function') win.addEventListener('keydown', holdKeys, true);

        /** Gives the page back as it was. */
        function close() {
            if (!dialog.isConnected) return;
            if (observer) observer.disconnect();
            if (win && typeof win.removeEventListener === 'function') win.removeEventListener('keydown', holdKeys, true);
            madeInert.forEach(function (el) { el.removeAttribute('inert'); });
            password.value = '';
            dialog.remove();
            backdrop.remove();
            if (returnFocus && returnFocus.isConnected && typeof returnFocus.focus === 'function') {
                returnFocus.focus({ preventScroll: true });
            }
        }

        let idleTask = null;
        function whenIdle(done) {
            idleTask = done;
            settle();
        }
        function settle() {
            if (!idleTask || pending || shownCodes) return;
            if (codeForm.isConnected && (code.value || newPassword.value)) return;
            const done = idleTask;
            idleTask = null;
            done();
        }
        later.addEventListener('click', function () { if (!pending) close(); });
        copyText.addEventListener('click', function () {
            showNotice('');
            Promise.resolve().then(resume.unsentText).then(function (text) {
                if (!text) {
                    showNotice(T('signIn.resume.nothingToCopy'));
                    return null;
                }
                return Promise.resolve(root.prksCopyTextToClipboard(text)).then(function () { showNotice(T('signIn.resume.copied')); });
            }).catch(function () { showNotice(T('signIn.resume.copyFailed')); });
        });

        function showError(text) {
            error.textContent = text;
            error.hidden = !text;
            const invalid = text ? 'true' : 'false';
            login.setAttribute('aria-invalid', invalid);
            password.setAttribute('aria-invalid', invalid);
        }

        function showNotice(text) {
            notice.textContent = text;
            notice.hidden = !text;
        }

        // DESIGN.md "Interaction feedback contract": an awaited request shows
        // its busy state on the button (`prksSetButtonBusy`, ui.js) before it
        // starts, and a refused one restores it.
        function setBusy(busy, target, label) {
            const which = target || button;
            const helper = (win && win.prksSetButtonBusy) || root.prksSetButtonBusy;
            if (typeof helper === 'function') {
                helper(which, busy, { busyLabel: label || T('signIn.busy') });
                return;
            }
            which.disabled = busy;
            if (busy) which.setAttribute('aria-busy', 'true');
            else which.removeAttribute('aria-busy');
        }

        function showCodeError(text, focus) {
            codeError.textContent = text;
            codeError.hidden = !text;
            [code, newPassword, again].forEach(function (input) {
                input.setAttribute('aria-invalid', text && input === focus ? 'true' : 'false');
            });
            if (focus) focus.focus();
        }

        // The code survives Back: a first-run code handed over by the setup
        // page exists nowhere else. A finished setup forgets it.
        let heldCode = '';

        function showCodeForm() {
            showError('');
            showNotice('');
            password.value = '';
            code.value = heldCode;
            form.replaceWith(codeForm);
            code.focus();
        }

        function showSignInForm(message) {
            [code, newPassword, again].forEach(function (input) { input.value = ''; });
            showCodeError('');
            codeForm.replaceWith(form);
            showNotice(message || '');
            login.focus();
            settle();
        }

        // One request at a time in the whole dialog, and no form switch while
        // it runs: its answer always lands in the form that sent it.
        let pending = false;
        function setPending(value) {
            pending = value;
            toCode.disabled = value;
            back.disabled = value;
            toRecovery.disabled = value;
            passkeyBack.disabled = value;
            later.disabled = value;
            // The form that the answer belongs to is drawn first.
            if (!value) root.setTimeout(settle, 0);
        }

        // The request options of the waiting sign-in; null once it ended.
        let passkeyOptions = null;
        // The code and new passkey of a spend whose answer was lost.
        let lostSpend = null;

        function showPasskeyError(text, focus) {
            passkeyError.textContent = text;
            passkeyError.hidden = !text;
            recovery.setAttribute('aria-invalid', text && focus === recovery ? 'true' : 'false');
            if (focus) focus.focus();
        }

        function showPasskeyForm(options) {
            passkeyOptions = options;
            recovery.value = '';
            recoveryWrap.hidden = true;
            passkeyButton.textContent = T('signIn.usePasskey');
            showPasskeyError('');
            form.replaceWith(passkeyForm);
            passkeyButton.focus();
        }

        function leavePasskeyForm(message) {
            passkeyOptions = null;
            passkeyForm.replaceWith(form);
            password.value = '';
            showError(message || '');
            (login.value ? password : login).focus();
        }

        function finishWith(recoveryCode) {
            if (pending || !passkeyOptions) return Promise.resolve(null);
            const usingCode = recoveryCode !== undefined;
            if (usingCode && !String(recoveryCode).trim()) {
                showPasskeyError(T('signIn.recoveryMissing'), recovery);
                return Promise.resolve(null);
            }
            setPending(true);
            setBusy(true, passkeyButton, usingCode ? T('signIn.busy') : T('signIn.passkeyBusy'));
            showPasskeyError('');
            return finishSignIn(coordinatedFetch, win, passkeyOptions, trusted.checked, recoveryCode).then(function (result) {
                if (result.ok) {
                    // Signing in with the passkey of a spend whose answer was lost proves the spend.
                    if (lostSpend && lostSpend.passkeyId && result.passkeyId === lostSpend.passkeyId) {
                        forgetHandoff(win, lostSpend.code);
                    }
                    const notices = result.body && result.body.notices;
                    if (knownNotices(notices).length) {
                        // The session exists now: a reload before Continue must find the choice recorded.
                        signedIn(result.body, new Promise(function (resolve) { noticesRead = resolve; }));
                        showNotices(notices);
                        return result;
                    }
                    // The button stays busy until the page reloads.
                    signedIn(result.body);
                    return result;
                }
                setPending(false);
                setBusy(false, passkeyButton);
                if (result.local) {
                    // Nothing reached the server: the waiting sign-in still takes an answer.
                    showPasskeyError(T(result.error === 'passkey_unsupported' ? 'signIn.passkeyUnsupported'
                        : 'signIn.passkeyCancelled'));
                    return result;
                }
                leavePasskeyForm(messageFor(result));
                return result;
            });
        }
        let shownVersions = [];
        function showNotices(notices) {
            shownVersions = knownNotices(notices).map(function (notice) { return notice.version; });
            noticeLines(notices).forEach(function (text) { noticesList.appendChild(element(doc, 'li', {}, text)); });
            passkeyForm.replaceWith(noticesView);
            noticesTitle.focus();
        }
        // The notices stay in Settings when the dismissal fails: the sign-in goes on either way.
        let dismissing = false;
        noticesDone.addEventListener('click', function () {
            if (dismissing) return;
            dismissing = true;
            setBusy(true, noticesDone, T('account.notices.dismissing'));
            function done() { noticesRead(); }
            postJson(coordinatedFetch, DISMISS_NOTICES_PATH, { versions: shownVersions }).then(done, done);
        });
        passkeyForm.addEventListener('submit', function (event) {
            event.preventDefault();
            if (!recoveryWrap.hidden) finishWith(recovery.value);
            else finishWith();
        });
        toRecovery.addEventListener('click', function () {
            if (pending) return;
            recoveryWrap.hidden = false;
            passkeyButton.textContent = T('signIn.submit');
            showPasskeyError('');
            recovery.focus();
        });
        passkeyBack.addEventListener('click', function () { if (!pending) leavePasskeyForm(''); });

        function showRecoveryCodes(codes, account) {
            shownCodes = { codes: codes, login: account };
            while (codesList.firstChild) codesList.removeChild(codesList.firstChild);
            codes.forEach(function (text) { codesList.appendChild(element(doc, 'li', {}, text)); });
            codeForm.replaceWith(codesView);
            codesDone.focus();
        }
        codesDone.addEventListener('click', function () {
            shownCodes = null;
            codesStatus.textContent = '';
            forgetPrintedRecoveryCodes();
            while (codesList.firstChild) codesList.removeChild(codesList.firstChild);
            codesView.replaceWith(form);
            showNotice(T('signIn.passwordSet'));
            login.focus();
            settle();
        });

        function submitCode() {
            if (pending) return Promise.resolve(null);
            if (!code.value.trim()) {
                showCodeError(T('signIn.codeMissing'), code);
                return Promise.resolve(null);
            }
            if (!newPassword.value) {
                showCodeError(T('account.password.required'), newPassword);
                return Promise.resolve(null);
            }
            if (Array.from(newPassword.value).length < MIN_PASSWORD_CHARS) {
                showCodeError(T('account.password.tooShort'), newPassword);
                return Promise.resolve(null);
            }
            if (newPassword.value !== again.value) {
                showCodeError(T('signIn.passwordsDiffer'), again);
                return Promise.resolve(null);
            }
            setPending(true);
            setBusy(true, codeButton, T('signIn.finishingSetup'));
            showCodeError('');
            const sent = code.value.trim();
            return spendCode(coordinatedFetch, win, sent, newPassword.value).then(function (result) {
                setPending(false);
                setBusy(false, codeButton);
                if (result.error === 'result_lost') {
                    heldCode = sent;
                    lostSpend = { code: sent, passkeyId: result.passkeyId };
                    showSignInForm(T(result.passkeyId ? 'signIn.setupResultLost' : 'signIn.resetResultLost'));
                    return result;
                }
                if (result.ok) {
                    heldCode = '';
                    if (result.recoveryCodes && result.recoveryCodes.length) {
                        [code, newPassword, again].forEach(function (input) { input.value = ''; });
                        showCodeError('');
                        showRecoveryCodes(result.recoveryCodes, result.login);
                        return result;
                    }
                    showSignInForm(T('signIn.passwordSet'));
                    return result;
                }
                const keepPassword = result.error === 'passkey_cancelled' || result.error === 'passkey_unsupported'
                    || result.error === 'passkey_refused';
                if (!keepPassword) {
                    newPassword.value = '';
                    again.value = '';
                }
                showCodeError(setupMessageFor(result), result.error === 'password_refused' ? newPassword
                    : keepPassword ? codeButton : code);
                return result;
            });
        }
        codeForm.addEventListener('submit', function (event) {
            event.preventDefault();
            void submitCode();
        });
        codeForm.addEventListener('input', settle);
        toCode.addEventListener('click', function () { if (!pending) showCodeForm(); });
        back.addEventListener('click', function () {
            if (pending) return;
            heldCode = code.value;
            showSignInForm('');
        });

        function submit() {
            if (pending) return Promise.resolve(null);
            if (!login.value || !password.value) {
                showError(T('signIn.missing'));
                (login.value ? password : login).focus();
                return Promise.resolve(null);
            }
            setPending(true);
            setBusy(true);
            showError('');
            showNotice('');
            return Promise.resolve()
                .then(function () { return scope.signIn(login.value, password.value); })
                .catch(function () { return { ok: false, error: 'unreachable' }; })
                .then(function (result) {
                    if (result && result.ok) {
                        // The button stays busy until the page reloads.
                        signedIn(result.body);
                        return result;
                    }
                    setPending(false);
                    setBusy(false);
                    password.value = '';
                    if (result && result.step === 'passkey') {
                        showPasskeyForm(result.options);
                        if (webAuthn(win)) return finishWith().then(function () { return result; });
                        showPasskeyError(T('signIn.passkeyUnsupported'));
                        return result;
                    }
                    const refused = !!result && result.error === 'invalid_credentials';
                    showError(messageFor(result) + (resume && refused ? ' ' + T('signIn.resume.accountClosed') : ''));
                    password.focus();
                    return result;
                });
        }
        form.addEventListener('submit', function (event) {
            event.preventDefault();
            void submit();
        });

        lostSpend = handedOver ? readLostSpend(win, handedOver) : null;
        if (lostSpend) {
            heldCode = lostSpend.code;
            showSignInForm(T(lostSpend.passkeyId ? 'signIn.setupResultLost' : 'signIn.resetResultLost'));
        } else if (handedOver) {
            heldCode = handedOver;
            code.value = handedOver;
            form.replaceWith(codeForm);
            newPassword.focus();
        } else if (resume && resume.typing) {
            title.setAttribute('tabindex', '-1');
            title.focus();
        } else {
            (login.value ? password : login).focus();
        }
        return {
            dialog: dialog, submit: submit, submitCode: submitCode, finish: finishWith, close: close, whenIdle: whenIdle,
        };
    }

    /** Shows the dialog once `scope.resolve()` found nobody signed in. `reload(null)`: another window signed in. */
    function startSignIn(scope, doc, reload) {
        if (!scope || typeof scope.resolve !== 'function' || typeof scope.needsSignIn !== 'function') {
            return Promise.resolve(false);
        }
        return scope.resolve().then(function () {
            if (!scope.needsSignIn()) return false;
            const shown = showSignIn(doc, scope, reload);
            // A sign-in in another window also signs this one in.
            scope.subscribe(function (event) {
                if (event.type === 'signed-in') shown.whenIdle(function () { reload(null); });
            });
            return true;
        }, function () { return false; });
    }

    /**
     * The wait for a sign-in on a page that lost its session. `open()` shows
     * the dialog again after "Not now". `reload()` runs when another account
     * signed in, or this one signed out: the page belongs to neither.
     */
    function watchSession(scope, doc, reload) {
        let waiting = false;
        let shown = null;
        // Keys typed into a note must not go on in the password field: the dialog waits for a pause.
        let typedAt = 0;
        doc.addEventListener('input', function () { typedAt = Date.now(); }, true);
        function openAfterTyping(deadline) {
            const wait = Math.min(typedAt + TYPING_PAUSE_MS, deadline) - Date.now();
            if (wait <= 0) open();
            else root.setTimeout(function () { openAfterTyping(deadline); }, wait);
        }
        function open() {
            if (!waiting || doc.getElementById(DIALOG_ID)) return;
            scope.trustedDevice().catch(function () { return false; }).then(function (trusted) {
                if (!waiting || doc.getElementById(DIALOG_ID)) return;
                shown = showSignIn(doc, scope, finish, {
                    login: scope.login(), trusted: trusted === true, unsentText: root.prksUnsentText,
                    typing: Date.now() - typedAt < TYPING_PAUSE_MS,
                });
            });
        }
        function finish(choice) {
            const dialog = shown;
            scope.confirmSession({ trusted: choice.trusted, signedIn: choice.signedIn }).then(function (own) {
                return Promise.resolve(choice.until).then(function () { return scope.verify(); }).then(function (state) {
                    // The page goes on only for the account it shows.
                    if (!scope.isRetired() && (own || state === 'same')) dialog.close();
                    else reload();
                });
            });
        }
        function end(next) {
            waiting = false;
            if (shown && shown.dialog.isConnected) shown.whenIdle(next);
            else next();
        }
        scope.subscribe(function (event) {
            if (event.type === 'signed-out') {
                waiting = true;
                openAfterTyping(Date.now() + TYPING_WAIT_MAX_MS);
            } else if (event.type === 'signed-in' && waiting) {
                end(function () { if (shown) shown.close(); });
            } else if (event.type === 'retired' && waiting) {
                end(reload);
            }
        });
        return { open: open };
    }

    const api = {
        prksSignInMessage: messageFor,
        prksSetupMessage: setupMessageFor,
        prksSetPasswordWithCode: setPasswordWithCode,
        prksFinishSignIn: finishSignIn,
        prksSignInNoticeLines: noticeLines,
        prksShowSignIn: showSignIn,
        prksStartSignIn: startSignIn,
        prksWatchSession: watchSession,
    };
    Object.keys(api).forEach(function (k) { root[k] = api[k]; });
    // Settings (Vue) proves and adds passkeys with the same WebAuthn JSON codec, and saves the same recovery codes.
    root.prksGetPasskey = function (options, signal) { return getPasskey(root, options, signal); };
    root.prksCreatePasskey = function (options) { return createPasskey(root, options); };
    /** First-run setup adds the owner's passkey with the password still in the page (features/setup). */
    root.prksCreateOwnerPasskey = function (fetchImpl, code, password) {
        return spendCode(fetchImpl, root, code, password);
    };
    root.prksPasskeyFailure = webAuthnFailure;
    root.prksCopyRecoveryCodes = copyRecoveryCodes;
    root.prksDownloadRecoveryCodes = downloadRecoveryCodes;
    root.prksPrintRecoveryCodes = printRecoveryCodes;
    root.prksForgetPrintedRecoveryCodes = forgetPrintedRecoveryCodes;

    if (root.document && root.prksBrowserScope) {
        const doc = root.document;
        const begin = function () {
            const scope = root.prksBrowserScope;
            const reload = function () { root.location.reload(); };
            root.prksOpenSignIn = watchSession(scope, doc, reload).open;
            startSignIn(scope, doc, function (choice) {
                if (!choice) {
                    reload();
                    return;
                }
                scope.confirmSession({ trusted: choice.trusted, signedIn: choice.signedIn })
                    .then(function () { return choice.until; })
                    .then(reload);
            });
        };
        if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', begin);
        else begin();
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : globalThis);
