/**
 * PRKS sign-in -- the page a browser with no session sees (PG-C2 #641).
 *
 * Every web process authenticates (`PRKS_AUTH=session` by default), so a
 * browser that is not signed in gets 401 from every `/api/` route. When the
 * page's first session read answers 401 (`prksBrowserScope.needsSignIn()`),
 * this module shows one dialog over the application: Login, Password and
 * Sign in. A successful `POST /api/login` reloads the page, so the browser
 * scope and every store bind to the signed-in account from the start (a
 * page's scope is fixed once resolved). Nothing else changes: an unreachable
 * server, a page bound offline and a testing instance in `loopback-owner`
 * mode (whose session read always succeeds) never see it.
 *
 * The dialog uses the shared dialog family (`.modal-backdrop`, `.modal`,
 * `.modal-header`, `.modal-body`) and the field and button primitives
 * (DESIGN.md "Dialogs", "Fields and forms", "Buttons"). It has no close
 * control and ignores Escape: there is nothing behind it to return to. The
 * application behind it is `inert` while it is open, and its keyboard
 * handlers see no key (stopped at the window in the capture phase). Both are
 * a documented DESIGN.md exception ("Documented exceptions": sign-in dialog).
 *
 * A person whose Library owner gave them a one-time code (a new account, or
 * a forgotten password, #1791) switches the dialog to "Set a password with a
 * code": Code, New password, New password again. `POST /api/account/setup`
 * spends the code; the dialog then returns to sign-in. Only one form is in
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
    const SETUP_PATH = '/api/account/setup';
    // Keep in step with MIN_PASSWORD_CHARS on the server.
    const MIN_PASSWORD_CHARS = 15;
    const PASSWORD_REASONS = {
        empty: 'required', required: 'required', too_short: 'tooShort', too_long: 'tooLong',
        common: 'common', context: 'context', unchanged: 'unchanged',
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
        if (result.error === 'password_refused') {
            const reason = String(result.reason || '').replace(/^password_/, '');
            return T('account.password.' + (PASSWORD_REASONS[reason] || 'invalid'));
        }
        if (result.error === 'unreachable' || result.error === 'unavailable') return T('signIn.unreachable');
        return T('signIn.codeFailed');
    }

    /**
     * Spends a one-time code on a new password (`POST /api/account/setup`).
     * Resolves `{ ok: true }` or `{ ok: false, error, reason }`.
     */
    function setPasswordWithCode(fetchImpl, code, newPassword) {
        return Promise.resolve().then(function () {
            return fetchImpl(SETUP_PATH, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify({ code: String(code || '').trim(), new_password: String(newPassword || '') }),
            });
        }).then(function (response) {
            if (response && response.ok) return { ok: true };
            if (!response || response.status >= 502) return { ok: false, error: 'unreachable' };
            return Promise.resolve(response.json()).then(function (body) {
                return {
                    ok: false,
                    error: body && typeof body.error === 'string' ? body.error : 'refused',
                    reason: body && typeof body.reason === 'string' ? body.reason : null,
                };
            }, function () { return { ok: false, error: 'refused' }; });
        }, function () { return { ok: false, error: 'unreachable' }; });
    }

    function element(doc, tag, attrs, text) {
        const el = doc.createElement(tag);
        Object.keys(attrs || {}).forEach(function (name) { el.setAttribute(name, attrs[name]); });
        if (text) el.textContent = text;
        return el;
    }

    /**
     * Builds the dialog in `doc` and wires it to `scope.signIn`. Returns
     * `{ dialog, submit }`; `reload` runs after a successful sign-in.
     */
    function showSignIn(doc, scope, reload) {
        const existing = doc.getElementById(DIALOG_ID);
        if (existing) return { dialog: existing, submit: null };

        // Everything else in the body is inert, also what mounts later.
        function isOwn(el) { return el.id === DIALOG_ID || el.id === BACKDROP_ID; }
        function makeInert(el) { if (el.nodeType === 1 && !isOwn(el)) el.setAttribute('inert', ''); }
        Array.prototype.slice.call(doc.body.children).forEach(makeInert);
        const Observer = doc.defaultView && doc.defaultView.MutationObserver;
        if (typeof Observer === 'function') {
            new Observer(function (records) {
                records.forEach(function (rec) { Array.prototype.slice.call(rec.addedNodes).forEach(makeInert); });
            }).observe(doc.body, { childList: true });
        }

        const backdrop = element(doc, 'div', { id: BACKDROP_ID, class: 'modal-backdrop' });
        const dialog = element(doc, 'div', {
            id: DIALOG_ID,
            class: 'modal',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-labelledby': DIALOG_ID + '-title',
        });
        const header = element(doc, 'div', { class: 'modal-header' });
        header.appendChild(element(doc, 'h3', { id: DIALOG_ID + '-title' }, T('signIn.title')));
        dialog.appendChild(header);

        const body = element(doc, 'div', { class: 'modal-body' });
        const form = element(doc, 'form', { class: 'prks-stack', novalidate: '' });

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
        actions.appendChild(toCode);
        form.appendChild(actions);
        body.appendChild(form);

        const codeForm = element(doc, 'form', { id: DIALOG_ID + '-code-form', class: 'prks-stack', novalidate: '' });
        codeForm.appendChild(element(doc, 'p', { class: 'prks-field__help' }, T('signIn.codeHint')));
        const codeErrorId = DIALOG_ID + '-code-error';
        const code = field(DIALOG_ID + '-code', T('signIn.code'), 'text', 'one-time-code', codeForm, codeErrorId);
        code.setAttribute('autocapitalize', 'none');
        const newPassword = field(DIALOG_ID + '-new-password', T('signIn.newPassword'), 'password', 'new-password',
            codeForm, codeErrorId);
        codeForm.appendChild(element(doc, 'p', { class: 'prks-field__help' }, T('account.password.help')));
        const again = field(DIALOG_ID + '-new-again', T('signIn.newPasswordAgain'), 'password', 'new-password',
            codeForm, codeErrorId);
        const codeError = element(doc, 'p', { id: codeErrorId, class: 'prks-field__error', role: 'alert', 'aria-live': 'polite' });
        codeError.hidden = true;
        codeForm.appendChild(codeError);
        const codeActions = element(doc, 'div', { class: 'prks-form-actions' });
        const codeButton = element(doc, 'button', { type: 'submit', class: 'prks-btn prks-btn--primary' }, T('signIn.setPassword'));
        const back = element(doc, 'button', { id: DIALOG_ID + '-back', type: 'button', class: 'prks-btn prks-btn--ghost' },
            T('signIn.back'));
        codeActions.appendChild(codeButton);
        codeActions.appendChild(back);
        codeForm.appendChild(codeActions);
        dialog.appendChild(body);

        doc.body.appendChild(backdrop);
        doc.body.appendChild(dialog);
        // The application's own keys (Escape closing modals, shortcuts) never
        // reach it while this dialog is open: stopped at the window, before the
        // document listeners. Default actions (typing, Enter) still happen.
        const win = doc.defaultView;
        if (win && typeof win.addEventListener === 'function') {
            win.addEventListener('keydown', function (event) {
                if (dialog.isConnected) event.stopPropagation();
            }, true);
        }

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

        function showCodeForm() {
            showError('');
            showNotice('');
            password.value = '';
            form.replaceWith(codeForm);
            code.focus();
        }

        function showSignInForm(message) {
            [code, newPassword, again].forEach(function (input) { input.value = ''; });
            showCodeError('');
            codeForm.replaceWith(form);
            showNotice(message || '');
            login.focus();
        }

        // One request at a time in the whole dialog, and no form switch while
        // it runs: its answer always lands in the form that sent it.
        let pending = false;
        function setPending(value) {
            pending = value;
            toCode.disabled = value;
            back.disabled = value;
        }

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
            setBusy(true, codeButton, T('signIn.settingPassword'));
            showCodeError('');
            return setPasswordWithCode(coordinatedFetch, code.value, newPassword.value).then(function (result) {
                setPending(false);
                setBusy(false, codeButton);
                if (result.ok) {
                    showSignInForm(T('signIn.passwordSet'));
                    return result;
                }
                newPassword.value = '';
                again.value = '';
                showCodeError(setupMessageFor(result), result.error === 'password_refused' ? newPassword : code);
                return result;
            });
        }
        codeForm.addEventListener('submit', function (event) {
            event.preventDefault();
            submitCode();
        });
        toCode.addEventListener('click', function () { if (!pending) showCodeForm(); });
        back.addEventListener('click', function () { if (!pending) showSignInForm(''); });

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
                        reload();
                        return result;
                    }
                    setPending(false);
                    setBusy(false);
                    password.value = '';
                    showError(messageFor(result));
                    password.focus();
                    return result;
                });
        }
        form.addEventListener('submit', function (event) {
            event.preventDefault();
            submit();
        });

        login.focus();
        return { dialog: dialog, submit: submit, submitCode: submitCode };
    }

    /** Shows the dialog once `scope.resolve()` found nobody signed in. */
    function startSignIn(scope, doc, reload) {
        if (!scope || typeof scope.resolve !== 'function' || typeof scope.needsSignIn !== 'function') {
            return Promise.resolve(false);
        }
        return scope.resolve().then(function () {
            if (!scope.needsSignIn()) return false;
            showSignIn(doc, scope, reload);
            return true;
        }, function () { return false; });
    }

    const api = {
        prksSignInMessage: messageFor,
        prksSetupMessage: setupMessageFor,
        prksSetPasswordWithCode: setPasswordWithCode,
        prksShowSignIn: showSignIn,
        prksStartSignIn: startSignIn,
    };
    Object.keys(api).forEach(function (k) { root[k] = api[k]; });

    if (root.document && root.prksBrowserScope) {
        const doc = root.document;
        const begin = function () {
            startSignIn(root.prksBrowserScope, doc, function () { root.location.reload(); });
        };
        if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', begin);
        else begin();
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : globalThis);
