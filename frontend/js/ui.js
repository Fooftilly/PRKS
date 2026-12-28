/**
 * Message `key` as escaped HTML. Each `html` value is markup the caller built
 * and escaped; it fills its placeholder unchanged. Plain `params` are text.
 */
function prksTHtml(key, html, params) {
    const marks = {};
    for (const name of Object.keys(html || {})) marks[name] = `\u0001${name}\u0001`;
    let out = prksEscapeHtml(window.prksI18n.t(key, Object.assign({}, params, marks)));
    for (const name of Object.keys(marks)) out = out.split(marks[name]).join(html[name]);
    return out;
}

window.prksTHtml = prksTHtml;

const PRKS_AUTOSIZE_TEXTAREA_SELECTOR = [
    '#pd-about',
    '#pd-links-other',
    '#person-about',
    '#person-links-other',
    '#folder-description',
    '#playlist-description',
    '#group-description',
    '#work-private-notes',
    '#work-abstract',
    '#prks-playlist-edit-desc',
    '#gd-description',
    '#meta-abstract',
    'textarea.prks-private-notes-input'
].join(', ');

const PRKS_MODAL_UNSAVED_CONFIRM_IDS = new Set([
    'work-modal',
    'folder-modal',
    'person-modal',
    'group-modal',
    'role-modal',
    'playlist-modal',
    'saved-view-modal',
]);

function prksGetModalBaselineStore() {
    if (!window.__prksModalFormBaseline || typeof window.__prksModalFormBaseline !== 'object') {
        window.__prksModalFormBaseline = {};
    }
    return window.__prksModalFormBaseline;
}

function prksSerializeModalFormState(modalId) {
    const modalEl = document.getElementById(modalId);
    if (!modalEl) return '';
    const fields = modalEl.querySelectorAll('input, textarea, select');
    const parts = [];
    fields.forEach((el, idx) => {
        const tag = (el.tagName || '').toLowerCase();
        const type = (el.type || '').toLowerCase();
        const key = `${tag}:${type}:${el.id || el.name || idx}`;
        if (tag === 'select') {
            const opts = Array.from(el.options || []).map((opt) => `${opt.value}:${opt.selected ? '1' : '0'}`);
            parts.push([key, opts.join('|')]);
            return;
        }
        if (type === 'checkbox' || type === 'radio') {
            parts.push([key, el.checked ? '1' : '0']);
            return;
        }
        if (type === 'file') {
            const files = Array.from(el.files || []).map((f) => `${f.name}:${f.size}:${f.lastModified}`);
            parts.push([key, files.join('|')]);
            return;
        }
        parts.push([key, String(el.value || '')]);
    });
    return JSON.stringify(parts);
}

function prksCaptureModalBaseline(modalId) {
    if (!modalId) return;
    // A dialog the Vue modal host renders keeps its own baseline (#1036).
    const host = prksDialogHostFor(modalId);
    if (host) {
        host.captureDialogBaseline(modalId);
        return;
    }
    const store = prksGetModalBaselineStore();
    store[modalId] = prksSerializeModalFormState(modalId);
}

function prksModalBaselineReadyStore() {
    if (!window.__prksModalBaselineReady || typeof window.__prksModalBaselineReady !== 'object') {
        window.__prksModalBaselineReady = {};
    }
    return window.__prksModalBaselineReady;
}

function prksScheduleModalBaselineCapture(modalId) {
    if (!modalId) return;
    const ready = prksModalBaselineReadyStore();
    const generationKey = modalId + '::gen';
    const generation = (Number(ready[generationKey]) || 0) + 1;
    ready[modalId] = false;
    ready[generationKey] = generation;
    const stillCurrent = () => ready[generationKey] === generation
        && !document.getElementById(modalId)?.classList.contains('hidden');
    // Capture before the next task. A later frame may adopt layout-only
    // updates, but never a value the user has already changed.
    if (stillCurrent()) prksCaptureModalBaseline(modalId);
    requestAnimationFrame(() => {
        if (!stillCurrent()) return;
        const store = prksGetModalBaselineStore();
        const baseline = Object.prototype.hasOwnProperty.call(store, modalId) ? store[modalId] : null;
        if (baseline == null || prksSerializeModalFormState(modalId) === baseline) {
            prksCaptureModalBaseline(modalId);
        }
        ready[modalId] = true;
    });
}

// The create-form dialogs are rendered by the Vue modal host (#1036). It owns
// which one is open, each opening's generation and its inert state; the
// dialog root reflects them as `hidden`, `data-prks-open-generation` and
// `inert`, so the readers below still query the DOM.
function prksDialogHostFor(id) {
    const host = window.prksModalHost;
    return host && typeof host.ownsDialog === 'function' && host.ownsDialog(String(id || '')) ? host : null;
}

function prksHideAllModalShells() {
    const settingsModal = document.getElementById('settings-modal');
    const settingsWasOpen = settingsModal && !settingsModal.classList.contains('hidden');
    document.querySelectorAll('.modal:not([data-prks-dialog])').forEach(m => m.classList.add('hidden'));
    const host = window.prksModalHost;
    if (host && typeof host.hideDialogs === 'function') host.hideDialogs();
    if (settingsWasOpen && typeof window.prksSettingsClosed === 'function') window.prksSettingsClosed();
}

function prksGetActiveModalId() {
    const modal = document.querySelector('.modal:not(.hidden)');
    return modal ? modal.id : '';
}

function prksModalNeedsUnsavedConfirm(modalId) {
    return PRKS_MODAL_UNSAVED_CONFIRM_IDS.has(String(modalId || ''));
}

function prksModalHasUnsavedChanges(modalId) {
    if (!modalId || !prksModalNeedsUnsavedConfirm(modalId)) return false;
    // A dialog the Vue modal host renders compares its fields with the
    // baseline its opening took once prepared (#1036). The store below is
    // the fallback before the host has mounted.
    const host = prksDialogHostFor(modalId);
    if (host) return host.isDialogDirty(modalId) === true;
    const store = prksGetModalBaselineStore();
    const baseline = Object.prototype.hasOwnProperty.call(store, modalId) ? store[modalId] : null;
    if (baseline == null) return false;
    const now = prksSerializeModalFormState(modalId);
    return baseline !== now;
}

function prksResetModalBaselines() {
    window.__prksModalFormBaseline = {};
    window.__prksModalBaselineReady = {};
    const host = prksReadModalHost();
    if (host && typeof host.resetDialogBaselines === 'function') host.resetDialogBaselines();
}

// Not named prksModalHost: a classic-script function declaration is the
// window binding, and the Vue host assigns that same property to its API.
function prksReadModalHost() {
    const host = window.prksModalHost;
    return host && typeof host === 'object' ? host : null;
}

function prksIsModalUnsavedConfirmOpen() {
    const host = prksReadModalHost();
    if (host && typeof host.isUnsavedConfirmOpen === 'function') return !!host.isUnsavedConfirmOpen();
    const root = document.getElementById('prks-modal-unsaved-confirm');
    return !!(root && !root.classList.contains('hidden'));
}

function prksHideModalUnsavedConfirm(options) {
    const host = prksReadModalHost();
    if (host && typeof host.hideUnsavedConfirm === 'function') host.hideUnsavedConfirm(options);
}

function prksOpenModalUnsavedConfirm(onDiscard) {
    const host = prksReadModalHost();
    if (!host || typeof host.openUnsavedConfirm !== 'function') {
        // The feature shell can be open before the Vue dialog host mounts.
        // Discarding here would drop the draft with no confirmation. Leave
        // the modal open; the next close request asks once the host exists.
        return;
    }
    host.openUnsavedConfirm(typeof onDiscard === 'function' ? onDiscard : null);
}

function prksIsModalConfirmOpen() {
    const host = prksReadModalHost();
    if (host && typeof host.isConfirmOpen === 'function') return !!host.isConfirmOpen();
    const root = document.getElementById('prks-modal-confirm');
    return !!(root && !root.classList.contains('hidden'));
}

/**
 * In-app confirm dialog. The Vue modal host paints it; this is the classic call site.
 * @returns {Promise<boolean>}
 */
function prksConfirmDialog(options = {}) {
    const host = prksReadModalHost();
    if (!host || typeof host.confirm !== 'function') return Promise.resolve(false);
    return host.confirm(options || {});
}

/**
 * Single-button in-app alert (reuses #prks-modal-confirm).
 * @returns {Promise<void>}
 */
function prksAlertDialog(options = {}) {
    return prksConfirmDialog({
        title: options.title != null ? String(options.title) : prksI18n.t('dialogs.notice'),
        message: options.message != null ? String(options.message) : '',
        messageHtml: options.messageHtml != null ? String(options.messageHtml) : '',
        confirmLabel: options.okLabel != null ? String(options.okLabel) : prksI18n.t('dialogs.ok'),
        alertOnly: true,
    }).then(() => {});
}

const PRKS_INLINE_COPY_FLASH_MS = 1500;
const _prksInlineCopyFlashTimers = new WeakMap();

/**
 * Brief check/error flash on small inline copy icon buttons.
 * @param {HTMLElement|null|undefined} btn
 * @param {boolean} ok
 */
function prksFlashInlineCopyButton(btn, ok = true) {
    if (!btn || !(btn instanceof HTMLElement)) return;
    const prev = _prksInlineCopyFlashTimers.get(btn);
    if (prev) clearTimeout(prev);
    if (!btn.dataset.prksFlashRestore) {
        btn.dataset.prksFlashRestore = btn.innerHTML;
        btn.dataset.prksFlashTitle = btn.getAttribute('title') || '';
        btn.dataset.prksFlashAria = btn.getAttribute('aria-label') || '';
    }
    const label = ok ? 'Copied' : 'Copy failed';
    btn.classList.remove('inline-action-btn--copied', 'inline-action-btn--error');
    btn.classList.add(ok ? 'inline-action-btn--copied' : 'inline-action-btn--error');
    btn.setAttribute('title', label);
    btn.setAttribute('aria-label', label);
    const iconName = ok ? 'check' : 'x';
    btn.innerHTML =
        typeof prksIcon === 'function' ? prksIcon(iconName, { size: 'sm' }) : label;
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(btn);
    const t = setTimeout(() => {
        btn.innerHTML = btn.dataset.prksFlashRestore || '';
        btn.setAttribute('title', btn.dataset.prksFlashTitle || '');
        btn.setAttribute('aria-label', btn.dataset.prksFlashAria || '');
        delete btn.dataset.prksFlashRestore;
        delete btn.dataset.prksFlashTitle;
        delete btn.dataset.prksFlashAria;
        btn.classList.remove('inline-action-btn--copied', 'inline-action-btn--error');
        if (typeof prksRefreshIcons === 'function') prksRefreshIcons(btn);
        _prksInlineCopyFlashTimers.delete(btn);
    }, PRKS_INLINE_COPY_FLASH_MS);
    _prksInlineCopyFlashTimers.set(btn, t);
}

function prksShowDuplicateRoleLinkAlert(roleType) {
    const rt = String(roleType || '').trim();
    return prksAlertDialog({
        title: prksI18n.t('dialogs.alreadyLinked.title'),
        message: prksI18n.t('dialogs.alreadyLinked.message', {
            role: rt && typeof prksRoleLabel === 'function' ? prksRoleLabel(rt) : rt || prksI18n.t('common.role.linked'),
        }),
    });
}

function prksAlertMessage(message, title = 'Notice') {
    return prksAlertDialog({ title, message: String(message ?? '') });
}

const _prksButtonBusySnapshots = new WeakMap();

/**
 * Shared busy-button helper: disable, set aria-busy, swap in a busy label, and
 * later restore the exact original contents. Safe to call repeatedly with the
 * same busy state -- only the first busy(true) snapshots the idle contents.
 * busy(false) without an owning snapshot is a true no-op: the helper must
 * never enable, re-content, or otherwise touch a control whose busy state it
 * did not itself create.
 * @param {HTMLElement|null|undefined} button
 * @param {boolean} busy
 * @param {{busyLabel?: string}} [options]
 */
function prksSetButtonBusy(button, busy, options = {}) {
    if (!button) return;
    if (busy) {
        if (!_prksButtonBusySnapshots.has(button)) {
            _prksButtonBusySnapshots.set(button, {
                html: button.innerHTML,
                disabled: !!button.disabled,
                ariaBusy: button.getAttribute('aria-busy'),
            });
        }
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        if (options.busyLabel != null) button.textContent = String(options.busyLabel);
        return;
    }
    const snap = _prksButtonBusySnapshots.get(button);
    if (!snap) return;
    button.innerHTML = snap.html;
    button.disabled = snap.disabled;
    if (snap.ariaBusy == null) {
        button.removeAttribute('aria-busy');
    } else {
        button.setAttribute('aria-busy', snap.ariaBusy);
    }
    _prksButtonBusySnapshots.delete(button);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(button);
}

/**
 * Copies text to the clipboard: the Clipboard API first, then a hidden
 * textarea and `execCommand('copy')` where the API is missing or refused
 * (for example LAN/HTTP pages, which are not a secure context). Rejects when
 * neither copies. One helper for classic callers (PDF annotation links) and
 * Vue (recovery Review and Settings → Diagnostics).
 * @param {string} text
 * @returns {Promise<void>}
 */
async function prksCopyTextToClipboard(text) {
    // An empty draft body is real text too: it replaces the clipboard, never a silent no-op.
    const s = text == null ? '' : String(text);
    let clipboardErr = null;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
            await navigator.clipboard.writeText(s);
            return;
        } catch (e) {
            clipboardErr = e;
        }
    }

    // Fallback for older browsers / blocked clipboard access.
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const ta = document.createElement('textarea');
    ta.value = s;
    ta.setAttribute('readonly', 'readonly');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    // The copy event carries the text itself: an empty selection (an empty
    // draft body) would otherwise copy nothing and still report success.
    const onCopy = (e) => {
        if (!e.clipboardData) return;
        e.clipboardData.setData('text/plain', s);
        e.preventDefault();
    };
    document.addEventListener('copy', onCopy);
    try {
        ta.select();
        const ok = document.execCommand('copy');
        if (!ok) throw clipboardErr || new Error('Copy failed');
    } finally {
        document.removeEventListener('copy', onCopy);
        document.body.removeChild(ta);
        // The copy button keeps focus (dialogs keep their keyboard position).
        if (restore && restore.isConnected) {
            try {
                restore.focus({ preventScroll: true });
            } catch (_e) {}
        }
    }
}

/**
 * Shared destructive-confirm for both PDF annotation-delete entry points
 * (annotation editor Delete, annotation-list row Delete) so the copy and
 * behavior can't drift between the two call sites.
 * @returns {Promise<boolean>}
 */
function prksConfirmDeletePdfAnnotation() {
    if (typeof prksConfirmDestructive === 'function') {
        return prksConfirmDestructive({
            title: prksI18n.t('dialogs.deleteAnnotation.title'),
            message: prksI18n.t('dialogs.deleteAnnotation.message'),
            confirmLabel: prksI18n.t('common.action.delete'),
        });
    }
    return Promise.resolve(window.confirm(prksI18n.t('dialogs.deleteAnnotation.fallback')));
}

function prksConfirmDestructive(options) {
    const o = options && typeof options === 'object' ? options : {};
    return prksConfirmDialog({
        title: o.title ?? prksI18n.t('dialogs.confirm'),
        message: o.message ?? '',
        confirmLabel: o.confirmLabel ?? prksI18n.t('dialogs.confirm'),
        cancelLabel: o.cancelLabel ?? prksI18n.t('common.action.cancel'),
        danger: o.danger !== false,
    });
}

function prksConfirmUnsavedRouteLeave(options) {
    const o = options && typeof options === 'object' ? options : {};
    return prksConfirmDialog({
        title: prksI18n.t('dialogs.discard.title'),
        message: o.message ?? prksI18n.t('dialogs.discard.message'),
        confirmLabel: prksI18n.t('dialogs.discard.confirm'),
        cancelLabel: prksI18n.t('dialogs.discard.keep'),
        danger: true,
    });
}

/** Tag and publisher dialogs own a private backdrop and close function. */
const PRKS_STANDALONE_PAGE_MODAL_CLOSERS = {
    'tags-page-alias-modal': 'prksCloseTagsAliasModal',
    'tags-page-merge-modal': 'prksCloseTagsMergeModal',
    'publishers-page-alias-modal': 'prksVueClosePublishersAliasModal',
    'editor-recovery-review-modal': 'prksVueCloseRecoveryReview',
};

function prksCloseStandalonePageModal(modal) {
    const name = modal && PRKS_STANDALONE_PAGE_MODAL_CLOSERS[modal.id];
    const closer = name && window[name];
    if (typeof closer !== 'function') return false;
    closer(modal);
    return true;
}

function prksDismissModalInnerEscapeLayer() {
    const modal = document.querySelector('.modal:not(.hidden)');
    if (!modal) return false;
    // The shell captures Escape before the Settings search receives it.
    // Delegate to the existing Clear button so Vue also restores input focus.
    if (modal.id === 'settings-modal') {
        const search = modal.querySelector('.prks-settings-search');
        const clear = search?.querySelector('#prks-settings-find-clear');
        if (clear && search.contains(document.activeElement)) {
            clear.click();
            return true;
        }
    }
    // A Vue dialog's own open list is dismissed by the modal host before
    // this runs (#1036).
    const openPanel = modal.querySelector('.prks-doc-type-menu__panel:not(.hidden)');
    if (!openPanel) {
        // An inline confirmation or edit inside a classic modal closes before the modal does.
        const cancels = [...modal.querySelectorAll('[data-prks-escape-cancel]')]
            .filter((el) => el.getClientRects().length);
        if (!cancels.length) return false;
        const ready = cancels.filter((el) => !el.disabled);
        const cancel = ready.find((el) => el.closest('[data-prks-escape-scope]')?.contains(document.activeElement))
            || ready[0];
        // A panel that is still saving stays open, so Escape must not close the modal behind it.
        if (cancel) cancel.click();
        return true;
    }
    if (typeof prksCloseAllDocTypeMenus === 'function') {
        prksCloseAllDocTypeMenus(null);
    } else {
        openPanel.classList.add('hidden');
    }
    return true;
}

function requestModalClose(reason) {
    if (prksIsModalConfirmOpen() || prksIsModalUnsavedConfirmOpen()) return false;
    const activeModalId = prksGetActiveModalId();
    // A form that closes itself after a save has nothing left to lose.
    if (reason !== 'save' && activeModalId && prksModalHasUnsavedChanges(activeModalId)) {
        prksOpenModalUnsavedConfirm(() => {
            closeModals();
        });
        return false;
    }
    if (activeModalId === 'settings-modal' && window.prksHoldSettingsClose?.(closeModals)) return false;
    closeModals();
    return true;
}

function prksAutosizeTextarea(el) {
    if (!el || el.tagName !== 'TEXTAREA') return;
    if ((el.getAttribute && el.getAttribute('data-prks-role') === 'research-notes-editor') || el.id === 'research-notes-editor' || (el.getAttribute && el.getAttribute('data-prks-role') === 'pdf-annotation-popup-text')) return;
    const cs = window.getComputedStyle(el);
    const minH = parseFloat(cs.minHeight || '0');
    el.style.height = 'auto';
    const next = Math.max(el.scrollHeight || 0, Number.isFinite(minH) ? minH : 0);
    if (next > 0) {
        el.style.height = `${Math.ceil(next)}px`;
        el.dataset.prksAutosize = '1';
    }
}

function prksBindAutosizeTextareas(root = document) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    const textareas = scope.querySelectorAll(PRKS_AUTOSIZE_TEXTAREA_SELECTOR);
    textareas.forEach((el) => {
        if (!el || el.tagName !== 'TEXTAREA') return;
        if ((el.getAttribute && el.getAttribute('data-prks-role') === 'research-notes-editor') || el.id === 'research-notes-editor' || (el.getAttribute && el.getAttribute('data-prks-role') === 'pdf-annotation-popup-text')) return;
        if (el.dataset.prksAutosizeBound !== '1') {
            el.dataset.prksAutosizeBound = '1';
            el.addEventListener('input', () => prksAutosizeTextarea(el));
        }
        prksAutosizeTextarea(el);
    });
}

window.prksAutosizeTextarea = prksAutosizeTextarea;
window.prksBindAutosizeTextareas = prksBindAutosizeTextareas;

// Modal Logic
function openModal(id, options) {
    // `group-modal` has NO connectivity guard: creating a Person Group is
    // durable-first, under an id this device mints, so the modal opens and
    // saves with or without the server.
    // `playlist-modal` has none either, for the same reason: a Playlist is
    // created under an id this device mints, and anything added to it is
    // ordered behind that creation by the dependency mechanism.
    // `person-modal` has NO connectivity guard: creating a Person is
    // durable-first, so the modal opens and saves with or without the server.
    // `person-template-modal` never had one either -- it fills the unsaved
    // profile editor draft and performs no canonical mutation of its own.
    if (typeof window.prksCloseTagsAliasModal === 'function') {
        window.prksCloseTagsAliasModal();
    }
    // The create-form dialogs exist once the Vue modal host has mounted
    // (#1036). Before that there is nothing to show, so the opening is a
    // no-op rather than a backdrop over no dialog.
    const modalEl = document.getElementById(id);
    if (!modalEl) return;
    prksHideModalUnsavedConfirm({ restoreFocus: false });
    const backdrop = document.getElementById('modal-backdrop');
    if (backdrop && backdrop.classList.contains('hidden')) {
        // An opener that went busy (disabled) while it loaded what the dialog
        // shows has already lost focus, so it names itself (#487).
        const named = options && options.returnFocus;
        const ae = named && document.contains(named) ? named : document.activeElement;
        window.__prksModalFocusRestore = ae && ae !== document.body ? ae : window.__prksModalFocusRestore;
    }
    document.getElementById('modal-backdrop').classList.remove('hidden');
    prksHideAllModalShells();
    // A close-and-reopen can settle an older prepare after the new one is
    // visible. Each opening's generation lets it tell (`dialogs.ts`).
    let openGeneration;
    const dialogHost = prksDialogHostFor(id);
    if (dialogHost) {
        openGeneration = dialogHost.showDialog(id);
    } else {
        modalEl.classList.remove('hidden');
        openGeneration = (Number(modalEl.dataset.prksOpenGeneration) || 0) + 1;
        modalEl.dataset.prksOpenGeneration = String(openGeneration);
    }
    // The opener's own state, which the dialog's form may read while it
    // prepares (the role linker's Person or File, an index's create origin).
    if (id === 'role-modal') {
        prksCaptureRoleModalOrigin(openGeneration);
        if (options?.personId) window.__prksRoleModalOrigin.personId = String(options.personId);
    } else if (id === 'person-modal') {
        if (window.__prksPersonIndexCreateArmed) {
            window.__prksPersonIndexCreateArmed = false;
        } else {
            if (typeof window.prksClearPersonIndexCreateOrigin === 'function') {
                window.prksClearPersonIndexCreateOrigin();
            } else {
                window.__prksPersonIndexCreateOrigin = null;
            }
        }
    } else if (id === 'settings-modal') {
        // Orientation has to be corrected before openModal returns. If the
        // Vue surface is not installed yet, the next close is unchanged and
        // the bridge applies this open once it exists.
        if (typeof window.prksOpenSettingsToLastCategory === 'function') {
            window.prksOpenSettingsToLastCategory();
        } else {
            window.__prksSettingsOpenRequested = true;
        }
    } else if (id === 'group-modal') {
        if (window.__prksPersonGroupIndexCreateArmed) {
            window.__prksPersonGroupIndexCreateArmed = false;
        } else if (typeof window.prksClearPersonGroupIndexCreateOrigin === 'function') {
            window.prksClearPersonGroupIndexCreateOrigin();
        } else {
            window.__prksPersonGroupIndexCreateOrigin = null;
        }
    }
    // A Vue dialog's form runs its own opening: a blank form and its
    // catalogues (inert until they load), then the unsaved-changes baseline,
    // then focus in its first field (#1036, #603, #589).
    if (dialogHost) dialogHost.beginOpening(id);
    else prksScheduleModalBaselineCapture(id);
    requestAnimationFrame(() => prksBindAutosizeTextareas(modalEl));
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(modalEl);
}

// —— In-app help hints (popover + Settings toggle) ——
const PRKS_LS_HINTS = 'prks.ui.hints';

function prksGetHintsEnabled() {
    try {
        const raw = localStorage.getItem(PRKS_LS_HINTS);
        if (raw == null) return true;
        if (raw === '1' || raw === 'true') return true;
        if (raw === '0' || raw === 'false') return false;
        return true;
    } catch (_e) {
        return true;
    }
}

function prksSetHintsEnabled(enabled) {
    try {
        localStorage.setItem(PRKS_LS_HINTS, enabled ? '1' : '0');
    } catch (_e) {}
}

function prksApplyHintsPreferenceToDocument() {
    document.documentElement.dataset.prksHints = prksGetHintsEnabled() ? 'on' : 'off';
}

/** Trusted HTML per hint key (shown inside the shared popover). */
const PRKS_HINT_HTML = {
    'route-new-folder':
        '<p>Use <strong>New Folder</strong> in the top ribbon to add a folder.</p>',
    'route-new-playlist':
        '<p>Use <strong>New Playlist</strong> in the right-hand panel on this page.</p>',
    'route-new-person':
        '<p>Use <strong>New Person</strong> in the ribbon to add someone.</p>',
    'route-new-group':
        '<p>Use <strong>New Group</strong> on this page or in the ribbon.</p>',
    'route-progress-filters':
        '<p>Use the sidebar progress links to switch status filters.</p>',
    'notes-private-file': '<p>Notes for this file (saved with your library).</p>',
    'notes-private-folder': '<p>Notes for this folder (saved with your library).</p>',
    'group-edit-parent':
        '<p>Search or type a new top-level parent name (created on save).</p>',
    'upload-biblio-details':
        '<p>For a PDF: published date, original URL, publisher, location, edition, journal, volume, issue, pages, ISBN, DOI and thumbnail page. For YouTube: channel, date published and accessed date.</p>',
};

let __prksHintAnchor = null;

function prksEnsureHintPopoverEl() {
    let el = document.getElementById('prks-hint-popover');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'prks-hint-popover';
    el.className = 'prks-hint-popover hidden';
    el.setAttribute('role', 'region');
    el.setAttribute('aria-label', prksI18n.t('dialogs.help'));
    el.setAttribute('data-i18n-attr', 'aria-label:dialogs.help');
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '<div class="prks-hint-popover__inner"></div>';
    document.body.appendChild(el);
    return el;
}

function prksCloseHintPopover() {
    const pop = document.getElementById('prks-hint-popover');
    if (!pop) return;
    pop.classList.add('hidden');
    pop.setAttribute('aria-hidden', 'true');
    const inner = pop.querySelector('.prks-hint-popover__inner');
    if (inner) inner.innerHTML = '';
    document.querySelectorAll('.prks-hint-btn[aria-expanded="true"]').forEach((b) => {
        b.setAttribute('aria-expanded', 'false');
    });
    __prksHintAnchor = null;
}

function prksPositionHintPopover(anchor) {
    const pop = document.getElementById('prks-hint-popover');
    if (!pop || !anchor) return;
    const margin = 8;
    const gap = 6;
    pop.classList.remove('hidden');
    const rect = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth;
    const ph = pop.offsetHeight;
    let top = rect.bottom + gap;
    let left = rect.left + rect.width / 2 - pw / 2;
    if (top + ph > window.innerHeight - margin) {
        top = Math.max(margin, rect.top - gap - ph);
    }
    left = Math.max(margin, Math.min(left, window.innerWidth - margin - pw));
    top = Math.max(margin, Math.min(top, window.innerHeight - margin - ph));
    pop.style.top = `${Math.round(top)}px`;
    pop.style.left = `${Math.round(left)}px`;
}

function prksOpenHintPopover(anchor, hintType) {
    if (!prksGetHintsEnabled()) return;
    const html = PRKS_HINT_HTML[hintType];
    if (!html || !anchor) return;
    prksCloseHintPopover();
    const pop = prksEnsureHintPopoverEl();
    const inner = pop.querySelector('.prks-hint-popover__inner');
    if (inner) inner.innerHTML = html;
    __prksHintAnchor = anchor;
    anchor.setAttribute('aria-expanded', 'true');
    pop.classList.remove('hidden');
    pop.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => {
        prksPositionHintPopover(anchor);
    });
}

function initPrksHintUi() {
    prksApplyHintsPreferenceToDocument();
    if (window.__prksHintUiBound) return;
    window.__prksHintUiBound = true;
    prksEnsureHintPopoverEl();

    document.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('.prks-hint-btn[data-prks-hint-type]') : null;
        if (btn) {
            if (!prksGetHintsEnabled()) return;
            e.preventDefault();
            e.stopPropagation();
            const t = btn.getAttribute('data-prks-hint-type');
            const pop = document.getElementById('prks-hint-popover');
            const open = pop && !pop.classList.contains('hidden') && __prksHintAnchor === btn;
            if (open) {
                prksCloseHintPopover();
            } else {
                prksOpenHintPopover(btn, t);
            }
            return;
        }
        const pop = document.getElementById('prks-hint-popover');
        if (pop && !pop.classList.contains('hidden')) {
            if (pop.contains(e.target)) return;
            prksCloseHintPopover();
        }
    });

    document.addEventListener(
        'keydown',
        (e) => {
            if (e.key !== 'Escape') return;
            const pop = document.getElementById('prks-hint-popover');
            if (!pop || pop.classList.contains('hidden')) return;
            if (typeof prksAnyModalOpen === 'function' && prksAnyModalOpen()) return;
            e.preventDefault();
            prksCloseHintPopover();
        },
        true
    );

    window.addEventListener('resize', () => {
        if (__prksHintAnchor && document.getElementById('prks-hint-popover')?.classList.contains('hidden') === false) {
            prksPositionHintPopover(__prksHintAnchor);
        }
    });
}

window.prksApplyHintsPreferenceToDocument = prksApplyHintsPreferenceToDocument;
window.prksGetHintsEnabled = prksGetHintsEnabled;
window.prksSetHintsEnabled = prksSetHintsEnabled;
window.prksCloseHintPopover = prksCloseHintPopover;
window.initPrksHintUi = initPrksHintUi;

const PRKS_SMALL_SCREEN_MQ = '(max-width: 900px)';

function prksIsSmallScreen() {
    try {
        if (document.documentElement.classList.contains('prks-force-mobile')) return true;
        return !!(window.matchMedia && window.matchMedia(PRKS_SMALL_SCREEN_MQ).matches);
    } catch (_e) {
        return false;
    }
}

function prksMatchesSmallScreenViewport() {
    try {
        return !!(window.matchMedia && window.matchMedia(PRKS_SMALL_SCREEN_MQ).matches);
    } catch (_e) {
        return false;
    }
}

window.PRKS_SMALL_SCREEN_MQ = PRKS_SMALL_SCREEN_MQ;
window.prksMatchesSmallScreenViewport = prksMatchesSmallScreenViewport;

function prksAnyModalOpen() {
    const any = document.querySelector('.modal:not(.hidden)');
    return !!any;
}

function initModalCloseUi() {
    // Escape, confirm, and unsaved presentation belong to the Vue modal host.
    // This listener is only the feature-modal backdrop, which still lives in the shell.
    const backdrop = document.getElementById('modal-backdrop');
    if (!backdrop || backdrop.dataset.boundClose !== '1') {
        if (!backdrop) return;
        backdrop.dataset.boundClose = '1';
        backdrop.addEventListener('click', (e) => {
            if (e.target !== backdrop) return;
            requestModalClose('backdrop');
        });
    }
}

/*
 * The Content-Security-Policy refuses inline event handlers (#1305), so markup
 * names an action instead: `data-prks-action="<name>"`, with an optional
 * `data-prks-action-arg`. Only the actions listed here can run. The listener
 * runs in the capture phase, as the handler on the element ran before any
 * ancestor's listener; `stop` actions keep the click from reaching ancestors.
 */
const PRKS_CLICK_ACTIONS = Object.freeze({
    'modal-close': { run: () => requestModalClose('button') },
    'open-modal': { run: (el) => openModal(el.dataset.prksActionArg) },
    'work-details-mode': { run: (el) => window.prksSetWorkDetailsMode(el.dataset.prksActionArg, el.dataset.workFocus) },
    'person-group-edit': { run: () => window.openPersonGroupEdit() },
    'person-edit-open': { run: () => window.openPersonProfileEdit() },
    'person-delete': { run: () => window.deletePerson() },
    'person-merge': { run: (el) => window.prksOpenPersonMergeFromProfile(el) },
    'person-view-graph': { run: () => window.prksPersonViewInGraph() },
    'person-template': { run: () => window.openPersonProfileTemplateModal() },
    'work-role-credit-edit': { stop: true, run: (el) => void prksEditRoleCreditOnWork(el) },
    'work-role-unlink': { stop: true, run: (el) => void prksRemoveWorkRoleLink(el) },
});

function prksActionTarget(event, selector) {
    const target = event.target;
    return target instanceof Element ? target.closest(selector) : null;
}

function prksRunClickAction(event) {
    const el = prksActionTarget(event, '[data-prks-action]');
    if (!el) return;
    const action = PRKS_CLICK_ACTIONS[el.dataset.prksAction];
    if (!action) return;
    if (action.stop) event.stopPropagation();
    action.run(el, event);
}

function prksRunKeyAction(event) {
    // Enter or Space activates a `role="button"` element that is not a button.
    // A real control inside it (a chip's Remove button) keeps its own keys.
    const activator = prksActionTarget(event, '[data-prks-key-activate]');
    const control = prksActionTarget(event, 'button, a[href], input, select, textarea');
    const nested = !!(activator && control && control !== activator && activator.contains(control));
    if (activator && !nested && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        activator.click();
        return;
    }
    // Escape closes an open `<details>` menu and returns focus to its summary.
    const details = prksActionTarget(event, 'details[data-prks-escape-closes]');
    if (!details || event.key !== 'Escape' || !details.open) return;
    event.preventDefault();
    details.open = false;
    const summary = details.querySelector('summary');
    if (summary) summary.focus();
}

document.addEventListener('click', prksRunClickAction, true);
document.addEventListener('keydown', prksRunKeyAction, true);

function prksSetOverlayBackdropVisible(visible) {
    const el = document.getElementById('prks-overlay-backdrop');
    if (!el) return;
    el.classList.toggle('hidden', !visible);
    el.setAttribute('aria-hidden', visible ? 'false' : 'true');
}

function prksSyncMobileToggleButtons() {
    const sbOpen = document.body.classList.contains('prks-sidebar-open');
    const rpOpen = document.body.classList.contains('prks-right-panel-open');
    if (typeof window.prksNoteShellChrome === 'function') {
        window.prksNoteShellChrome({ sidebarOpen: sbOpen, detailsOpen: rpOpen });
    }
}

function prksIsTiledWorkspace() {
    const app = document.getElementById('app-container');
    return !!(app && app.classList.contains('app-container--tiled'));
}

function prksSyncDenseWorkspaceShell(tiled) {
    const app = document.getElementById('app-container');
    if (!app) return;
    const wasTiled = app.classList.contains('app-container--tiled');
    const dense = !!tiled && !prksIsSmallScreen();
    app.classList.toggle('app-container--tiled', dense);
    if (wasTiled && !dense) prksCloseOverlays();
    prksSyncMobileToggleButtons();
}

function prksCloseOverlays() {
    const drawer = document.body.classList.contains('prks-right-panel-open');
    if (typeof window.prksCloseTagsAliasModal === 'function') {
        window.prksCloseTagsAliasModal();
    }
    document.body.classList.remove('prks-sidebar-open', 'prks-right-panel-open', 'prks-overlay-open');
    if (drawer && prksHighlightsFieldTab !== null) window.prksVueEndHighlightsField?.();
    prksSetOverlayBackdropVisible(false);
    prksSyncMobileToggleButtons();
    if (typeof window.prksInsetOpenPersonEditorsForDetailsOverlay === 'function') {
        window.prksInsetOpenPersonEditorsForDetailsOverlay();
    }
}

function prksOpenSidebarDrawer() {
    if (document.body.classList.contains('prks-right-panel-open') && prksHighlightsFieldTab !== null) {
        window.prksVueEndHighlightsField?.();
    }
    document.body.classList.add('prks-sidebar-open', 'prks-overlay-open');
    document.body.classList.remove('prks-right-panel-open');
    prksSetOverlayBackdropVisible(true);
    prksSyncMobileToggleButtons();
}

function prksOpenRightPanelOverlay() {
    const app = document.getElementById('app-container');
    if (app && app.classList.contains('app-container--hide-right-panel')) return;
    document.body.classList.add('prks-right-panel-open');
    document.body.classList.remove('prks-sidebar-open');
    if (prksIsSmallScreen()) {
        document.body.classList.add('prks-overlay-open');
        prksSetOverlayBackdropVisible(true);
    } else {
        document.body.classList.remove('prks-overlay-open');
        prksSetOverlayBackdropVisible(false);
    }
    prksSyncMobileToggleButtons();
    if (typeof window.prksInsetOpenPersonEditorsForDetailsOverlay === 'function') {
        window.setTimeout(window.prksInsetOpenPersonEditorsForDetailsOverlay, 240);
    }
}

function prksToggleSidebarDrawer(forceOpen) {
    if (!prksIsSmallScreen() && !prksIsTiledWorkspace()) return;
    const open = document.body.classList.contains('prks-sidebar-open');
    const want = forceOpen === undefined ? !open : !!forceOpen;
    if (want) prksOpenSidebarDrawer();
    else prksCloseOverlays();
}

function prksToggleRightPanelOverlay(forceOpen) {
    if (!prksIsSmallScreen() && !prksIsTiledWorkspace()) return;
    const open = document.body.classList.contains('prks-right-panel-open');
    const want = forceOpen === undefined ? !open : !!forceOpen;
    if (want) prksOpenRightPanelOverlay();
    else prksCloseOverlays();
}

function initMobileShell() {
    // Nav, details, expand, and collapse controls are Vue app-shell buttons.
    // This runs after the module mounts, so binding them here would add a
    // second click listener. The right-panel close control stays classic.
    const closeBtn = document.getElementById('prks-right-panel-close');
    const overlayBackdrop = document.getElementById('prks-overlay-backdrop');

    if (closeBtn && closeBtn.dataset.bound !== '1') {
        closeBtn.dataset.bound = '1';
        closeBtn.addEventListener('click', () => {
            prksToggleRightPanelOverlay(false);
            const detailsBtn = document.getElementById('prks-mobile-details-btn');
            if (detailsBtn && typeof detailsBtn.focus === 'function') detailsBtn.focus();
        });
    }
    if (overlayBackdrop && overlayBackdrop.dataset.bound !== '1') {
        overlayBackdrop.dataset.bound = '1';
        overlayBackdrop.addEventListener('click', () => {
            if (prksAnyModalOpen()) return;
            prksCloseOverlays();
        });
    }

    if (!window.__prksMobileShellKeyBound) {
        window.__prksMobileShellKeyBound = true;
        document.addEventListener('keydown', (e) => {
            // Let a disclosure inside the drawer consume the first Escape.
            if (e.key !== 'Escape' || e.defaultPrevented) return;
            if (prksAnyModalOpen()) return;
            const anyOverlay =
                document.body.classList.contains('prks-sidebar-open') ||
                document.body.classList.contains('prks-right-panel-open');
            if (anyOverlay) {
                e.preventDefault();
                prksCloseOverlays();
            }
        });
    }

    // If a user rotates or resizes to desktop, ensure drawers are not stuck open.
    if (!window.__prksMobileShellResizeBound) {
        window.__prksMobileShellResizeBound = true;
        window.addEventListener('resize', () => {
            if (!prksIsSmallScreen()) {
                prksCloseOverlays();
            }
            if (typeof window.prksWorkspaceVisualTiled === 'function') {
                prksSyncDenseWorkspaceShell(window.prksWorkspaceVisualTiled());
            }
        });
    }

    prksSyncMobileToggleButtons();
}

function isNameInitialToken(token) {
    const t = token.trim();
    if (!t) return false;
    if (t.length === 1) return /^[A-Za-z]$/.test(t);
    if (t.length === 2 && t.endsWith('.')) return /^[A-Za-z]\.$/.test(t);
    return false;
}

function stripInitialsFromFirstName(firstName) {
    const parts = firstName.trim().split(/\s+/).filter(Boolean);
    return parts.filter(p => !isNameInitialToken(p)).join(' ');
}

function normalizePersonNameKey(s) {
    return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Comma-separated alias suggestions from first + last name (e.g. Theodor W. + Adorno → Theodor Adorno, Adorno). Omits a “full name” alias when it matches first+last as entered (John + Smith → Smith only). */
function buildPersonAliasSuggestions(firstName, lastName) {
    const fn = firstName.trim();
    const ln = lastName.trim();
    if (!ln && !fn) return '';

    const suggestions = [];
    const stripped = stripInitialsFromFirstName(fn);
    const coreFirst = stripped || fn;
    const literalFullKey =
        fn && ln ? normalizePersonNameKey(`${fn} ${ln}`) : '';

    if (ln) {
        if (coreFirst) {
            const full = `${coreFirst} ${ln}`.trim().replace(/\s+/g, ' ');
            if (!literalFullKey || normalizePersonNameKey(full) !== literalFullKey) {
                suggestions.push(full);
            }
        }
        suggestions.push(ln);
    } else if (fn) {
        suggestions.push(fn);
    }

    return [...new Set(suggestions)].join(', ');
}

function syncPersonAliasesFromNames() {
    if (window._personAliasesManual) return;
    const fname = document.getElementById('person-fname');
    const lname = document.getElementById('person-lname');
    const aliases = document.getElementById('person-aliases');
    if (!fname || !lname || !aliases) return;
    aliases.value = buildPersonAliasSuggestions(fname.value, lname.value);
}

function closeModals() {
    // A Work's "New folder" attach ends with its dialog. Kept after a cancel,
    // the next unrelated New Folder would be filed into that Work. A Save in
    // flight captured its own copy when it was pressed.
    window.__prksPendingWorkFolderAttach = null;
    prksHideModalUnsavedConfirm({ restoreFocus: false });
    const playlistModal = document.getElementById('playlist-modal');
    const playlistWasOpen = playlistModal && !playlistModal.classList.contains('hidden');
    document.getElementById('modal-backdrop').classList.add('hidden');
    prksHideAllModalShells();
    // A closed Folder or Group dialog drops its draft (#373). An opener that
    // prefills the form writes it after this, right before openModal.
    const dialogHost = prksReadModalHost();
    if (dialogHost && typeof dialogHost.dialogsClosed === 'function') dialogHost.dialogsClosed();

    // If playlist modal was opened from "New File" flow, return to it.
    if (playlistWasOpen && window.__prksReturnToWorkModalAfterPlaylist === true) {
        window.__prksReturnToWorkModalAfterPlaylist = false;
        document.getElementById('modal-backdrop').classList.remove('hidden');
        // The same opening of New File, so its in-flight work stays current.
        const workHost = prksDialogHostFor('work-modal');
        const workModal = document.getElementById('work-modal');
        if (workHost) workHost.restoreDialog('work-modal');
        else if (workModal) workModal.classList.remove('hidden');
        return;
    }
    const restore = window.__prksModalFocusRestore;
    window.__prksModalFocusRestore = null;
    if (restore && typeof restore.focus === 'function') {
        try {
            if (!document.contains(restore) && restore !== document.body) {
                /* skip */
            } else {
                restore.focus({ preventScroll: true });
            }
        } catch (_e) {}
    }
    prksResetModalBaselines();
}

window.prksDismissModalInnerEscapeLayer = prksDismissModalInnerEscapeLayer;
window.prksCloseStandalonePageModal = prksCloseStandalonePageModal;
window.requestModalClose = requestModalClose;
window.prksModalHasUnsavedChanges = prksModalHasUnsavedChanges;
window.initModalCloseUi = initModalCloseUi;
window.prksConfirmDialog = prksConfirmDialog;
window.prksAlertDialog = prksAlertDialog;
window.prksShowDuplicateRoleLinkAlert = prksShowDuplicateRoleLinkAlert;
window.prksAlertMessage = prksAlertMessage;
window.prksConfirmDestructive = prksConfirmDestructive;
window.prksConfirmUnsavedRouteLeave = prksConfirmUnsavedRouteLeave;
window.prksPromptTextDialog = prksPromptTextDialog;
window.prksSetButtonBusy = prksSetButtonBusy;
window.prksCopyTextToClipboard = prksCopyTextToClipboard;
window.prksConfirmDeletePdfAnnotation = prksConfirmDeletePdfAnnotation;

function personDisplayName(p) {
    return `${(p.first_name || '').trim()} ${p.last_name || ''}`.trim();
}

function prksPersonCanonicalName(p) {
    return personDisplayName(p);
}

function prksParsePersonAliases(p) {
    const raw = p && p.aliases != null ? String(p.aliases) : '';
    return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

/** Display name for a role row: per-file credit_name override or profile name. */
function prksRoleDisplayName(role) {
    const credit = role && role.credit_name != null ? String(role.credit_name).trim() : '';
    if (credit) return credit;
    return personDisplayName(role);
}

function prksSyncRoleCreditPickerEnabled(prefix) {
    const enable = document.getElementById(`${prefix}-credit-enable`);
    const input = document.getElementById(`${prefix}-credit-input`);
    const shell = document.getElementById(`${prefix}-credit-shell`);
    const on = !!(enable && enable.checked);
    if (shell) {
        shell.classList.toggle('prks-role-credit-picker__shell--off', !on);
    }
    if (input) {
        input.disabled = !on;
        input.placeholder = on ? prksI18n.t('createForms.roleLink.credit') : prksI18n.t('createForms.roleLink.creditPlaceholder');
        if (!on) input.value = '';
    }
}

function prksResetRoleCreditPicker(prefix) {
    const enable = document.getElementById(`${prefix}-credit-enable`);
    const aliasesWrap = document.getElementById(`${prefix}-credit-aliases`);
    const profileEl = document.getElementById(`${prefix}-credit-profile`);
    if (enable) enable.checked = false;
    prksSyncRoleCreditPickerEnabled(prefix);
    if (profileEl) profileEl.textContent = '';
    if (aliasesWrap) {
        aliasesWrap.hidden = true;
        aliasesWrap.innerHTML = '';
    }
}

function prksSyncRoleCreditAliasChips(prefix, value) {
    const aliasesWrap = document.getElementById(`${prefix}-credit-aliases`);
    if (!aliasesWrap) return;
    const v = String(value || '').trim().toLowerCase();
    aliasesWrap.querySelectorAll('.prks-role-credit-picker__alias-chip').forEach((btn) => {
        const alias = String(btn.getAttribute('data-alias') || '').trim().toLowerCase();
        btn.classList.toggle('prks-role-credit-picker__alias-chip--active', !!v && alias === v);
    });
}

function prksClearRoleCreditAliasChips(prefix) {
    prksSyncRoleCreditAliasChips(prefix, '');
}

function prksSetRoleCreditPickerValue(prefix, creditName) {
    const enable = document.getElementById(`${prefix}-credit-enable`);
    const input = document.getElementById(`${prefix}-credit-input`);
    const credit = String(creditName || '').trim();
    if (!enable || !input) return;
    if (!credit) {
        enable.checked = false;
        input.value = '';
        input.disabled = true;
        prksClearRoleCreditAliasChips(prefix);
        prksSyncRoleCreditPickerEnabled(prefix);
        return;
    }
    enable.checked = true;
    input.value = credit;
    prksSyncRoleCreditPickerEnabled(prefix);
    prksSyncRoleCreditAliasChips(prefix, credit);
}

function prksRefreshRoleCreditPicker(prefix, person) {
    const wrap = document.getElementById(`${prefix}-credit-wrap`);
    if (!wrap) return;
    if (!person || !person.id) {
        wrap.hidden = true;
        prksResetRoleCreditPicker(prefix);
        return;
    }
    wrap.hidden = false;
    const profileEl = document.getElementById(`${prefix}-credit-profile`);
    const aliasesWrap = document.getElementById(`${prefix}-credit-aliases`);
    const canonical = prksPersonCanonicalName(person);
    if (profileEl) {
        profileEl.textContent = canonical ? prksI18n.t('createForms.roleLink.profileName', { name: canonical }) : '';
    }
    prksResetRoleCreditPicker(prefix);

    const aliases = prksParsePersonAliases(person);
    if (aliasesWrap) {
        if (aliases.length) {
            aliasesWrap.hidden = false;
            aliasesWrap.innerHTML = `<span class="prks-role-credit-picker__aliases-label">${escapeHtml(prksI18n.t('createForms.roleLink.aliasesLabel'))}</span><div class="prks-role-credit-picker__alias-chips">${aliases
                .map(
                    (alias) =>
                        `<button type="button" class="prks-role-credit-picker__alias-chip" data-alias="${prksEscapeAttr(alias)}">${escapeHtml(alias)}</button>`
                )
                .join('')}</div>`;
        } else {
            aliasesWrap.hidden = true;
            aliasesWrap.innerHTML = '';
        }
    }
    prksBindRoleCreditPicker(prefix);
}

function prksBindRoleCreditPicker(prefix) {
    const wrap = document.getElementById(`${prefix}-credit-wrap`);
    if (!wrap || wrap.dataset.bound === '1') return;
    wrap.dataset.bound = '1';
    wrap.addEventListener('change', (e) => {
        const enable = document.getElementById(`${prefix}-credit-enable`);
        const input = document.getElementById(`${prefix}-credit-input`);
        const t = e.target;
        if (!enable || !input) return;

        if (t.id === `${prefix}-credit-enable`) {
            prksSyncRoleCreditPickerEnabled(prefix);
            if (enable.checked) {
                input.focus();
            } else {
                prksClearRoleCreditAliasChips(prefix);
            }
            return;
        }
    });
    wrap.addEventListener('click', (e) => {
        const chip = e.target.closest('.prks-role-credit-picker__alias-chip');
        if (!chip || !wrap.contains(chip)) return;
        const enable = document.getElementById(`${prefix}-credit-enable`);
        const input = document.getElementById(`${prefix}-credit-input`);
        const alias = String(chip.getAttribute('data-alias') || '').trim();
        if (!alias || !enable || !input) return;
        enable.checked = true;
        input.value = alias;
        prksSyncRoleCreditPickerEnabled(prefix);
        prksSyncRoleCreditAliasChips(prefix, alias);
        input.focus();
    });
    wrap.addEventListener('input', (e) => {
        if (e.target.id !== `${prefix}-credit-input`) return;
        const enable = document.getElementById(`${prefix}-credit-enable`);
        const input = e.target;
        const val = String(input.value || '').trim();
        if (val) {
            if (enable) enable.checked = true;
            prksSyncRoleCreditPickerEnabled(prefix);
            prksSyncRoleCreditAliasChips(prefix, val);
        } else {
            prksClearRoleCreditAliasChips(prefix);
        }
    });
}

/** Credit from picker; optional fallback when search label differs from profile name. */
function prksResolveRoleCreditNameForLink(prefix, personId, searchInputId) {
    const credit = prksReadRoleCreditName(prefix);
    if (credit) return credit;
    const person = prksFindPersonInCache(personId);
    const canonical = person ? prksPersonCanonicalName(person) : '';
    const searchEl =
        typeof searchInputId === 'string' ? document.getElementById(searchInputId) : searchInputId;
    const searchLabel = searchEl ? String(searchEl.value || '').trim() : '';
    if (searchLabel && canonical && searchLabel.toLowerCase() !== canonical.toLowerCase()) {
        return searchLabel;
    }
    return '';
}

function prksReadRoleCreditName(prefix) {
    const enable = document.getElementById(`${prefix}-credit-enable`);
    const input = document.getElementById(`${prefix}-credit-input`);
    if (!enable || !enable.checked || !input) return '';
    return String(input.value || '').trim();
}

function prksFindPersonInCache(personId) {
    const id = String(personId || '').trim();
    if (!id) return null;
    const lists = [
        window.allPersons,
        typeof allPersons !== 'undefined' ? allPersons : null,
    ];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        const hit = list.find((p) => String(p.id) === id);
        if (hit) return hit;
    }
    return null;
}

/** Text prompt on the Vue confirm shell. Resolves trimmed string on OK, null on cancel. */
function prksPromptTextDialog(options = {}) {
    const host = prksReadModalHost();
    if (!host || typeof host.prompt !== 'function') return Promise.resolve(null);
    return host.prompt(options || {});
}

async function prksEditRoleCreditOnWork(btn) {
    if (!btn) return;
    const workId = (btn.getAttribute('data-work-id') || '').trim();
    const personId = (btn.getAttribute('data-person-id') || '').trim();
    const roleType = (btn.getAttribute('data-role-type') || '').trim();
    const canonical = (btn.getAttribute('data-canonical-name') || '').trim();
    const currentDisplay = (btn.getAttribute('data-display-name') || '').trim();
    if (!workId || !personId || !roleType) return;

    let hint = canonical ? `Profile name: ${canonical}. Leave empty to use profile name.` : 'Leave empty to use profile name.';
    const person = prksFindPersonInCache(personId);
    const aliases = person ? prksParsePersonAliases(person) : [];
    if (aliases.length) {
        hint += ` Aliases: ${aliases.join(', ')}.`;
    }
    const initial =
        currentDisplay && canonical && currentDisplay === canonical ? '' : currentDisplay;

    const ownerCtx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const generation = ownerCtx && ownerCtx.generation;
    const openedWork = ownerCtx && ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
    const openedOnWorkId = openedWork && openedWork.id ? String(openedWork.id) : '';
    const next = await prksPromptTextDialog({
        title: prksI18n.t('createForms.roleLink.credit'),
        message: hint,
        defaultValue: initial,
        okLabel: prksI18n.t('common.action.save'),
    });
    if (next === null) return;
    if (!prksWorkRoleIntentStill(ownerCtx, generation, workId, openedOnWorkId)) return;

    /* The credit override is part of the LINK's state, not a separate record,
     * so it travels under the same revision scope as the link itself. */
    const result = await prksSaveWorkPersonRoleDurably(
        workId, personId, roleType, String(next).trim(), null);
    if (result.code === 'unavailable') {
        await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.unavailable'),
            prksI18n.t('createForms.roleLink.unavailableTitle'));
    } else if (result.code === 'too-long') {
        await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.tooLong'), prksI18n.t('common.dialogTitle.couldNotSave'));
    } else if (result.code === 'busy') {
        await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.busy'), prksI18n.t('createForms.roleLink.busyTitle'));
    } else if (result.code === 'dependency-failed') {
        await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.dependencyFailed'), prksI18n.t('common.dialogTitle.couldNotSave'));
    } else if (result.code !== 'saved') {
        await prksAlertMessage(prksI18n.t('createForms.roleLink.updateFailed'), prksI18n.t('common.dialogTitle.couldNotSave'));
    }
}

/* The create is local: a slow server must not hold it for the read timeout. */
const PRKS_SAME_NAME_LOOKUP_MS = 3000;

/** The People list for the same-name check: the server's, else the pickers' catalogue. */
async function prksPeopleForSameNameCheck() {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    let rows = null;
    try {
        const read = prksOfflinePeopleFetch(controller ? controller.signal : undefined,
            { preferCacheWhenOffline: true });
        read.catch(() => {});
        const late = new Promise((resolve) => { timer = setTimeout(resolve, PRKS_SAME_NAME_LOOKUP_MS, null); });
        const result = await Promise.race([read, late]);
        if (result && Array.isArray(result.value)) rows = result.value;
    } catch (_e) {
        rows = null;
    } finally {
        clearTimeout(timer);
        if (rows === null && controller) controller.abort();
    }
    return rows || (Array.isArray(window.allPersons) ? window.allPersons : []);
}

/** Persons with `name`; with `similar`, those with a name close to it too, nearest first, as the pickers have it. */
async function prksPersonsSharingName(name, similar) {
    if (typeof prksOfflinePeopleFetch !== 'function') return [];
    const namesOf = (p) => [personDisplayName(p)].concat(prksParsePersonAliases(p));
    const rows = (await prksPeopleForSameNameCheck()).filter(Boolean);
    if (similar) return window.prksSimilarNames(rows, name, namesOf);
    const matches = rows.filter((p) => namesOf(p).some((one) => window.prksSameSpelling(one, name)));
    return window.prksSpelledFirst(matches, name, personDisplayName);
}

/**
 * True when no Person shares `name`, or the user chose to create another one anyway.
 * False once `stillApplies` says the asking form moved on, or while another
 * prompt is open: the read can settle late, and the shared confirm would
 * cancel that prompt. With `openExisting(personId)` it also asks about a
 * similar name and offers to open the Person that has it.
 */
async function prksConfirmCreateAnotherPerson(name, stillApplies, openExisting) {
    const applies = () => typeof stillApplies !== 'function' || !!stillApplies();
    const matches = await prksPersonsSharingName(name, !!openExisting);
    if (!applies()) return false;
    if (!matches.length) return true;
    if (prksIsModalConfirmOpen() || prksIsModalUnsavedConfirmOpen()) return false;
    const shown = matches.slice(0, 3).map((p) => {
        const detail = formatPersonComboboxSubtitle(p);
        return detail ? `${personDisplayName(p)} (${detail})` : personDisplayName(p);
    });
    if (matches.length > shown.length) {
        shown.push(prksI18n.t('createForms.person.anotherMore', { count: matches.length - shown.length }));
    }
    const values = { count: matches.length, name: String(name).trim(), matches: shown.join('; ') };
    if (!openExisting) {
        return prksConfirmDialog({
            title: prksI18n.t('createForms.person.anotherTitle'),
            message: prksI18n.t('createForms.person.anotherMessage', values),
            confirmLabel: prksI18n.t('createForms.person.anotherConfirm'),
            cancelLabel: prksI18n.t('common.action.cancel'),
            danger: false,
        });
    }
    let another = false;
    const open = await prksConfirmDialog({
        title: prksI18n.t('createForms.person.anotherTitle'),
        message: prksI18n.t('createForms.person.similarMessage', values),
        confirmLabel: prksI18n.t('createForms.person.openExisting', { name: personDisplayName(matches[0]) }),
        alternativeLabel: prksI18n.t('createForms.person.anotherConfirm'),
        onAlternative: () => { another = true; },
        cancelLabel: prksI18n.t('common.action.cancel'),
        danger: false,
    });
    if (open) openExisting(String(matches[0].id));
    return another;
}
window.prksConfirmCreateAnotherPerson = prksConfirmCreateAnotherPerson;

async function addRoleToWorkFromMetaEditor(workId) {
    const ownerCtx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const generation = ownerCtx && ownerCtx.generation;
    const openedWork = ownerCtx && ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
    const openedOnWorkId = openedWork && openedWork.id ? String(openedWork.id) : '';
    const personHidden = document.getElementById('meta-role-person-id');
    const personSearch = document.getElementById('meta-role-person-search');
    const roleHidden = document.getElementById('meta-role-type');
    const list = document.getElementById('meta-linked-persons-list');
    const addBtn = document.getElementById('meta-role-add-btn');

    const resolvedWorkId = String(workId || '').trim();
    const personId = personHidden ? String(personHidden.value || '').trim() : '';
    const roleType = roleHidden ? String(roleHidden.value || '').trim() : '';
    if (!resolvedWorkId || !personId || !roleType) {
        await prksAlertMessage(prksI18n.t('createForms.roleLink.selectFirst'), prksI18n.t('common.dialogTitle.validation'));
        return;
    }
    const _cw = typeof prksFocusedEntity === 'function' ? prksFocusedEntity('work') : null;
    const existingRoles =
        _cw && String(_cw.id) === resolvedWorkId
            ? _cw.roles
            : [];
    if (prksWorkHasRoleLink(existingRoles, personId, roleType)) {
        await prksShowDuplicateRoleLinkAlert(roleType);
        return;
    }

    if (addBtn) {
        addBtn.disabled = true;
        addBtn.textContent = prksI18n.t('createForms.roleLink.linking');
    }
    try {
        const creditName = prksResolveRoleCreditNameForLink(
            'meta-role',
            personId,
            'meta-role-person-search'
        );
        /* The Person row this link will be rendered from, captured WITH the
         * intent. A pending link has to draw a name before any acknowledgement
         * carries one, and the Person cache may simply not be present. */
        const cached = typeof prksFindPersonInCache === 'function'
            ? prksFindPersonInCache(personId) : null;
        const context = cached ? {
            id: personId,
            first_name: cached.first_name || '',
            last_name: cached.last_name || '',
            aliases: cached.aliases || '',
            canonical_name: prksPersonCanonicalName(cached) || '',
        } : null;
        /* A BOUNDED card-shaped summary of this Work, so the Person's own page
         * can gain it before acknowledgement. Deliberately a subset: the whole
         * Work record would carry an abstract that can reach a megabyte into
         * durable storage for a value no card renders. */
        const workSummary = prksWorkCardSummaryForRoleIntent(_cw, resolvedWorkId);
        if (!prksWorkRoleIntentStill(ownerCtx, generation, resolvedWorkId, openedOnWorkId)) return;
        const result = await prksSaveWorkPersonRoleDurably(
            resolvedWorkId, personId, roleType, String(creditName || '').trim(),
            context, workSummary);
        if (result.code === 'unavailable') {
            await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.unavailable'),
                prksI18n.t('createForms.roleLink.unavailableTitle'));
            return;
        }
        if (result.code === 'too-long') {
            await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.tooLong'), prksI18n.t('common.dialogTitle.couldNotSave'));
            return;
        }
        if (result.code === 'busy') {
            await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.busy'), prksI18n.t('createForms.roleLink.busyTitle'));
            return;
        }
        if (result.code === 'dependency-failed') {
            await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.dependencyFailed'), prksI18n.t('createForms.roleLink.failedTitle'));
            return;
        }
        if (result.code !== 'saved') {
            await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.other'), prksI18n.t('createForms.roleLink.failedTitle'));
            return;
        }
        if (prksOwnerTabIsFocused(ownerCtx)) {
            if (personHidden) personHidden.value = '';
            if (personSearch) personSearch.value = '';
            prksRefreshRoleCreditPicker('meta-role', null);
        }
    } catch (e) {
        console.error(e);
        await prksAlertDialog({
            title: prksI18n.t('createForms.roleLink.failedTitle'),
            message: prksI18n.t('createForms.roleLink.failure.other'),
        });
    } finally {
        if (addBtn) {
            addBtn.disabled = false;
            addBtn.textContent = prksI18n.t('createForms.roleLink.add');
        }
    }
}

function prksSetTabActive(btn, on) {
    if (!btn || !btn.classList) return;
    btn.classList.toggle('active', !!on);
    btn.classList.toggle('is-active', !!on);
}

const PRKS_PANEL_TAB_KEY = 'prks.right-panel-tab.v1';

/* Details, or Highlights where the page has a note to put them in. This device keeps the last one. */
let prksPanelTab = 'details';
try {
    if (localStorage.getItem(PRKS_PANEL_TAB_KEY) === 'highlights') prksPanelTab = 'highlights';
} catch (_e) { /* storage unavailable */ }

/* The tab that has a text field open for highlights, on a page without a note. */
let prksHighlightsFieldTab = null;

function prksHighlightsFieldOwner() {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    return ctx && prksHighlightsFieldTab !== null && String(ctx.tabId) === prksHighlightsFieldTab ? ctx : null;
}

function prksHighlightsOwner() {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    return ctx && typeof ctx.getEntity === 'function' && ctx.getEntity('work') ? ctx : null;
}

/** The Details stay in place under the highlights, so an open form there keeps its text. */
function prksPaintRightPanelTab(focusSearch) {
    const rp = document.getElementById('right-panel');
    const list = document.getElementById('panel-highlights');
    if (!rp || !list) return;
    const forField = prksHighlightsFieldOwner();
    const owner = forField || prksHighlightsOwner();
    const shown = forField || (owner && prksPanelTab === 'highlights') ? 'highlights' : 'details';
    rp.querySelectorAll('.tabs .tab-btn').forEach((btn) => {
        const target = btn.getAttribute('data-target');
        const on = target === shown;
        prksSetTabActive(btn, on);
        btn.setAttribute('aria-selected', String(on));
        btn.tabIndex = on ? 0 : -1;
        if (target === 'highlights') btn.hidden = !owner;
    });
    const details = document.getElementById('panel-content');
    details.hidden = shown !== 'details';
    if (owner) {
        details.setAttribute('role', 'tabpanel');
        details.setAttribute('aria-labelledby', 'panel-tab-details');
    } else {
        details.removeAttribute('role');
        details.removeAttribute('aria-labelledby');
    }
    list.hidden = shown !== 'highlights';
    if (typeof window.prksVueSyncHighlightsPanel === 'function') {
        window.prksVueSyncHighlightsPanel(owner, shown === 'highlights', focusSearch === true);
    }
}

function prksChooseRightPanelTab(tab, focusSearch) {
    prksPanelTab = tab === 'highlights' ? 'highlights' : 'details';
    try { localStorage.setItem(PRKS_PANEL_TAB_KEY, prksPanelTab); } catch (_e) { /* storage unavailable */ }
    prksPaintRightPanelTab(focusSearch);
}

/** The way from the note to its highlights: the tab, with the cursor in its search. */
window.prksShowHighlightsTab = function (ctx) {
    if (ctx && !prksOwnerTabIsFocused(ctx) && typeof prksWorkspaceFocusTab === 'function') prksWorkspaceFocusTab(ctx.tabId);
    prksToggleRightPanelOverlay(true);
    prksChooseRightPanelTab('highlights', true);
};

/** The highlights for a text field of a page whose tab is `tabId`; `null` ends them. */
window.prksShowHighlightsForField = function (tabId) {
    const drawer = document.body.classList.contains('prks-right-panel-open');
    prksHighlightsFieldTab = tabId === null ? null : String(tabId);
    if (tabId !== null && typeof prksWorkspaceFocusTab === 'function') prksWorkspaceFocusTab(tabId);
    const ctx = prksGetFocusedTabContext();
    const route = ctx && (ctx.lastResolvedRoute || ctx.route);
    setRightPanelRouteContext((route && (route.hash || route.canonicalHash)) || window.location.hash || '');
    if (tabId === null) {
        if (drawer) prksToggleRightPanelOverlay(false);
        return;
    }
    prksToggleRightPanelOverlay(true);
    prksPaintRightPanelTab(true);
};

function initTabs() {
    const strip = document.querySelector('#right-panel .tabs');
    if (!strip) return;
    strip.addEventListener('click', (e) => {
        const btn = e.target.closest('.tab-btn');
        if (btn) prksChooseRightPanelTab(btn.getAttribute('data-target'));
    });
    strip.addEventListener('keydown', (e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) || e.altKey || e.ctrlKey || e.metaKey) return;
        const tabs = Array.from(strip.querySelectorAll('.tab-btn')).filter((btn) => !btn.hidden);
        const at = tabs.indexOf(e.target.closest('.tab-btn'));
        if (at < 0) return;
        e.preventDefault();
        const step = e.key === 'ArrowLeft' ? -1 : 1;
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (at + step + tabs.length) % tabs.length;
        prksChooseRightPanelTab(tabs[next].getAttribute('data-target'));
        tabs[next].focus();
    });
}

function prksSidebarEsc(s) {
    if (s == null || s === '') return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function prksRefreshFocusedRightPanel() {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    if (!ctx) return;
    updatePanelContent('details');
}

/**
 * Right column layout: the Details pane (work, folder, person, person group) or a single contextual pane (everything else).
 */
function setRightPanelRouteContext(hash) {
    prksPaintRightPanelTab();
    prksSetRightPanelMode(hash);
}

function prksSetRightPanelMode(hash) {
    const h = hash || '';
    const rp = document.getElementById('right-panel');
    const tabs = rp?.querySelector('.tabs');
    if (!rp || !tabs) {
        prksApplyRightPanelVisibility(h);
        return;
    }

    rp.classList.remove(
        'right-panel--single-pane',
        'right-panel--mode-work',
        'right-panel--mode-folder',
        'right-panel--mode-person',
        'right-panel--mode-person-group'
    );
    rp.removeAttribute('data-right-panel-mode');

    function hideTabStripIfAtMostOneVisible() {
        const visibleTabs = [...tabs.querySelectorAll('.tab-btn')].filter((b) => !b.hidden);
        if (visibleTabs.length <= 1) {
            tabs.hidden = true;
            tabs.setAttribute('aria-hidden', 'true');
        }
    }

    if (prksHighlightsFieldOwner()) {
        rp.classList.add('right-panel--single-pane');
        rp.setAttribute('data-right-panel-mode', 'highlights');
        tabs.hidden = true;
        tabs.setAttribute('aria-hidden', 'true');
        prksApplyRightPanelVisibility(h);
        return;
    }

    const _fe = typeof prksFocusedEntity === 'function' ? prksFocusedEntity : function () { return null; };
    if (_fe('work')) {
        rp.classList.add('right-panel--mode-work');
        rp.setAttribute('data-right-panel-mode', 'work');
        tabs.hidden = false;
        tabs.removeAttribute('aria-hidden');
        hideTabStripIfAtMostOneVisible();
        prksApplyRightPanelVisibility(h);
        return;
    }

    if (_fe('folder')) {
        rp.classList.add('right-panel--mode-folder');
        rp.setAttribute('data-right-panel-mode', 'folder');
        tabs.hidden = false;
        tabs.removeAttribute('aria-hidden');
        hideTabStripIfAtMostOneVisible();
        prksApplyRightPanelVisibility(h);
        return;
    }

    if (_fe('person') && isPersonDetailHash(h)) {
        rp.classList.add('right-panel--mode-person');
        rp.setAttribute('data-right-panel-mode', 'person');
        tabs.hidden = false;
        tabs.removeAttribute('aria-hidden');
        hideTabStripIfAtMostOneVisible();
        prksApplyRightPanelVisibility(h);
        return;
    }

    if (_fe('personGroup') && isPersonGroupDetailHash(h)) {
        rp.classList.add('right-panel--mode-person-group');
        rp.setAttribute('data-right-panel-mode', 'person-group');
        tabs.hidden = false;
        tabs.removeAttribute('aria-hidden');
        hideTabStripIfAtMostOneVisible();
        prksApplyRightPanelVisibility(h);
        return;
    }

    if (_fe('playlist') && (h.startsWith('#/playlists/') || h === '#/playlists')) {
        rp.classList.add('right-panel--single-pane');
        rp.setAttribute('data-right-panel-mode', h.startsWith('#/playlists/') ? 'playlist' : 'playlists');
        tabs.hidden = true;
        tabs.setAttribute('aria-hidden', 'true');
        prksApplyRightPanelVisibility(h);
        return;
    }

    const mode = inferRightPanelListMode(h);
    rp.classList.add('right-panel--single-pane');
    rp.setAttribute('data-right-panel-mode', mode);
    tabs.hidden = true;
    tabs.setAttribute('aria-hidden', 'true');
    prksApplyRightPanelVisibility(h);
}

function isPersonGroupDetailHash(h) {
    if (typeof prksParseRoute === 'function') return prksParseRoute(h).name === 'person-group-detail';
    if (!h || h === '#/people/groups') return false;
    return /^#\/people\/groups\/.+/.test(h);
}

function isPersonDetailHash(h) {
    if (typeof prksParseRoute === 'function') return prksParseRoute(h).name === 'person';
    if (!h || !h.startsWith('#/people/')) return false;
    if (h.startsWith('#/people/role/')) return false;
    if (h === '#/people/groups' || h.startsWith('#/people/groups/')) return false;
    const path = h.replace(/^#\/?/, '').split('/').filter(Boolean);
    if (path.length < 2 || path[0] !== 'people') return false;
    if (path[1] === 'groups' || path[1] === 'role') return false;
    return true;
}

function inferRightPanelListMode(h) {
    if (typeof prksParseRoute === 'function') {
        const route = prksParseRoute(h);
        switch (route.name) {
            case 'folders':
                return 'library';
            case 'playlists':
                return 'playlists';
            case 'playlist-detail':
                return 'playlist';
            case 'people':
                return 'people';
            case 'people-role':
                return 'people-role';
            case 'people-groups':
                return 'people-groups';
            case 'person-group-detail':
                return 'people-group';
            case 'person':
                return 'person';
            case 'research-graph':
                return 'graph';
            case 'recent':
                return 'recent';
            case 'progress':
                return 'progress';
            case 'processing-files':
                return 'processing-files';
            case 'search':
                return 'search';
            case 'tags':
                return 'tags';
            case 'publishers':
                return 'publishers';
            case 'types':
            case 'type-detail':
                return 'types';
            default:
                return 'default';
        }
    }
    if (h === '#/folders') return 'library';
    if (h === '#/playlists') return 'playlists';
    if (h.startsWith('#/playlists/')) return 'playlist';
    if (h === '#/people') return 'people';
    if (h.startsWith('#/people/role/')) return 'people-role';
    if (h === '#/people/groups') return 'people-groups';
    if (h.startsWith('#/people/groups/')) return 'people-group';
    if (h.startsWith('#/people/')) return 'person';
    if (h === '#/graph' || h.startsWith('#/graph?')) return 'graph';
    if (h === '#/recent') return 'recent';
    if (h.startsWith('#/progress')) return 'progress';
    if (h === '#/processing-files') return 'processing-files';
    if (h.startsWith('#/search')) return 'search';
    if (h === '#/tags') return 'tags';
    if (h === '#/publishers') return 'publishers';
    if (h === '#/types' || h.startsWith('#/types/')) return 'types';
    return 'default';
}

/** Routes whose loaded page fills the Details panel. */
const PRKS_DETAILS_ROUTES = new Set([
    'work',
    'folder-detail',
    'person',
    'person-group-detail',
    'playlist-detail',
    'playlists'
]);

/** Modes with static copy only when no record is loaded (hide right column). */
const PRKS_RIGHT_PANEL_HIDE_LIST_MODES = new Set([
    'library',
    'recent',
    'progress',
    'search',
    'tags',
    'publishers',
    'types',
    'people',
    'people-role',
    'people-groups',
    'person',
    'people-group',
    'playlist',
    'default'
]);

function isResearchGraphHash(h) {
    if (typeof prksParseRoute === 'function') return prksParseRoute(h).name === 'research-graph';
    return !!(h && (h === '#/graph' || h.startsWith('#/graph?')));
}

function prksRightPanelHasActionableContent(hash) {
    const h = hash || '';
    const _fe = typeof prksFocusedEntity === 'function' ? prksFocusedEntity : function () { return null; };
    if (_fe('work')) return true;
    if (_fe('folder')) return true;
    if (_fe('person') && isPersonDetailHash(h)) return true;
    if (_fe('personGroup') && isPersonGroupDetailHash(h)) return true;
    if (_fe('playlist') && (h.startsWith('#/playlists/') || h === '#/playlists')) return true;
    if (isResearchGraphHash(h)) {
        return !!(
            typeof window.prksResearchGraphHasInspectorSelection === 'function' &&
            window.prksResearchGraphHasInspectorSelection()
        );
    }
    return false;
}

function prksShouldHideRightPanel(hash) {
    if (prksHighlightsFieldOwner()) return false;
    const h = hash || '';
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    if (ctx && ctx.route && !ctx.lastResolvedRoute) return !PRKS_DETAILS_ROUTES.has(ctx.route.name);
    if (h === '#/processing-files') return true;
    if (isResearchGraphHash(h)) return !prksRightPanelHasActionableContent(h);
    if (prksRightPanelHasActionableContent(h)) return false;
    const mode = inferRightPanelListMode(h);
    return PRKS_RIGHT_PANEL_HIDE_LIST_MODES.has(mode);
}

function prksApplyRightPanelVisibility(hash) {
    const app = document.getElementById('app-container');
    if (!app) return;
    const hide = prksShouldHideRightPanel(hash);
    app.classList.toggle('app-container--hide-right-panel', hide);
    app.classList.remove('app-container--processing-inline-preview');
    if (hide && document.body.classList.contains('prks-right-panel-open')) {
        prksCloseOverlays();
    }
}

/** Leave nothing of the previous page in the Details panel while the next one loads. */
function prksEmptyRightPanelForLoad(ctx) {
    if (!prksOwnerTabIsFocused(ctx)) return;
    updatePanelContent('details');
    const panel = document.getElementById('panel-content');
    if (panel) panel.replaceChildren();
}

/** The loaded page or the Graph selection of the focused tab decides whether the panel stays open. */
function prksRefreshFocusedRightPanelVisibility() {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const route = ctx && (ctx.lastResolvedRoute || ctx.route);
    const hash = (route && (route.hash || route.canonicalHash)) || window.location.hash || '';
    prksApplyRightPanelVisibility(hash);
}

function renderRouteContextSidebar(mode) {
    const ctx = (typeof prksFocusedRouteSidebar === 'function' ? prksFocusedRouteSidebar() : null) || {};
    const t = window.prksI18n.t;
    const esc = (s) => prksSidebarEsc(s);
    const strong = (s) => `<strong>${prksSidebarEsc(s)}</strong>`;
    const link = (href, label) =>
        `<p class="route-sidebar__action"><a href="${href}" class="route-sidebar__link">${esc(label)}</a></p>`;
    const count = (value) => {
        const n = value != null ? Number(value) : null;
        return n != null && !Number.isNaN(n) ? n : null;
    };
    const meta = (html) => `<p class="route-sidebar__meta">${html}</p>`;
    const lede = (html) => `<p class="route-sidebar__lede">${html}</p>`;

    if (mode === 'graph') {
        return '<div id="prks-graph-inspector" class="right-panel-stack research-graph__inspector" aria-live="polite"></div>';
    }

    if (mode === 'library') {
        const n = count(ctx.folderCount);
        return `
            <div class="route-sidebar">
                ${prksRouteSidebarTitleRow(esc(t('sidebar.library.title')), 'route-new-folder', t('sidebar.library.hint'))}
                ${lede(esc(t('sidebar.library.lede')))}
                ${n != null ? meta(esc(t('sidebar.library.count', { count: n }))) : ''}
            </div>`;
    }
    if (mode === 'types') {
        const isDetail = !!(ctx.docTypeLabel || ctx.docType);
        if (!isDetail) {
            const typeCount = count(ctx.typeCount);
            const fileCount = count(ctx.totalFiles);
            return `
                <div class="route-sidebar">
                    <h2 class="route-sidebar__title">${esc(t('sidebar.types.title'))}</h2>
                    ${lede(esc(t('sidebar.types.lede')))}
                    ${typeCount != null ? meta(esc(t('sidebar.types.typeCount', { count: typeCount }))) : ''}
                    ${fileCount != null ? meta(esc(t('sidebar.types.fileCount', { count: fileCount }))) : ''}
                    ${link('#/folders', t('sidebar.link.library'))}
                    ${link('#/tags', t('sidebar.link.allTags'))}
                </div>`;
        }
        const n = count(ctx.workCount);
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(ctx.docTypeLabel || ctx.docType)}</h2>
                ${lede(esc(t('sidebar.types.detailLede')))}
                ${n != null ? meta(esc(t('sidebar.types.detailCount', { count: n }))) : ''}
                ${link('#/types', t('sidebar.link.allTypes'))}
                ${link('#/folders', t('sidebar.link.library'))}
            </div>`;
    }
    if (mode === 'playlists') {
        const plus = typeof prksIcon === 'function' ? prksIcon('plus', { size: 'sm' }) : '';
        return `
            <div class="route-sidebar">
                ${prksRouteSidebarTitleRow(esc(t('sidebar.playlists.title')), 'route-new-playlist', t('sidebar.playlists.hint'))}
                ${lede(esc(t('sidebar.playlists.lede')))}
                <p class="route-sidebar__action route-sidebar__action--block">
                    <button type="button" class="prks-btn prks-btn--primary route-sidebar__new-playlist-btn" id="prks-create-playlist-btn">${plus} ${esc(t('sidebar.playlists.new'))}</button>
                </p>
            </div>`;
    }
    if (mode === 'playlist') {
        const n = count(ctx.itemCount);
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(ctx.playlistTitle || t('sidebar.playlist.fallback'))}</h2>
                ${lede(esc(t('sidebar.playlist.lede')))}
                ${n != null ? meta(esc(t('sidebar.playlist.count', { count: n }))) : ''}
                ${link('#/playlists', t('sidebar.link.allPlaylists'))}
            </div>`;
    }
    if (mode === 'recent') {
        const n = count(ctx.workCount);
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(t('sidebar.recent.title'))}</h2>
                ${lede(esc(t('sidebar.recent.lede')))}
                ${n != null ? meta(esc(t('sidebar.recent.count', { count: n }))) : ''}
                ${link('#/folders', t('sidebar.link.browseFolders'))}
            </div>`;
    }
    if (mode === 'people') {
        return `
            <div class="route-sidebar">
                ${prksRouteSidebarTitleRow(esc(t('sidebar.people.title')), 'route-new-person', t('sidebar.people.hint'))}
                ${lede(esc(t('sidebar.people.lede')))}
                ${link('#/people/groups', t('sidebar.link.peopleGroups'))}
                ${link('#/people/role/Author', t('sidebar.people.filterAuthors'))}
                ${link('#/people/role/Editor', t('sidebar.people.filterEditors'))}
                ${link('#/people/role/Translator', t('sidebar.people.filterTranslators'))}
                ${link('#/people/role/Foreword', t('sidebar.people.filterForeword'))}
            </div>`;
    }
    if (mode === 'people-groups') {
        const n = count(ctx.groupCount);
        return `
            <div class="route-sidebar">
                ${prksRouteSidebarTitleRow(esc(t('sidebar.link.peopleGroups')), 'route-new-group', t('sidebar.groups.hint'))}
                ${lede(esc(t('sidebar.groups.lede')))}
                ${n != null ? meta(esc(t('sidebar.groups.count', { count: n }))) : ''}
                ${link('#/people', t('sidebar.link.allPeople'))}
            </div>`;
    }
    if (mode === 'people-group') {
        const mn = count(ctx.memberCount);
        const sn = count(ctx.subgroupCount);
        const bits = [];
        if (mn != null) bits.push(t('sidebar.group.members', { count: mn }));
        if (sn != null) bits.push(t('sidebar.group.subgroups', { count: sn }));
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(ctx.groupName || t('sidebar.group.fallback'))}</h2>
                ${lede(esc(t('sidebar.group.lede')))}
                ${bits.length ? meta(esc(t('sidebar.group.counts', { counts: bits.join(t('sidebar.separator')) }))) : ''}
                ${link('#/people/groups', t('sidebar.link.allGroups'))}
                ${link('#/people', t('sidebar.link.allPeople'))}
            </div>`;
    }
    if (mode === 'people-role') {
        const role = ctx.role
            ? (typeof prksRoleLabel === 'function' ? prksRoleLabel(ctx.role) : ctx.role)
            : t('sidebar.role.fallback');
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(role)}</h2>
                ${lede(prksTHtml('sidebar.role.lede', { role: strong(role) }))}
                ${link('#/people', t('sidebar.link.allPeople'))}
            </div>`;
    }
    if (mode === 'person') {
        const wn = count(ctx.linkedWorks);
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(ctx.personDisplayName || t('sidebar.person.fallback'))}</h2>
                ${lede(esc(t('sidebar.person.lede')))}
                ${wn != null ? meta(esc(t('sidebar.person.count', { count: wn }))) : ''}
                ${link('#/people', t('sidebar.link.backToPeople'))}
            </div>`;
    }
    if (mode === 'progress') {
        const st = ctx.status
            ? (typeof prksWorkStatusLabel === 'function' ? prksWorkStatusLabel(ctx.status) : ctx.status)
            : '—';
        return `
            <div class="route-sidebar">
                ${prksRouteSidebarTitleRow(esc(t('sidebar.progress.title', { status: st })), 'route-progress-filters', t('sidebar.progress.hint'))}
                ${lede(prksTHtml('sidebar.progress.lede', { status: strong(st) }))}
                ${link('#/folders', t('sidebar.link.library'))}
            </div>`;
    }
    if (mode === 'processing-files') {
        const n = count(ctx.pendingCount);
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(t('sidebar.processing.title'))}</h2>
                ${lede(prksTHtml('sidebar.processing.lede', { path: '<code>/data/for_processing</code>' }))}
                ${n != null ? meta(esc(t('sidebar.processing.count', { count: n }))) : ''}
                ${link('#/folders', t('sidebar.link.library'))}
            </div>`;
    }
    if (mode === 'search') {
        const q = (ctx.query || '').trim();
        const tag = (ctx.tag || '').trim();
        const author = (ctx.author || '').trim();
        const publisher = (ctx.publisher || '').trim();
        const s = { q: strong(q), tag: strong(tag), author: strong(author), publisher: strong(publisher) };
        let line = '';
        if (tag) {
            line = lede(prksTHtml('sidebar.search.tag', { tag: s.tag }));
            if (author) line += meta(prksTHtml('sidebar.search.tagAuthor', { author: s.author }));
            if (publisher) line += meta(prksTHtml('sidebar.search.tagPublisher', { publisher: s.publisher }));
        } else if (q && author && publisher) {
            line = lede(prksTHtml('sidebar.search.queryAuthorPublisher', { q: s.q, author: s.author, publisher: s.publisher }));
        } else if (q && author) {
            line = lede(prksTHtml('sidebar.search.queryAuthor', { q: s.q, author: s.author }));
        } else if (q && publisher) {
            line = lede(prksTHtml('sidebar.search.queryPublisher', { q: s.q, publisher: s.publisher }));
        } else if (author && publisher) {
            line = lede(prksTHtml('sidebar.search.authorPublisher', { author: s.author, publisher: s.publisher }));
        } else if (q) {
            line = lede(prksTHtml('sidebar.search.query', { q: s.q }));
        } else if (author) {
            line = lede(prksTHtml('sidebar.search.author', { author: s.author }));
        } else if (publisher) {
            line = lede(prksTHtml('sidebar.search.publisher', { publisher: s.publisher }));
        } else {
            line = lede(esc(t('sidebar.search.empty')));
        }
        const rc = count(ctx.resultCount);
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(t('sidebar.search.title'))}</h2>
                ${line}
                ${rc != null ? meta(esc(t('sidebar.search.count', { count: rc }))) : ''}
                ${link('#/tags', t('sidebar.link.browseTags'))}
                ${link('#/publishers', t('sidebar.link.browsePublishers'))}
            </div>`;
    }
    if (mode === 'tags') {
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(t('sidebar.tags.title'))}</h2>
                ${lede(esc(t('sidebar.tags.lede')))}
                ${link('#/publishers', t('sidebar.link.browsePublishers'))}
                ${link('#/folders', t('sidebar.link.library'))}
            </div>`;
    }
    if (mode === 'publishers') {
        return `
            <div class="route-sidebar">
                <h2 class="route-sidebar__title">${esc(t('sidebar.publishers.title'))}</h2>
                ${lede(esc(t('sidebar.publishers.lede')))}
                ${link('#/tags', t('sidebar.link.browseTags'))}
                ${link('#/folders', t('sidebar.link.library'))}
            </div>`;
    }
    return `
        <div class="route-sidebar">
            <h2 class="route-sidebar__title">PRKS</h2>
            ${lede(esc(t('sidebar.home.lede')))}
            ${link('#/folders', t('sidebar.link.library'))}
        </div>`;
}

function prksOwnerTabIsFocused(ctx) {
    if (typeof prksTabContextIsFocused === 'function') return prksTabContextIsFocused(ctx);
    if (!ctx) return false;
    const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    return !!(focused && focused.tabId === ctx.tabId);
}

function prksRightPanelOwnedBy(ctx, node) {
    if (!ctx || ctx.destroyed || !ctx.mounted || !prksOwnerTabIsFocused(ctx)) return false;
    const panel = document.getElementById('panel-content');
    if (!panel) return false;
    if (node && node !== panel && !panel.contains(node)) return false;
    const ownerTabId = panel.dataset.prksOwnerTabId || '';
    const ownerGeneration = panel.dataset.prksOwnerGeneration || '';
    return (
        (!ownerTabId || ownerTabId === String(ctx.tabId)) &&
        (!ownerGeneration || ownerGeneration === String(ctx.generation))
    );
}

function prksMarkRightPanelOwner(ctx) {
    const panel = document.getElementById('panel-content');
    if (!panel || !ctx) return panel;
    const nextOwner = String(ctx.tabId);
    const prevOwner = panel.dataset.prksOwnerTabId || '';
    // Ownership transfer must clear pending-navigation inert left by a prior
    // owner. Leaving it set would freeze the newly focused pane's panel after
    // the old owner's finish refuses to clear (no longer owns the panel).
    if (prevOwner && prevOwner !== nextOwner) {
        panel.inert = false;
    }
    panel.dataset.prksOwnerTabId = nextOwner;
    panel.dataset.prksOwnerGeneration = String(ctx.generation);
    return panel;
}

function prksPrepareRightPanelReplace(ctx) {
    if (typeof window.prksReleaseWorkTagPicker === 'function') window.prksReleaseWorkTagPicker();
    if (typeof window.prksReleaseFolderTagPicker === 'function') window.prksReleaseFolderTagPicker();
    if (typeof window.prksReleaseWorkFolderEditor === 'function') window.prksReleaseWorkFolderEditor();
    if (typeof prksCaptureWorkMetaDraft === 'function') prksCaptureWorkMetaDraft(ctx);
    if (ctx && typeof ctx.getResource === 'function' && ctx.getResource('privateNotesEditor')) {
        if (typeof prksFlushPendingPrivateNotes === 'function') prksFlushPendingPrivateNotes(ctx);
        ctx.clearResource('privateNotesEditor');
    }
    return prksMarkRightPanelOwner(ctx);
}

window.prksRightPanelOwnedBy = prksRightPanelOwnedBy;

/**
 * Folder→Folder pending navigation: freeze retained mutation surfaces for this
 * TabContext without blocking the hierarchy tree (needed for A→B→C).
 * Right panel is shared outside the tile — only touch it when this ctx owns it.
 */
function prksSetFolderPendingOwnerInert(ctx, contentDiv, pending) {
    const on = !!pending;
    const shell =
        contentDiv && typeof contentDiv.querySelector === 'function'
            ? contentDiv.querySelector('[data-prks-role="folder-detail"]')
            : null;
    if (shell) {
        const main = shell.querySelector('.prks-folder-detail__main');
        if (main) main.inert = on;
        const newBtn = shell.querySelector('[data-prks-role="folder-detail-new-folder"]');
        if (newBtn) newBtn.disabled = on;
    }
    const panel = document.getElementById('panel-content');
    if (
        panel &&
        ctx &&
        panel.dataset.prksOwnerTabId === String(ctx.tabId)
    ) {
        panel.inert = on;
    }
}

window.prksSetFolderPendingOwnerInert = prksSetFolderPendingOwnerInert;

function prksReplaceFocusedWorkDetailsPanel(ctx, work) {
    if (!prksOwnerTabIsFocused(ctx) || !work) return false;
    const live = ctx.getEntity && ctx.getEntity('work');
    if (!live || String(live.id) !== String(work.id)) return false;
    const tab = (ctx.ui && ctx.ui.rightPanelTab) || 'details';
    if (tab !== 'details') return false;
    const panel = prksPrepareRightPanelReplace(ctx);
    if (!panel || typeof prksWorkRightPanelStackHtml !== 'function') return false;
    const mode = prksWorkDetailsMode(ctx, work);
    prksDismissWorkMetadataEditor();
    prksDismissWorkPanelRead();
    panel.innerHTML = prksWorkRightPanelStackHtml(work, mode, ctx);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(panel);
    if (typeof initPrksPrivateNotesEditor === 'function') initPrksPrivateNotesEditor('work', work.id, ctx);
    if (typeof initWorkTagCombobox === 'function') initWorkTagCombobox(work.id, ctx);
    if (typeof prksMountWorkMetadataEditor === 'function') prksMountWorkMetadataEditor(ctx, work.id);
    if (typeof prksMountWorkSourceEditor === 'function') prksMountWorkSourceEditor(ctx, work.id);
    if (typeof prksMountWorkRoleEditor === 'function') {
        prksMountWorkRoleEditor(ctx, work.id, { editable: prksWorkDetailsMode(ctx, work) === 'people' });
    }
    if (mode !== 'metadata' && typeof mountPlaylistAttachControls === 'function') {
        void mountPlaylistAttachControls(work, ctx);
    }
    if (mode !== 'metadata' && typeof mountFolderAttachControlsForWork === 'function') {
        void mountFolderAttachControlsForWork(work, ctx);
    }
    if (typeof initWorkDetailRightPanelActions === 'function') {
        initWorkDetailRightPanelActions(work, ctx);
    }
    if (mode === 'metadata') prksMountWorkMetaEditor(ctx, work);
    prksPublishWorkPanelRead(ctx, work);
    return true;
}

function renderPrksPrivateNotesCard(entityType, entityId, initialText) {
    const text = prksPrivateNotesTextForEntity(entityType, entityId, initialText);
    const hintKey = entityType === 'work' ? 'notes-private-file' : 'notes-private-folder';
    const hintBtn = prksHintBtnHtml(hintKey, prksI18n.t('work.surface.aboutReminders'), 'prks-private-notes-card__hint-btn');
    const suffix = escapeHtml(entityType + '-' + entityId);
    /* Folder Reminders recovery notice (#534): filled by the Vue presenter once bound. */
    const recoveryHost = entityType === 'folder'
        ? `<div data-prks-role="private-notes-recovery-host" data-prks-notes-id="${escapeHtml(String(entityId))}"></div>`
        : '';
    const card = `
        <div class="doc-meta-card prks-private-notes-card">
            <div class="prks-private-notes-card__head">
                <h3 class="prks-private-notes-card__head-text">
                    <label for="prks-private-notes-${suffix}" data-i18n="work.surface.reminders">${escapeHtml(prksI18n.t('work.surface.reminders'))}</label>
                </h3>
                ${hintBtn}
                <p class="meta-row prks-private-notes-status" id="prks-private-notes-status-${suffix}" role="status" aria-atomic="true"></p>
            </div>
            ${recoveryHost}<textarea
                class="prks-private-notes-input"
                id="prks-private-notes-${suffix}"
                rows="4"
                maxlength="8000"
                spellcheck="true"
                ${typeof prksLibraryReadOnly === 'function' && prksLibraryReadOnly() ? 'readonly' : ''}
                data-prks-notes-entity="${escapeHtml(entityType)}"
                data-prks-notes-id="${escapeHtml(String(entityId))}"
                data-i18n-attr="placeholder:work.surface.remindersPlaceholder"
                placeholder="${escapeHtml(prksI18n.t('work.surface.remindersPlaceholder'))}">${escapeHtml(text)}</textarea>
        </div>`;
    if (entityType !== 'work') return card;
    return `<div data-prks-role="work-private-notes-anchor">${card}</div>`;
}

/* The family's recovery hooks; the family is looked up when a hook runs. */
function prksPrivateRecoveryHooks(entityType) {
    const family = function () { return PRKS_PRIVATE_NOTE_FAMILIES[entityType]; };
    return Object.freeze({
        leave: function (session) { prksPrivateRecoveryLeave(family(), session); },
        inherit: function (session) { prksPrivateRecoveryInherit(family(), session); },
        drop: function (session) { prksPrivateRecoveryDrop(family(), session); },
        edit: function (ctx, session) { prksPrivateRecoveryEdit(family(), ctx, session); },
        beforeSave: function (session) { prksPrivateRecoveryBeforeSave(family(), session); },
        queued: function (session, opId, generation, text, base) {
            prksPrivateRecoveryQueued(family(), session, opId, generation, text, base);
        },
        settled: function (ctx, id, session, result, generation, text) {
            prksPrivateRecoverySettled(family(), ctx, id, session, result, generation, text);
        },
    });
}

/*
 * Reminders sessions, one per pane and entity family (#474, #534).
 *
 * Work and Folder Reminders keep their unsaved text on the owning TabContext,
 * in one session slot per family (`ctx.ui[family.sessionSlot]`), with the
 * owner tab and generation it was typed under. Leaving the entity, or
 * advancing the generation, replaces the slot; a replaced session that still
 * holds unsaved text leaves a copy in the pane's holds
 * (`ctx.ui[family.holdsSlot]`), which a later session for the same entity in
 * the same pane carries on. A flushed durable note stays shared entity state.
 *
 * A Folder session also carries the base its text was typed on
 * (`session.editBase`, held with the text in `ctx.ui[family.holdBasesSlot]`),
 * pinned when a clean session is first edited. Later reads and other panes'
 * acknowledgements never move it, so a save can conflict but never replace
 * text this pane did not show (#534).
 *
 * The family supplies what differs: the entity type and the field naming its
 * id on the session, the acknowledged base and the durable save, the pending
 * overlay, and the recovery kind. A Folder's Reminders are the
 * `private_notes` Folder field (folder-state.js), measured against that
 * field's revision; a Work's are the Work private note with its own revision.
 */
const PRKS_PRIVATE_NOTE_FAMILIES = Object.freeze({
    work: Object.freeze({
        entityType: 'work',
        idField: 'workId',
        sessionSlot: 'workPrivateNoteSession',
        holdsSlot: 'workPrivateNoteHolds',
        holdBasesSlot: null,
        unknownBaseStatusKey: 'notes.reminders.unknownBaseWork',
        pendingText: function (id, fallback) {
            return typeof prksPendingWorkNoteText === 'function'
                ? prksPendingWorkNoteText(id, 'work-private-note', fallback) : fallback;
        },
        refreshPending: function () {
            return typeof prksRefreshPendingWorkNotes === 'function' ? prksRefreshPendingWorkNotes() : null;
        },
        bindSync: function (ctx) {
            if (typeof prksBindWorkNotesSync === 'function') prksBindWorkNotesSync(ctx);
        },
        queuedRows: function (id) {
            return typeof prksPendingWorkNoteRows === 'function' ? prksPendingWorkNoteRows(id, 'work-private-note') : [];
        },
        readRows: async function (id) {
            if (typeof prksReadPendingWorkNotesSnapshot !== 'function' || typeof prksWorkNoteOperations !== 'function') return null;
            const all = await prksReadPendingWorkNotesSnapshot();
            return all ? prksWorkNoteOperations(all, id, 'work-private-note') : null;
        },
        rowText: function (row) {
            return row && row.payload && typeof row.payload.text === 'string' ? row.payload.text : null;
        },
        pin: null,
        save: prksSaveWorkPrivateNoteForSession,
        ok: function (code) { return code === 'saved'; },
        /* Work keeps its queued row on the recovery lineage (`recoveryQueued`). */
        tracksOwnQueued: false,
        recovery: prksPrivateRecoveryHooks('work'),
    }),
    folder: Object.freeze({
        entityType: 'folder',
        idField: 'folderId',
        sessionSlot: 'folderPrivateNoteSession',
        holdsSlot: 'folderPrivateNoteHolds',
        holdBasesSlot: 'folderPrivateNoteHoldBases',
        unknownBaseStatusKey: 'notes.reminders.unknownBaseFolder',
        pendingText: function (id, fallback) {
            return typeof prksPendingFolderNoteText === 'function' ? prksPendingFolderNoteText(id, fallback) : fallback;
        },
        refreshPending: function () {
            return typeof prksRefreshPendingFolderNotes === 'function' ? prksRefreshPendingFolderNotes() : null;
        },
        bindSync: function (ctx) {
            if (typeof prksBindFolderNotesSync === 'function') {
                prksBindFolderNotesSync(ctx, prksFolderPrivateNoteAcknowledged, function (owner, id) {
                    prksRepaintCleanPrivateNotes(PRKS_PRIVATE_NOTE_FAMILIES.folder, owner, id);
                });
            }
        },
        queuedRows: function (id) {
            const row = typeof prksPendingFolderNoteRow === 'function' ? prksPendingFolderNoteRow(id) : null;
            return row ? [row] : [];
        },
        readRows: async function (id) {
            if (typeof prksReadPendingFolderNotesSnapshot !== 'function' || typeof prksFolderPrivateNoteOperations !== 'function') return null;
            const all = await prksReadPendingFolderNotesSnapshot();
            return all ? prksFolderPrivateNoteOperations(all, id) : null;
        },
        rowText: function (row) {
            return row && row.payload && typeof row.payload.value === 'string' ? row.payload.value : null;
        },
        pin: prksPinFolderPrivateNoteBase,
        save: prksSaveFolderPrivateNoteForSession,
        ok: function (code) { return code === 'queued' || code === 'unchanged'; },
        tracksOwnQueued: true,
        recovery: prksPrivateRecoveryHooks('folder'),
    }),
});

function prksPrivateNoteFamily(entityType) {
    const key = String(entityType || '');
    return Object.prototype.hasOwnProperty.call(PRKS_PRIVATE_NOTE_FAMILIES, key) ? PRKS_PRIVATE_NOTE_FAMILIES[key] : null;
}

function prksPrivateNoteRecoveryHook(family, name) {
    return family && family.recovery && typeof family.recovery[name] === 'function' ? family.recovery[name] : null;
}

function prksPrivateNoteSessionKey(family, tabId, id) {
    const key = String(tabId == null ? '' : tabId) + '\0' + String(id == null ? '' : id);
    /* Work keys are unchanged (recovery records name them); other families are prefixed. */
    return family && family.entityType !== 'work' ? family.entityType + '\0' + key : key;
}

function prksPrivateNoteSessionCurrent(family, session, ctx, id) {
    return !!(
        family && session && ctx && ctx.ui &&
        session.entityType === family.entityType &&
        String(session.entityId) === String(id) &&
        String(session.ownerTabId) === String(ctx.tabId) &&
        String(session.ownerGeneration) === String(ctx.generation)
    );
}

function prksWorkPrivateNoteSessionCurrent(session, ctx, workId) {
    return prksPrivateNoteSessionCurrent(PRKS_PRIVATE_NOTE_FAMILIES.work, session, ctx, workId);
}

function prksPrivateNoteUnsaved(session) {
    return !!(session && !session.retired && (
        session.dirty || session.promise ||
        session.state === 'drafting' || session.state === 'saving' || session.state === 'error'
    ));
}

function prksWorkPrivateNoteUnsaved(session) {
    return prksPrivateNoteUnsaved(session);
}

/** Reminders text of every open pane that no queued row holds, for an entity the pane left too. */
window.prksUnsavedReminders = () => {
    const texts = [];
    window.prksForEachLiveTabContext?.((ctx) => {
        for (const family of Object.values(PRKS_PRIVATE_NOTE_FAMILIES)) {
            const session = ctx.ui?.[family.sessionSlot];
            if (prksPrivateNoteUnsaved(session)) texts.push(String(session.text || ''));
            texts.push(...Object.values(ctx.ui?.[family.holdsSlot] || {}));
        }
    });
    return texts;
};

function prksRememberUnsavedPrivateNote(family, ctx, session) {
    if (!ctx || !ctx.ui || !prksPrivateNoteUnsaved(session)) return;
    if (String(session.ownerTabId) !== String(ctx.tabId)) return;
    if (!ctx.ui[family.holdsSlot]) ctx.ui[family.holdsSlot] = Object.create(null);
    /* A hold is text no durable row holds yet, so it is never evicted: it
     * leaves only when the pane takes it back or its exact text is saved.
     * The holds stay bounded by the entities with unsaved text, not by the
     * entities a pane visited. */
    ctx.ui[family.holdsSlot][String(session.entityId)] = String(session.text || '');
    if (!family.holdBasesSlot) return;
    if (!ctx.ui[family.holdBasesSlot]) ctx.ui[family.holdBasesSlot] = Object.create(null);
    /* The text keeps the base it was typed on: back on this entity, a newer
     * server body makes its save conflict instead of replacing that body. */
    ctx.ui[family.holdBasesSlot][String(session.entityId)] = session.editBase ? Object.assign({}, session.editBase) : null;
}

function prksForgetPrivateNoteHoldBase(family, ctx, key) {
    const bases = family.holdBasesSlot && ctx && ctx.ui ? ctx.ui[family.holdBasesSlot] : null;
    if (bases) delete bases[key];
}

function prksTakeRememberedPrivateNote(family, ctx, id) {
    const holds = ctx && ctx.ui ? ctx.ui[family.holdsSlot] : null;
    const key = String(id);
    if (!holds || !Object.prototype.hasOwnProperty.call(holds, key)) return null;
    const text = String(holds[key]);
    delete holds[key];
    const bases = family.holdBasesSlot ? ctx.ui[family.holdBasesSlot] : null;
    const base = bases && bases[key] ? bases[key] : null;
    prksForgetPrivateNoteHoldBase(family, ctx, key);
    return { text: text, base: base };
}

function prksReconcileSavedPrivateNote(family, ctx, settledSession, id, content) {
    if (!ctx || !ctx.ui) return;
    const saved = String(content);
    const key = String(id);
    const holds = ctx.ui[family.holdsSlot];
    if (holds && Object.prototype.hasOwnProperty.call(holds, key) && String(holds[key]) === saved) {
        delete holds[key];
        prksForgetPrivateNoteHoldBase(family, ctx, key);
    }
    const current = ctx.ui[family.sessionSlot];
    /* The in-flight session stays untouched until this settlement. A carried
     * session is a later generation's copy and still looks dirty. */
    if (!current || current === settledSession) return;
    if (String(current.entityId) !== key || String(current.ownerTabId) !== String(ctx.tabId)) return;
    if (current.promise || current.editGeneration > (current.inheritedGeneration || 0)) return;
    if (String(current.text) !== saved) return;
    if (!window.prksNoteSave.adoptConfirmed(current, saved)) return;
    current.dirty = false;
    /* A save may settle on the replaced generation after its successor was
     * mounted from an old Work GET. Transfer only the identical saved body's
     * base proof; later saves still conflict with foreign revisions. */
    if (family.entityType === 'work' && settledSession.settledBase) {
        current.settledBase = Object.assign({}, settledSession.settledBase);
        current.settledOpId = settledSession.settledOpId || null;
    }
    current.updatedAt = Date.now();
    const live = typeof ctx.getResource === 'function' ? ctx.getResource('privateNotesEditor') : null;
    if (!live || String(live.entityType) !== family.entityType || String(live.entityId) !== key) return;
    const shown = live.textarea && live.textarea.isConnected ? String(live.textarea.value) : null;
    if (shown != null && shown !== saved) return;
    live.dirty = false;
    /* A field bound on the unsaved text said it was drafting (#1583); the save it waited for holds it now. */
    if (prksPrivateNotesShownStatus(live) === 'notes.reminders.drafting') prksPrivateNotesShowSaved(live);
    /* The row may have been refused while this field was drafting (#1582). */
    void prksCheckPrivateNotesRefused(live).catch(function () {});
}

/* A locally settled Work save can outlive a cold-parked route generation.
 * The remount GET may contain the pre-ack body, even after the pending queue
 * overlay has gone. Keep this specific same-tab body visible as clean text
 * until a read agrees; never re-enqueue it or apply this rule to Folder notes.
 */
function prksEnsurePrivateNoteSession(family, ctx, id, initialText) {
    if (!family || !ctx || !ctx.ui || id == null || String(id) === '') return null;
    const existing = ctx.ui[family.sessionSlot];
    if (prksPrivateNoteSessionCurrent(family, existing, ctx, id)) return existing;
    /* Leaving this entity, or advancing generation, replaces the one session
     * slot before an in-flight write can fail. Keep that pre-enqueue draft on
     * this TabContext only. */
    if (existing && String(existing.ownerTabId) === String(ctx.tabId)) {
        prksRememberUnsavedPrivateNote(family, ctx, existing);
        const leave = prksPrivateNoteRecoveryHook(family, 'leave');
        if (leave) leave(existing);
    }
    const remembered = prksTakeRememberedPrivateNote(family, ctx, id);
    const carried = remembered != null;
    const priorCommitted = window.prksWorkPrivateNoteNeedsCommittedHandoff(
        family, existing, ctx, id, initialText, carried
    );
    const noteSave = window.prksNoteSave;
    const save = priorCommitted ? noteSave.handOffNoteSave(existing)
        : noteSave.createNoteSave(carried ? remembered.text : String(initialText == null ? '' : initialText));
    if (carried) noteSave.restoreNote(save, remembered.text, 0, 'drafting');
    /* The save fields belong to prksNoteSave; nothing else writes them. */
    const session = Object.assign(save, {
        key: prksPrivateNoteSessionKey(family, ctx.tabId, id),
        entityType: family.entityType,
        entityId: String(id),
        ownerTabId: String(ctx.tabId),
        ownerGeneration: ctx.generation,
        settledOpId: priorCommitted ? existing.settledOpId : null,
        /* A locally saved draft remains tied to the base it was measured on.
         * Never let an edit of a carried value silently adopt the new route's
         * unrelated revision: that would overwrite a concurrent writer. */
        settledBase: priorCommitted ? Object.assign({}, existing.settledBase) : null,
        handoffBase: priorCommitted ? Object.assign({}, existing.settledBase) : null,
        handoffText: priorCommitted ? String(existing.text) : null,
        dirty: carried,
        retired: false,
        promise: null,
        /* This session's own queued row: `{opId, generation, text}` until that row's acknowledgement. */
        ownQueued: null,
        /* The base this session's text was typed on, `{value, revision, source, start}`
         * (Folder only): `start` is the text the field showed when editing
         * began, and a null revision is resolved at save. */
        editBase: carried ? remembered.base : null,
        statusKey: '',
        updatedAt: Date.now(),
    });
    session[family.idField] = String(id);
    if (family.tracksOwnQueued) session.ownQueued = prksFolderInheritedOwnRow(ctx, id);
    ctx.ui[family.sessionSlot] = session;
    if (carried) {
        const inherit = prksPrivateNoteRecoveryHook(family, 'inherit');
        if (inherit) inherit(session);
    }
    return session;
}

function prksEnsureWorkPrivateNoteSession(ctx, workId, initialText) {
    return prksEnsurePrivateNoteSession(PRKS_PRIVATE_NOTE_FAMILIES.work, ctx, workId, initialText);
}

function prksPrivateNoteText(family, ctx, id, serverText) {
    const server = String(serverText == null ? '' : serverText);
    const acknowledged = family.pendingText(id, server);
    const session = ctx && ctx.ui ? ctx.ui[family.sessionSlot] : null;
    if (!prksPrivateNoteSessionCurrent(family, session, ctx, id) || session.retired) return acknowledged;
    /* Drop the draft only when the stored body matches it. A pending overlay
     * can equal the draft and then clear before that body is updated; retiring
     * on the overlay lets the next Reminders paint show the stale text. */
    const canonical = family.entityType === 'work' && ctx.getResource
        ? ctx.getResource('workNotesCanonical') : null;
    const stored = canonical && String(canonical.id) === String(id)
        ? String(canonical.private_notes == null ? '' : canonical.private_notes) : server;
    if (session.state === 'committed' && !session.promise && session.text === stored) {
        session.retired = true;
        const drop = prksPrivateNoteRecoveryHook(family, 'drop');
        if (drop) drop(session);
        return acknowledged;
    }
    return session.text;
}

function prksWorkPrivateNoteText(ctx, entityId, serverText) {
    return prksPrivateNoteText(PRKS_PRIVATE_NOTE_FAMILIES.work, ctx, entityId, serverText);
}

function prksPrivateNotesTextForEntity(entityType, entityId, serverText) {
    const family = prksPrivateNoteFamily(entityType);
    if (!family) return String(serverText == null ? '' : serverText);
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    return prksPrivateNoteText(family, ctx, entityId, serverText);
}

/** The pane's Folder Reminders follow its acknowledgements from the route on, mounted or not (#534). */
function prksBindFolderPrivateNotesSync(ctx) {
    PRKS_PRIVATE_NOTE_FAMILIES.folder.bindSync(ctx);
}

/**
 * The Folder route read `read` for this pane (#534): its Reminders body as
 * read (before pending rows are overlaid, with where it came from), then that
 * field's revision, as the pane's observed base. A cached body is never
 * verified against the server's revision. Resolves once the base and the
 * pending rows are read.
 */
function prksOpenFolderPrivateNotes(ctx, read, source) {
    if (!ctx || !read) return Promise.resolve(null);
    const generation = ctx.generation;
    if (typeof prksRememberFolderNotesCanonical === 'function') prksRememberFolderNotesCanonical(ctx, read, source);
    prksBindFolderPrivateNotesSync(ctx);
    return Promise.all([
        typeof prksEnsureFolderNotesBase === 'function'
            ? prksEnsureFolderNotesBase(ctx, read, { pendingCreate: source === 'pending-create' }) : null,
        PRKS_PRIVATE_NOTE_FAMILIES.folder.refreshPending(),
    ]).then(function (out) {
        /* Browser-local recovery: this pane's own unsaved Reminders from before a
         * reload come back on that base, only where that cannot overwrite
         * anything; any other draft is offered for Review. The field is already
         * painted, and a restore that applies fills it only while it is clean. */
        const live = ctx.getEntity ? ctx.getEntity('folder') : null;
        if (!ctx.destroyed && ctx.generation === generation && live && String(live.id) === String(read.id) &&
            typeof window.prksRestoreFolderPrivateNoteRecovery === 'function') {
            void window.prksRestoreFolderPrivateNoteRecovery(ctx, live).catch(function () { return null; });
        }
        return out[0];
    }).catch(function () { return null; });
}

/**
 * What a pane paints for a Folder over `observed`, and whether text typed on
 * that paint was typed on `observed`'s revision. A body is; an unsettled
 * row's text is only while the row is still on its way and was queued on that
 * same revision. A row that conflicted, failed, or was queued on another
 * revision shows text the server never held at this revision, so it proves
 * nothing about the newer body. Nothing is proven while the queue could not be
 * read: a row it holds may be missing from the paint.
 */
function prksFolderNotePaint(folderId, observed) {
    const row = typeof prksPendingFolderNoteRow === 'function' ? prksPendingFolderNoteRow(String(folderId)) : null;
    const read = typeof prksPendingFolderNotesRead === 'function' && prksPendingFolderNotesRead();
    if (!read) return { text: row ? row.text : observed.value, proves: false };
    if (!row) return { text: observed.value, proves: true };
    const live = row.status === 'pending' || row.status === 'syncing';
    return { text: row.text, proves: live && row.baseRevision === observed.revision };
}

function prksFolderEditBaseFrom(folderId, observed, start) {
    const known = !!(observed && typeof observed.value === 'string' && Number.isSafeInteger(observed.revision));
    const paint = known ? prksFolderNotePaint(folderId, observed) : null;
    /* Compared as the server stores them: an acknowledged base is the
     * stripped text, the field keeps the whitespace that was typed. */
    if (paint && paint.proves &&
        (start == null || prksCanonicalFolderNote(paint.text) === prksCanonicalFolderNote(start))) {
        const shown = start == null ? paint.text : start;
        return { value: observed.value, revision: observed.revision, source: observed.source || 'unknown', start: shown };
    }
    /* No base yet, or the pane's base no longer shows the text being edited
     * (it advanced under a field that was not repainted): resolved at save. */
    return { value: null, revision: null, source: 'unknown', start: start == null ? null : String(start) };
}

/**
 * A clean Folder session is edited (#534): its text is now typed on the
 * pane's observed base, as long as that base shows what the field showed
 * when editing began (`start`).
 */
function prksPinFolderPrivateNoteBase(ctx, session, start) {
    const observed = typeof prksFolderNoteObserved === 'function'
        ? prksFolderNoteObserved(ctx, session.entityId) : null;
    session.editBase = prksFolderEditBaseFrom(session.entityId, observed, start);
}

function prksCanonicalFolderNote(text) {
    return typeof prksCanonicalFolderNoteText === 'function' ? prksCanonicalFolderNoteText(text) : String(text).trim();
}

/**
 * A Folder Reminders row was acknowledged in this pane's tab (#534). Only the
 * session's own row, by exact op id and text, stops being its queued
 * predecessor, and an older row of this session never clears a newer edit.
 *
 * The session's edit base moves only to text its own lineage holds: its own
 * row, or a row that stored exactly the text its editing began from. Another
 * pane's or tab's row with other text leaves the base where the text was
 * typed, so this pane's save conflicts instead of replacing that text. A
 * clean session takes the acknowledged text into its field.
 */
function prksFolderPrivateNoteAcknowledged(ctx, ack) {
    if (!ctx || !ctx.ui || !ack) return;
    prksFolderRememberAck(ctx, ack);
    const rows = prksFolderOwnRows(ctx);
    const paneOwn = rows[String(ack.folderId)];
    if (paneOwn && paneOwn.opId === ack.opId) delete rows[String(ack.folderId)];
    const session = ctx.ui.folderPrivateNoteSession;
    if (!session || String(session.entityId) !== String(ack.folderId)) return;
    if (String(session.ownerTabId) !== String(ctx.tabId)) return;
    const own = session.ownQueued;
    const pin = session.editBase;
    const newer = !pin || pin.revision == null || ack.revision > pin.revision;
    if (own && own.opId === ack.opId && own.text === ack.text) {
        session.ownQueued = null;
        if (pin && newer) session.editBase = { value: ack.stored, revision: ack.revision, source: 'server', start: own.text };
        session.updatedAt = Date.now();
        return;
    }
    if (pin && newer && pin.start != null && prksCanonicalFolderNote(pin.start) === ack.stored) {
        session.editBase = { value: ack.stored, revision: ack.revision, source: 'server', start: pin.start };
        session.updatedAt = Date.now();
        return;
    }
    if (session.retired || prksPrivateNoteUnsaved(session) || session.ownQueued) return;
    /* Clean: nothing of this pane's is unsaved, so the field shows the Folder's
     * text again and the next edit is typed on it. */
    session.retired = true;
    session.editBase = null;
    session.updatedAt = Date.now();
    const drop = prksPrivateNoteRecoveryHook(PRKS_PRIVATE_NOTE_FAMILIES.folder, 'drop');
    if (drop) drop(session);
    prksRepaintCleanPrivateNotes(PRKS_PRIVATE_NOTE_FAMILIES.folder, ctx, session.entityId);
}

/*
 * This pane's unsettled Folder Reminders row per Folder, `{opId, text}`
 * (#534): the one row its saves may replace, whichever of its sessions queued
 * it, until that row's acknowledgement. Any other unsettled row is another
 * pane's or tab's, and the store refuses to replace it.
 */
function prksFolderOwnRows(ctx) {
    if (!ctx.ui.folderPrivateNoteOwnRows) ctx.ui.folderPrivateNoteOwnRows = Object.create(null);
    return ctx.ui.folderPrivateNoteOwnRows;
}

/*
 * The pane's own row for a session it opens, while the queue still holds it.
 * Its acknowledgement may have landed while the pane showed another Folder;
 * a row the queue no longer holds is no predecessor. Kept while the queue
 * could not be read: a row it names is never someone else's.
 */
function prksFolderInheritedOwnRow(ctx, id) {
    const rows = prksFolderOwnRows(ctx);
    const own = rows[String(id)];
    if (!own) return null;
    const read = typeof prksPendingFolderNotesRead === 'function' && prksPendingFolderNotesRead();
    const row = typeof prksPendingFolderNoteRow === 'function' ? prksPendingFolderNoteRow(String(id)) : null;
    if (read && (!row || row.opId !== own.opId)) {
        delete rows[String(id)];
        return null;
    }
    return { opId: own.opId, generation: 0, text: own.text };
}

const PRKS_FOLDER_RECENT_ACKS = 16;

/* The pane's latest Reminders acknowledgements, for a save that learns its op id after its row was acknowledged. */
function prksFolderRememberAck(ctx, ack) {
    if (!ctx.ui.folderPrivateNoteRecentAcks) ctx.ui.folderPrivateNoteRecentAcks = [];
    const recent = ctx.ui.folderPrivateNoteRecentAcks;
    if (recent.some(function (seen) { return seen.opId === ack.opId; })) return;
    recent.push(ack);
    if (recent.length > PRKS_FOLDER_RECENT_ACKS) recent.shift();
}

/*
 * A save of `session` queued `opId` with `text`, or left no row (`opId`
 * null): the pane's own row for the Folder, recorded before the save
 * resolves so an acknowledgement that follows finds it. One that already
 * landed is applied now.
 */
function prksFolderOwnRowQueued(ctx, session, id, opId, text, generation) {
    const rows = prksFolderOwnRows(ctx);
    const own = opId ? { opId: opId, generation: generation, text: text } : null;
    if (own) rows[id] = { opId: opId, text: text };
    else delete rows[id];
    session.ownQueued = own;
    const current = ctx.ui.folderPrivateNoteSession;
    if (current && current !== session && String(current.entityId) === id &&
        String(current.ownerTabId) === String(ctx.tabId)) {
        current.ownQueued = own ? Object.assign({}, own) : null;
    }
    const early = own && ctx.ui.folderPrivateNoteRecentAcks
        ? ctx.ui.folderPrivateNoteRecentAcks.find(function (ack) { return ack.opId === opId; }) : null;
    if (early) prksFolderPrivateNoteAcknowledged(ctx, early);
}

/* Shows the entity's text in this pane's clean Reminders field, if it is installed. */
function prksRepaintCleanPrivateNotes(family, ctx, id) {
    const editor = ctx && typeof ctx.getResource === 'function' ? ctx.getResource('privateNotesEditor') : null;
    if (!editor || editor.dirty || String(editor.entityType) !== family.entityType || String(editor.entityId) !== String(id)) return;
    if (!editor.textarea || !editor.textarea.isConnected) return;
    const live = ctx.getEntity ? ctx.getEntity(family.entityType) : null;
    if (!live || String(live.id) !== String(id)) return;
    const next = prksPrivateNoteText(family, ctx, id, live.private_notes);
    if (editor.textarea.value !== next) editor.textarea.value = next;
    editor.shownText = next;
}

/**
 * Diagnostics discarded a refused Work Reminders save (#466). A clean
 * session that still holds that text gives way, and the field takes the
 * server's body and revision. A session with newer typing keeps its old
 * base, so its next save conflicts instead of overwriting the newer note.
 *
 * The field paints from the queue overlay, so the overlay is read again
 * after the discard first. The base moves only together with a repaint
 * that shows the server body: while the overlay still holds a Reminders
 * row for this Work, nothing changes and the next save conflicts.
 *
 * A pane whose field did not take the server note (no server read, or the
 * gate refused) stays due, one entry per pane generation, and is tried
 * again when the runtime is online or the queue changes. Each pane leaves
 * once it took the note, once new typing holds its field, or once it no
 * longer shows the Work in that generation: a later mount reads the
 * server itself.
 */
const prksWorkPrivateDiscardsDue = new Map();
let prksWorkPrivateDiscardStops = null;

function prksWorkPrivateNoteConflictDiscarded(op) {
    const text = op && op.payload ? op.payload.text : null;
    if (!op || op.operation !== 'SET_WORK_PRIVATE_NOTE' || typeof text !== 'string') return;
    if (typeof prksForEachLiveTabContext !== 'function' || typeof prksAdoptServerWorkNote !== 'function' ||
        typeof prksRefreshPendingWorkNotes !== 'function' || typeof prksPendingWorkNoteRows !== 'function') return;
    const id = String(op.entity_id || '');
    prksForEachLiveTabContext(function (ctx) {
        const work = ctx && ctx.getEntity ? ctx.getEntity('work') : null;
        if (!work || String(work.id) !== id) return;
        const key = String(ctx.tabId) + '\0' + String(ctx.generation) + '\0' + id;
        prksWorkPrivateDiscardsDue.set(key, { ctx: ctx, generation: ctx.generation, id: id, text: text });
    });
    prksWatchWorkPrivateDiscards();
    prksRetryWorkPrivateDiscards();
}

function prksRetryWorkPrivateDiscards() {
    void Promise.resolve(prksRefreshPendingWorkNotes()).then(function () {
        prksWorkPrivateDiscardsDue.forEach(function (due, key) {
            const live = !due.ctx.destroyed && due.ctx.generation === due.generation;
            if (!live || !prksAdoptWorkPrivateNoteAfterDiscard(due.ctx, due.id, due.text, key)) {
                prksWorkPrivateDiscardsDue.delete(key);
            }
        });
        prksWatchWorkPrivateDiscards();
    });
}

function prksWatchWorkPrivateDiscards() {
    if (!prksWorkPrivateDiscardsDue.size) {
        if (prksWorkPrivateDiscardStops) prksWorkPrivateDiscardStops.forEach(function (stop) { stop(); });
        prksWorkPrivateDiscardStops = null;
        return;
    }
    if (prksWorkPrivateDiscardStops) return;
    const stops = [];
    if (typeof prksOfflineRuntimeSubscribe === 'function') {
        const stop = prksOfflineRuntimeSubscribe(function (state) {
            if (state === 'online') prksRetryWorkPrivateDiscards();
        });
        if (typeof stop === 'function') stops.push(stop);
    }
    if (window.prksSync && typeof window.prksSync.subscribe === 'function') {
        const stop = window.prksSync.subscribe(function () { prksRetryWorkPrivateDiscards(); });
        if (typeof stop === 'function') stops.push(stop);
    }
    prksWorkPrivateDiscardStops = stops;
}

/** Ends the pane's session when it holds exactly `text`, with no unsaved change; false when it holds more. */
function prksRetireCleanPrivateNote(family, ctx, id, text) {
    const session = ctx.ui[family.sessionSlot];
    if (!session || String(session.entityId) !== id || session.retired) return true;
    if (prksPrivateNoteUnsaved(session) || session.text !== text) return false;
    session.retired = true;
    /* Its last save proves no base for the next edit. */
    session.settledBase = null;
    session.settledOpId = null;
    session.handoffBase = null;
    session.handoffText = null;
    const drop = prksPrivateNoteRecoveryHook(family, 'drop');
    if (drop) drop(session);
    return true;
}

/** Another window or device saved these Reminders: a field without own changes takes that text. */
/** Lets `use` ask how far below the top of the field a line starts, for any text at the field's width. */
function prksWithReminderLineTops(field, use) {
    const copy = field.cloneNode(false);
    copy.removeAttribute('id');
    copy.classList.add('prks-private-notes-input--measure');
    copy.style.setProperty('--measure-width', field.offsetWidth + 'px');
    field.after(copy);
    const height = text => { copy.value = text; return copy.scrollHeight; };
    const empty = height('');
    try { return use((text, at) => height(text.slice(0, at)) - empty); } finally { copy.remove(); }
}

/** The scroll position that keeps the line at the top of the field there after `changes`. */
function prksReminderScrollAfter(field, before, changes, top) {
    if (!top) return 0;
    return prksWithReminderLineTops(field, lineTop => {
        const starts = [0];
        for (let at = before.indexOf('\n'); at !== -1; at = before.indexOf('\n', at + 1)) starts.push(at + 1);
        let low = 0;
        for (let high = starts.length - 1; low < high;) {
            const middle = Math.ceil((low + high) / 2);
            if (lineTop(before, starts[middle]) <= top) low = middle;
            else high = middle - 1;
        }
        const line = starts[low];
        return lineTop(field.value, window.prksNoteSave.placeAfter(changes, line)) + top - lineTop(before, line);
    });
}

function prksTakeNewerReminders(ctx, workId, base) {
    const family = PRKS_PRIVATE_NOTE_FAMILIES.work;
    const editor = ctx.getResource('privateNotesEditor');
    if (editor && (editor.dirty || editor.textarea.value !== base.value)) return;
    if (!ctx.ui || !prksRetireCleanPrivateNote(family, ctx, workId, base.value)) return;
    prksAdoptServerWorkNote(ctx, workId, 'work-private-note', base.value, {
        accept: function () {
            return (!editor || !editor.dirty) && prksPendingWorkNoteRows(workId, 'work-private-note').length === 0;
        },
        applied: function () {
            const live = ctx.getResource('privateNotesEditor');
            if (!live) return;
            const field = live.textarea;
            const before = field.value;
            const start = field.selectionStart;
            const end = field.selectionEnd;
            const top = field.scrollTop;
            prksRepaintCleanPrivateNotes(family, ctx, workId);
            if (field.value === before) return;
            const changes = window.prksNoteSave.textChanges(before, field.value);
            // Safari moves the focus to a field whose selection is set.
            if (document.activeElement === field) {
                field.setSelectionRange(window.prksNoteSave.placeAfter(changes, start), window.prksNoteSave.placeAfter(changes, end));
            }
            field.scrollTop = prksReminderScrollAfter(field, before, changes, top);
            prksPrivateNotesSetStatus(live, 'notes.reminders.updated');
            ctx.setTimer('remindersUpdatedStatus', setTimeout(function () {
                if (prksPrivateNotesShownStatus(live) === 'notes.reminders.updated') prksPrivateNotesSetStatus(live, '');
            }, 4000));
        },
    });
}
window.prksTakeNewerReminders = prksTakeNewerReminders;

/** Returns true while this pane shows the Work and its field may still take the server note. */
function prksAdoptWorkPrivateNoteAfterDiscard(ctx, id, text, dueKey) {
    const family = PRKS_PRIVATE_NOTE_FAMILIES.work;
    const work = ctx && ctx.getEntity ? ctx.getEntity('work') : null;
    if (!work || String(work.id) !== id || !ctx.ui) return false;
    if (!prksRetireCleanPrivateNote(family, ctx, id, text)) return false;
    prksAdoptServerWorkNote(ctx, id, 'work-private-note', text, {
        accept: function () { return prksPendingWorkNoteRows(id, 'work-private-note').length === 0; },
        applied: function () {
            prksWorkPrivateDiscardsDue.delete(dueKey);
            prksRepaintCleanPrivateNotes(family, ctx, id);
            prksWatchWorkPrivateDiscards();
        },
    });
    return true;
}

/*
 * Browser-local recovery of Reminders text, Work (#474) and Folder (#534), on
 * the shared note adapter (`work-note-recovery.js`) and the
 * `prksEditorRecovery` runtime the Research Notes editor uses: one recovery
 * lineage per Reminders session, written on every edit, before the 850 ms
 * save debounce ends.
 *
 * A Reminders session is the TabContext's one session slot of its family;
 * leaving the entity replaces it with a carried copy. The lineage follows the
 * text: a replaced session that still holds unsaved text keeps its writer (in
 * its family's `sessions`) until a carried session for the same pane and
 * entity inherits it (`recoveryHeir`), and a save the replaced session
 * started still reports to the session that now holds the writer. A clean
 * replaced session gives its lineage back.
 *
 * Folder Reminders are the Folder's `private_notes` field: their base is the
 * pane's observed Folder field base (value, Folder field revision, source),
 * their queued rows are SET_FOLDER_FIELD rows for that field, and their
 * acknowledgement is matched by op id and exact text. A Folder field revision
 * is never compared with a Work note revision: each kind reads its own.
 */
const PRKS_PRIVATE_RECOVERY_KIND = 'work-private-note';
const PRKS_FOLDER_PRIVATE_RECOVERY_KIND = 'folder-private-note';
const PRKS_PRIVATE_NOTES_RESTORED_STATUS = 'notes.reminders.restored';
/* Per family: the sessions that left their pane's slot still holding a lineage, and the adapter. */
const prksPrivateRecoveryState = {
    work: { sessions: new Set(), adapter: null },
    folder: { sessions: new Set(), adapter: null },
};
const prksWorkPrivateRecoverySessions = prksPrivateRecoveryState.work.sessions;

function prksWorkPrivateNoteSessionKey(tabId, workId) {
    return prksPrivateNoteSessionKey(PRKS_PRIVATE_NOTE_FAMILIES.work, tabId, workId);
}

/* The family's Reminders kind: what differs between a Work and a Folder note. */
function prksPrivateRecoveryKind(family) {
    if (family.entityType === 'work') {
        return {
            kind: PRKS_PRIVATE_RECOVERY_KIND,
            operation: 'SET_WORK_PRIVATE_NOTE',
            bodyField: 'private_notes',
            revisionField: 'private_note_revision',
            reportSlot: 'privateNotesRecovery',
            publish: function (ctx) {
                if (typeof window.prksVueUpdateWorkPrivateNotesRecovery === 'function') window.prksVueUpdateWorkPrivateNotesRecovery(ctx);
            },
        };
    }
    return {
        kind: PRKS_FOLDER_PRIVATE_RECOVERY_KIND,
        operation: 'SET_FOLDER_FIELD',
        entityType: 'folder',
        reportSlot: 'folderPrivateNotesRecovery',
        idOf: function (entry) { return entry ? entry.folderId : undefined; },
        observed: function (owner) {
            return typeof prksFolderNoteObserved === 'function' ? prksFolderNoteObserved(owner) : null;
        },
        /* The session's pinned base (#534): another pane's acknowledgement may
         * have moved the pane's observed one past the text being typed. */
        editBase: function (_owner, entry) {
            const pin = entry ? entry.editBase : null;
            if (!pin || typeof pin.value !== 'string' || !Number.isSafeInteger(pin.revision)) return null;
            return { value: pin.value, revision: pin.revision, source: pin.source || 'server' };
        },
        ack: function (event) {
            const ack = typeof prksFolderPrivateNoteAck === 'function' ? prksFolderPrivateNoteAck(event) : null;
            return ack ? { opId: ack.opId, entityId: ack.folderId, text: ack.text, stored: ack.stored, revision: ack.revision } : null;
        },
        queueRows: function (rows, id) {
            if (typeof prksFolderPrivateNoteOperations !== 'function') return null;
            return prksFolderPrivateNoteOperations(rows, String(id)).map(function (row) {
                return { opId: row.op_id, text: row.payload && typeof row.payload.value === 'string' ? row.payload.value : '' };
            });
        },
        readRows: function () {
            return typeof prksReadPendingFolderNotesSnapshot === 'function' ? prksReadPendingFolderNotesSnapshot() : Promise.resolve(null);
        },
        refreshRows: function () {
            return typeof prksRefreshPendingFolderNotes === 'function' ? prksRefreshPendingFolderNotes() : null;
        },
        verifyBase: function (id, base) {
            return typeof prksVerifyFolderNoteBase === 'function' ? prksVerifyFolderNoteBase(id, base) : false;
        },
        unchanged: function (result) { return !!result && result.code === 'unchanged'; },
        /* The server keeps the field trimmed: that is what a base holds. */
        stored: prksCanonicalFolderNote,
        publish: function (ctx) {
            if (typeof window.prksVueUpdateFolderPrivateNotesRecovery === 'function') window.prksVueUpdateFolderPrivateNotesRecovery(ctx);
        },
    };
}

/* The family's Reminders adapter, or null where the shared recovery module is not loaded. */
function prksPrivateNotesRecovery(family) {
    const state = family ? prksPrivateRecoveryState[family.entityType] : null;
    if (!state) return null;
    if (state.adapter) return state.adapter;
    if (typeof window.prksCreateWorkNoteRecovery !== 'function') return null;
    state.adapter = window.prksCreateWorkNoteRecovery(Object.assign(prksPrivateRecoveryKind(family), {
        entries: function () { return prksPrivateRecoveryEntries(family); },
        key: function (ctx, id) { return prksPrivateNoteSessionKey(family, ctx && ctx.tabId, id); },
        entry: function (ctx, id) { return prksPrivateRecoveryEntry(family, ctx, id); },
        text: function (session) { return String(session.text == null ? '' : session.text); },
        hasSession: function (ctx, id) { return prksPrivateRecoveryHasSession(family, ctx, id); },
        paintable: function (owner, id, generation) { return prksPrivateNotesMayPaint(family, owner, id, generation); },
        target: function (ctx, id) { return prksPrivateNotesRecoveryTarget(family, ctx, id); },
        shown: function (editor) { return String(editor.textarea.value); },
        install: function (api, ctx, id, writer, restore, base) {
            return prksPrivateRecoveryInstall(family, api, ctx, id, writer, restore, base);
        },
        takeOver: function (api, ctx, id, _editor, writer, restore, base) {
            prksPrivateRecoveryInstall(family, api, ctx, id, writer, restore, base);
        },
        replace: function (ctx, id, editor, text) { return prksPrivateRecoveryReplaceText(family, ctx, id, editor, text); },
        owners: function (fn) {
            if (typeof prksForEachLiveTabContext !== 'function') return;
            prksForEachLiveTabContext(function (ctx) {
                const editor = ctx && ctx.getResource ? ctx.getResource('privateNotesEditor') : null;
                if (editor && editor.entityType === family.entityType) fn(ctx, editor.entityId);
            });
        },
        forget: function (session) { prksPrivateRecoveryDrop(family, session); },
        acknowledged: function (session, writer) {
            /* A replaced or closed pane's session whose text is now saved gives its lineage back. */
            if (prksPrivateRecoveryIsCurrent(family, session)) return;
            let clean = false;
            try { clean = writer.state() === 'clean'; } catch (_e) { /* best-effort */ }
            if (clean) prksPrivateRecoveryDrop(family, session);
        },
    }));
    return state.adapter;
}

function prksWorkPrivateNotesRecovery() {
    return prksPrivateNotesRecovery(PRKS_PRIVATE_NOTE_FAMILIES.work);
}

function prksPrivateRecoveryEntries(family) {
    const out = new Set(prksPrivateRecoveryState[family.entityType].sessions);
    if (typeof prksForEachLiveTabContext === 'function') {
        prksForEachLiveTabContext(function (ctx) {
            const session = ctx && ctx.ui ? ctx.ui[family.sessionSlot] : null;
            if (session && session.key) out.add(session);
        });
    }
    return out;
}

/* Whether this session is still its pane's current Reminders slot. */
function prksPrivateRecoveryIsCurrent(family, session) {
    let current = false;
    if (!session || typeof prksForEachLiveTabContext !== 'function') return false;
    prksForEachLiveTabContext(function (ctx) {
        if (ctx && ctx.ui && ctx.ui[family.sessionSlot] === session) current = true;
    });
    return current;
}

/* This pane's Reminders session for the entity: its current slot, else a replaced one still holding a lineage. */
function prksPrivateRecoveryEntry(family, ctx, id) {
    const session = ctx && ctx.ui ? ctx.ui[family.sessionSlot] : null;
    if (session && String(session.entityId) === String(id) && String(session.ownerTabId) === String(ctx.tabId)) return session;
    const key = prksPrivateNoteSessionKey(family, ctx && ctx.tabId, id);
    let found = null;
    prksPrivateRecoveryState[family.entityType].sessions.forEach(function (s) {
        if (s.key === key && s.recovery) found = s;
    });
    return found;
}

/* This pane already has text of its own for the entity (typed, carried or held): a restore only reports. */
function prksPrivateRecoveryHasSession(family, ctx, id) {
    const key = prksPrivateNoteSessionKey(family, ctx && ctx.tabId, id);
    const holds = ctx && ctx.ui ? ctx.ui[family.holdsSlot] : null;
    if (holds && Object.prototype.hasOwnProperty.call(holds, String(id))) return true;
    const own = function (s) {
        return !!(s && s.key === key && (prksPrivateNoteUnsaved(s) || s.recovery));
    };
    if (own(ctx && ctx.ui ? ctx.ui[family.sessionSlot] : null)) return true;
    return Array.from(prksPrivateRecoveryState[family.entityType].sessions).some(own);
}

function prksPrivateNotesMayPaint(family, owner, id, generation) {
    if (!owner || owner.destroyed) return false;
    if (typeof owner.isCurrent === 'function' && !owner.isCurrent(generation)) return false;
    const live = owner.getEntity ? owner.getEntity(family.entityType) : null;
    return !!(live && String(live.id) === String(id || ''));
}

/* The installed Reminders field of this pane for the entity, or null. */
function prksPrivateNotesRecoveryTarget(family, ctx, id) {
    const editor = ctx && typeof ctx.getResource === 'function' ? ctx.getResource('privateNotesEditor') : null;
    if (!editor || editor.entityType !== family.entityType || editor.entityId !== String(id)) return null;
    if (!editor.textarea || !editor.textarea.isConnected || !prksPrivateNotesOwnerCurrent(editor)) return null;
    return editor;
}

/* The session that holds the lineage this session's text belongs to. */
function prksPrivateRecoveryHolder(session) {
    let s = session;
    for (let i = 0; s && !s.recovery && s.recoveryHeir && i < 32; i++) s = s.recoveryHeir;
    return s;
}

function prksPrivateRecoveryEdit(family, ctx, session) {
    const adapter = prksPrivateNotesRecovery(family);
    if (!adapter || !session) return;
    session.recoveryRestored = false;
    adapter.edit(ctx, session);
    if (session.recovery) prksPrivateRecoveryState[family.entityType].sessions.add(session);
}

function prksPrivateRecoveryBeforeSave(family, session) {
    const adapter = prksPrivateNotesRecovery(family);
    const holder = prksPrivateRecoveryHolder(session);
    if (!adapter || !holder || !holder.recovery) return;
    adapter.flush(holder);
    adapter.pipeline(holder, { state: 'saving' });
}

function prksPrivateRecoveryQueued(family, session, opId, generation, text, base) {
    const adapter = prksPrivateNotesRecovery(family);
    const holder = prksPrivateRecoveryHolder(session);
    if (adapter && holder) adapter.queued(holder, opId, generation, text, base);
}

function prksPrivateRecoverySettled(family, ctx, id, session, result, generation, text) {
    const adapter = prksPrivateNotesRecovery(family);
    const holder = prksPrivateRecoveryHolder(session);
    if (adapter && holder) adapter.settled(ctx, id, holder, result, { generation: generation, text: text });
}

/* The session leaves its pane's slot: unsaved text keeps its lineage for the carried copy. */
function prksPrivateRecoveryLeave(family, session) {
    if (!session || !session.recovery) return;
    if (prksPrivateNoteUnsaved(session) || session.recoveryQueued) {
        prksPrivateRecoveryState[family.entityType].sessions.add(session);
        return;
    }
    prksPrivateRecoveryDrop(family, session);
}

/* A carried session continues the lineage its pane left behind for this entity. */
function prksPrivateRecoveryInherit(family, session) {
    const sessions = prksPrivateRecoveryState[family.entityType].sessions;
    let from = null;
    sessions.forEach(function (s) {
        if (s !== session && s.key === session.key && s.recovery && prksPrivateNoteUnsaved(s)) from = s;
    });
    if (!from) return;
    ['recovery', 'recoveryBase', 'recoveryQueued', 'recoveryPipeline', 'recoveryPipelineStored',
        'recoveryConflictOpId', 'recoveryUnprotectedCode'].forEach(function (field) {
        session[field] = from[field];
        from[field] = field === 'recoveryPipelineStored' ? false : null;
    });
    /* Generations continue the lineage, so the writer keeps accepting edits.
     * Only an edit past the inherited generation is new to this session. */
    window.prksNoteSave.continueEdits(session, from.editGeneration);
    session.inheritedGeneration = session.editGeneration;
    from.recoveryHeir = session;
    sessions.delete(from);
    sessions.add(session);
}

/* The session is done with its text: finish the last write and give the lineage back. */
function prksPrivateRecoveryDrop(family, session) {
    if (!session) return;
    prksPrivateRecoveryState[family.entityType].sessions.delete(session);
    const adapter = prksPrivateNotesRecovery(family);
    if (adapter && session.recovery) adapter.release(session);
}

function prksWorkPrivateRecoveryDrop(session) {
    prksPrivateRecoveryDrop(PRKS_PRIVATE_NOTE_FAMILIES.work, session);
}

/** A restore (on mount or from Review): this pane's session continues the recovered lineage. */
function prksPrivateRecoveryInstall(family, api, ctx, id, writer, restore, base) {
    const adapter = prksPrivateNotesRecovery(family);
    const session = prksEnsurePrivateNoteSession(family, ctx, id, restore.body);
    if (!adapter || !session) {
        void writer.release().catch(function () {});
        return null;
    }
    if (session.recovery && session.recovery !== writer) adapter.release(session);
    /* A session that already saved here numbers past its earlier saves. Reminders
     * have no blocked state: a save behind its own sent predecessor waits for it
     * through the scope_busy retry, then saves on its acknowledgement. */
    window.prksNoteSave.restoreNote(session, restore.body,
        Math.max(restore.record.generation, session.latestSaveEditGeneration + 1), 'drafting');
    /* An inherited lineage can already number past the record; the writer MUST
     * hold the generation the save will acknowledge. */
    const generation = session.editGeneration;
    session.dirty = true;
    session.retired = false;
    session.updatedAt = Date.now();
    session.recovery = writer;
    session.recoveryBase = base;
    if (family.pin) {
        /* The restored text was typed on the verified base, and saves on it. */
        session.editBase = base && typeof base.value === 'string' && Number.isSafeInteger(base.revision)
            ? { value: base.value, revision: base.revision, source: base.source || 'server', start: base.value }
            : { value: null, revision: null, source: 'unknown', start: null };
    }
    session.recoveryRestored = true;
    session.recoveryPipeline = restore.record.pipeline;
    session.recoveryPipelineStored = true;
    session.recoveryQueued = restore.predecessor
        /* #475 provenance after reload: the queued predecessor's exact text. */
        ? { opId: restore.predecessor.opId, generation: 0, text: restore.predecessor.text }
        : null;
    if (family.tracksOwnQueued) {
        session.ownQueued = restore.predecessor
            ? { opId: restore.predecessor.opId, generation: 0, text: restore.predecessor.text } : null;
        /* The lineage's own queued row, by exact op id and text, is this pane's to replace. */
        const ownRows = prksFolderOwnRows(ctx);
        if (restore.predecessor) {
            ownRows[String(id)] = { opId: restore.predecessor.opId, text: restore.predecessor.text };
        } else if (ownRows[String(id)]) {
            delete ownRows[String(id)];
        }
    }
    writer.setBase(adapter.draftBase(api, base));
    if (generation !== restore.record.generation) writer.edit(generation, restore.body);
    adapter.pipeline(session, { state: 'drafting' });
    prksPrivateRecoveryState[family.entityType].sessions.add(session);
    prksPrivateNotesShowRestored(family, ctx, id, session);
    return session;
}

/* Paints restored text into the pane's field, says so, and sends it through the ordinary save. */
function prksPrivateNotesShowRestored(family, ctx, id, session) {
    const editor = prksPrivateNotesRecoveryTarget(family, ctx, id);
    session.statusKey = PRKS_PRIVATE_NOTES_RESTORED_STATUS;
    if (editor) {
        editor.textarea.value = session.text;
        editor.dirty = true;
        prksPrivateNotesSetStatus(editor, PRKS_PRIVATE_NOTES_RESTORED_STATUS);
        ctx.clearTimer(editor.timerKey);
        prksPrivateNotesArmSave(editor);
        return;
    }
    /* No field installed (another pane has the right panel): save from the session. */
    const saver = prksPrivateNoteSessionSaver(family, ctx, id);
    if (saver) void prksEnqueuePrivateNoteSave(family, saver);
}

/** Review chose `text` for this field: it saves through the ordinary path as this pane's edit. */
function prksPrivateRecoveryReplaceText(family, ctx, id, editor, text) {
    editor.textarea.value = text;
    ctx.clearTimer(editor.timerKey);
    prksPrivateNotesNoteEdit(editor);
    const session = ctx.ui ? ctx.ui[family.sessionSlot] : null;
    return prksPrivateRecoveryHolder(session) || null;
}

const PRKS_PRIVATE_RECOVERY_UNAVAILABLE = { ok: false, code: 'unavailable' };

/* The pane bridges Review and the notice use, one set per family. */
function prksPrivateRecoveryBridges(family, names) {
    const adapter = function () { return prksPrivateNotesRecovery(family); };
    window[names.restoreOnMount] = function (ctx, entity, options) {
        const a = adapter();
        return a ? a.restore(ctx, entity, options) : Promise.resolve(null);
    };
    window[names.view] = function (ctx) {
        const a = adapter();
        return a ? a.view(ctx) : null;
    };
    window[names.details] = function (ctx, id) {
        const a = adapter();
        return a ? a.details(ctx, id) : Promise.resolve(null);
    };
    window[names.restore] = function (ctx, id, token, expect) {
        const a = adapter();
        return a ? a.restoreReviewed(ctx, id, token, expect) : Promise.resolve(PRKS_PRIVATE_RECOVERY_UNAVAILABLE);
    };
    window[names.replace] = function (ctx, id, token, expect, text, shown) {
        const a = adapter();
        return a ? a.replace(ctx, id, token, expect, text, shown) : Promise.resolve(PRKS_PRIVATE_RECOVERY_UNAVAILABLE);
    };
    window[names.discard] = function (ctx, id, token, expect) {
        const a = adapter();
        return a ? a.discard(ctx, id, token, expect) : Promise.resolve(PRKS_PRIVATE_RECOVERY_UNAVAILABLE);
    };
    window[names.refresh] = function (ctx, id) {
        const a = adapter();
        return a ? a.refresh(ctx, id) : Promise.resolve(null);
    };
    window[names.restoreMsForTest] = function (ms) {
        const a = adapter();
        if (a) a.setRestoreMsForTest(ms);
    };
}

prksPrivateRecoveryBridges(PRKS_PRIVATE_NOTE_FAMILIES.work, {
    restoreOnMount: 'prksRestoreWorkPrivateNoteRecovery',
    view: 'prksWorkPrivateNotesRecoveryView',
    details: 'prksWorkPrivateNotesRecoveryDetails',
    restore: 'prksWorkPrivateNotesRecoveryRestore',
    replace: 'prksWorkPrivateNotesRecoveryReplace',
    discard: 'prksWorkPrivateNotesRecoveryDiscard',
    refresh: 'prksRefreshWorkPrivateNotesRecovery',
    restoreMsForTest: 'prksSetWorkPrivateRecoveryRestoreMsForTest',
});
prksPrivateRecoveryBridges(PRKS_PRIVATE_NOTE_FAMILIES.folder, {
    restoreOnMount: 'prksRestoreFolderPrivateNoteRecovery',
    view: 'prksFolderPrivateNotesRecoveryView',
    details: 'prksFolderPrivateNotesRecoveryDetails',
    restore: 'prksFolderPrivateNotesRecoveryRestore',
    replace: 'prksFolderPrivateNotesRecoveryReplace',
    discard: 'prksFolderPrivateNotesRecoveryDiscard',
    refresh: 'prksRefreshFolderPrivateNotesRecovery',
    restoreMsForTest: 'prksSetFolderPrivateRecoveryRestoreMsForTest',
});
/**
 * Private notes liveness: the owner generation and entity still match, and
 * this exact editor is the installed `privateNotesEditor` slot. A
 * same-generation replacement fails the identity check.
 */
function prksPrivateNotesOwnerCurrent(editor) {
    if (!editor || !editor.ctx || !editor.ctx.isCurrent(editor.generation)) return false;
    const live = editor.ctx.getEntity ? editor.ctx.getEntity(editor.entityType) : null;
    if (!live || String(live.id) !== editor.entityId) return false;
    return typeof editor.ctx.getResource === 'function' &&
        editor.ctx.getResource('privateNotesEditor') === editor;
}

/* Status is a message key, so state checks hold across a language change and `data-i18n` repaints it. */
function prksPrivateNotesSetStatus(editor, key) {
    const family = editor ? prksPrivateNoteFamily(editor.entityType) : null;
    if (family && editor.ctx && editor.ctx.ui) {
        const session = editor.ctx.ui[family.sessionSlot];
        if (session && String(session.entityId) === String(editor.entityId)) session.statusKey = key;
    }
    if (!editor || !editor.statusEl || !prksRightPanelOwnedBy(editor.ctx, editor.statusEl)) return;
    prksPrivateNotesPaintStatus(editor.statusEl, key);
}

function prksPrivateNotesPaintStatus(statusEl, key) {
    if (key) statusEl.dataset.i18n = key;
    else delete statusEl.dataset.i18n;
    statusEl.textContent = key ? prksI18n.t(key) : '';
}

function prksPrivateNotesShownStatus(editor) {
    return (editor && editor.statusEl && editor.statusEl.dataset.i18n) || '';
}

function prksPrivateNoteLatestSaveToken(editor) {
    const family = editor ? prksPrivateNoteFamily(editor.entityType) : null;
    if (!family || !editor.ctx || !editor.ctx.ui) return 0;
    const session = editor.ctx.ui[family.sessionSlot];
    if (session && String(session.entityId) === String(editor.entityId) &&
        String(session.ownerTabId) === String(editor.ctx.tabId) &&
        String(session.ownerGeneration) === String(editor.generation)) {
        return session.latestSaveToken;
    }
    return 0;
}

function prksPrivateNotesStatusForResult(code, family) {
    if (code === 'saved' || code === 'queued' || code === 'unchanged') return 'notes.reminders.saved';
    if (code === 'scope_busy' || code === 'conflict') return 'notes.reminders.busy';
    if (code === 'stale_handoff') return 'notes.reminders.staleHandoff';
    if (code === 'unknown_base') {
        return (family || PRKS_PRIVATE_NOTE_FAMILIES.work).unknownBaseStatusKey;
    }
    if (code === 'too-long') return 'notes.reminders.tooLong';
    if (code === 'changed_elsewhere') return 'notes.reminders.changedElsewhere';
    if (code === 'unavailable') return 'notes.reminders.unavailable';
    return 'notes.reminders.failed';
}

const PRKS_PRIVATE_NOTES_CONFLICT_STATUS = 'notes.reminders.conflict';
const PRKS_PRIVATE_NOTES_REFUSED_STATUS = 'notes.reminders.refused';

/**
 * Status for text the server refused (#1582, as #609 for Research Notes):
 * the field shows the body of a Reminders row the sync runtime parked as
 * `conflict`, and no newer edit is drafting or saving. Null otherwise.
 */
function prksPrivateNotesRefusedStatus(family, editor, rows) {
    const session = editor.ctx.ui ? editor.ctx.ui[family.sessionSlot] : null;
    if (!session || String(session.entityId) !== editor.entityId || session.promise ||
        session.state === 'drafting' || session.state === 'saving') return null;
    if (!editor.textarea || !editor.textarea.isConnected) return null;
    const shown = editor.textarea.value;
    const refused = (rows || []).find(function (row) {
        return row && row.status === 'conflict' && family.rowText(row) === shown;
    });
    if (!refused) return null;
    const code = refused.server_result && refused.server_result.code;
    return !code || code === 'REVISION_CONFLICT' || code === 'FUTURE_REVISION'
        ? PRKS_PRIVATE_NOTES_CONFLICT_STATUS
        : PRKS_PRIVATE_NOTES_REFUSED_STATUS;
}

function prksPrivateNotesShowsRefusal(editor) {
    const key = prksPrivateNotesShownStatus(editor);
    return key === PRKS_PRIVATE_NOTES_CONFLICT_STATUS || key === PRKS_PRIVATE_NOTES_REFUSED_STATUS;
}

/**
 * The sync runtime parks a refused row and emits a bare change event, and a
 * save can settle as "Saved" after its row was refused. Only an entity that
 * had a Reminders row at the last queue read can have one refused, so other
 * checks cost no queue read.
 */
async function prksCheckPrivateNotesRefused(editor) {
    const family = prksPrivateNoteFamily(editor.entityType);
    if (!family || !prksPrivateNotesOwnerCurrent(editor)) return;
    if (!family.queuedRows(editor.entityId).length && !prksPrivateNotesShowsRefusal(editor)) return;
    /* Fail-closed: an unreadable queue proves nothing, so the status stays as it is. */
    const rows = await family.readRows(editor.entityId);
    if (!rows || !prksPrivateNotesOwnerCurrent(editor)) return;
    const key = prksPrivateNotesRefusedStatus(family, editor, rows);
    if (key) {
        editor.ctx.clearTimer('privateNotesStatus');
        prksPrivateNotesSetStatus(editor, key);
        return;
    }
    /* The refused row is gone (Diagnostics discarded it): its warning goes too. */
    if (prksPrivateNotesShowsRefusal(editor)) prksPrivateNotesSetStatus(editor, '');
}

/**
 * A park/flush may still be syncing when the remounted Reminders field is
 * edited again. `saveWorkNote` correctly refuses to coalesce a sent row
 * (`scope_busy`). Keep the draft dirty and retry once that in-flight note
 * settles — otherwise the later text is stranded in the draft map while the
 * server keeps the earlier body.
 */
function prksPrivateNotesRetryTarget(editor) {
    if (!editor || !editor.ctx || typeof editor.ctx.getResource !== 'function') return null;
    const live = editor.ctx.getResource('privateNotesEditor');
    if (!live) {
        /* Warm park disposed the editor; the draft is still on the pane's
         * session and is retried from there while this generation holds. */
        const family = prksPrivateNoteFamily(editor.entityType);
        if (!family) return null;
        if (String(editor.generation) !== String(editor.ctx.generation)) return null;
        return prksPrivateNoteSessionSaver(family, editor.ctx, editor.entityId);
    }
    if (live.ctx !== editor.ctx) return null;
    if (String(live.entityType) !== String(editor.entityType)) return null;
    if (String(live.entityId) !== String(editor.entityId)) return null;
    if (String(live.generation) !== String(editor.generation)) return null;
    if (!prksPrivateNotesOwnerCurrent(live)) return null;
    return live;
}

/**
 * A paint-less save target for the owner's current Reminders session when no
 * editor is installed (warm park or a focus switch disposed it). It never
 * matches the installed slot, so its saves do not paint.
 */
function prksPrivateNoteSessionSaver(family, ctx, id) {
    if (!family || !ctx || ctx.destroyed || !ctx.ui || typeof ctx.isCurrent !== 'function') return null;
    if (!ctx.isCurrent(ctx.generation)) return null;
    const entity = ctx.getEntity ? ctx.getEntity(family.entityType) : null;
    if (!entity || String(entity.id) !== String(id)) return null;
    const session = ctx.ui[family.sessionSlot];
    if (!prksPrivateNoteSessionCurrent(family, session, ctx, entity.id)) return null;
    const entityId = String(entity.id);
    return {
        key: prksPrivateNotesEditorKey(family.entityType, entityId, ctx),
        entityType: family.entityType,
        entityId: entityId,
        ctx: ctx,
        generation: ctx.generation,
        textarea: null,
        statusEl: null,
        dirty: !!session.dirty,
    };
}

function prksWorkPrivateNoteSessionSaver(ctx, workId) {
    return prksPrivateNoteSessionSaver(PRKS_PRIVATE_NOTE_FAMILIES.work, ctx, workId);
}

function prksPrivateNotesRetryStillDirty(live) {
    if (!live) return false;
    if (live.dirty) return true;
    const family = prksPrivateNoteFamily(live.entityType);
    if (!family || !live.ctx || !live.ctx.ui) return false;
    const session = live.ctx.ui[family.sessionSlot];
    if (!prksPrivateNoteSessionCurrent(family, session, live.ctx, live.entityId) || !session.dirty) return false;
    live.dirty = true;
    return true;
}

// ctx -> Map(timerKey -> stop) so a reschedule from a fresh session saver
// still stops the previous retry listener for the same note.
const prksPrivateNoteBusyRetryStops = new WeakMap();

/* Behind another pane's or tab's row (`foreign`), waiting backs off from 2 s to 30 s;
 * that row's acknowledgement, which this tab may never hear, is otherwise the cue. */
const PRKS_PRIVATE_NOTE_BUSY_RETRY_MS = 400;
const PRKS_PRIVATE_NOTE_FOREIGN_RETRY_MS = [2000, 4000, 8000, 16000, 30000];

function prksSchedulePrivateNoteBusyRetry(editor, token, delayMs) {
    if (!editor || !editor.ctx || editor.ctx.destroyed) return;
    const delay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : PRKS_PRIVATE_NOTE_BUSY_RETRY_MS;
    const timerKey = 'privateNotesBusyRetry:' + editor.key;
    editor.ctx.clearTimer(timerKey);
    let retryStops = prksPrivateNoteBusyRetryStops.get(editor.ctx);
    if (!retryStops) {
        retryStops = new Map();
        prksPrivateNoteBusyRetryStops.set(editor.ctx, retryStops);
    }
    const previousStop = retryStops.get(timerKey);
    if (previousStop) previousStop();
    if (editor._prksBusyRetryStop) {
        try { editor._prksBusyRetryStop(); } catch (_e) { /* ignore */ }
        editor._prksBusyRetryStop = null;
    }
    const tryAgain = function () {
        const liveEditor = prksPrivateNotesRetryTarget(editor);
        if (!liveEditor) return;
        if (token !== prksPrivateNoteLatestSaveToken(liveEditor)) return;
        if (!prksPrivateNotesRetryStillDirty(liveEditor)) return;
        void prksEnqueuePrivateNotesSave(liveEditor);
    };
    // The retry listener is owner-scoped: the timer, the sync event, the editor
    // disposer and cold route/destroy (registerCleanup) all stop it, whichever
    // comes first, so a disposed or synthetic editor never leaks it.
    let stopRetry = function () {};
    if (typeof prksSync !== 'undefined' && prksSync && typeof prksSync.subscribe === 'function') {
        let stopSync = null;
        let unregisterCleanup = null;
        stopRetry = function () {
            const stop = stopSync;
            const unregister = unregisterCleanup;
            stopSync = null;
            unregisterCleanup = null;
            if (editor._prksBusyRetryStop === stopRetry) editor._prksBusyRetryStop = null;
            if (retryStops.get(timerKey) === stopRetry) retryStops.delete(timerKey);
            if (unregister) unregister();
            if (stop) {
                try { stop(); } catch (_e) { /* ignore */ }
            }
        };
        stopSync = prksSync.subscribe(function () {
            const liveEditor = prksPrivateNotesRetryTarget(editor);
            const stillDue = !!liveEditor && token === prksPrivateNoteLatestSaveToken(liveEditor) &&
                prksPrivateNotesRetryStillDirty(liveEditor);
            stopRetry();
            if (stillDue) tryAgain();
        });
        unregisterCleanup = editor.ctx.registerCleanup(stopRetry);
        retryStops.set(timerKey, stopRetry);
        editor._prksBusyRetryStop = stopRetry;
    }
    const timer = window.setTimeout(function () {
        if (editor.ctx.timers && editor.ctx.timers.get(timerKey) === timer) {
            editor.ctx.clearTimer(timerKey);
        }
        stopRetry();
        tryAgain();
    }, delay);
    editor.ctx.setTimer(timerKey, timer);
}

/**
 * The Work Reminders durable save for one session: the base comes from the
 * pane's observed Work notes, loaded once when missing. Resolves to the
 * save's `{code, opId}` and the base it was measured against.
 */
async function prksSaveWorkPrivateNoteForSession(editor, entityId, content) {
    if (typeof prksEnsureWorkNotesBase === 'function' &&
        typeof prksWorkNoteObserved === 'function' &&
        !prksWorkNoteObserved(editor.ctx, 'work-private-note')) {
        const work = editor.ctx && editor.ctx.getEntity ? editor.ctx.getEntity('work') : null;
        await prksEnsureWorkNotesBase(
            editor.ctx,
            (editor.ctx.getResource && editor.ctx.getResource('workNotesCanonical')) || work
        );
    }
    const observed = typeof prksWorkNoteObserved === 'function'
        ? prksWorkNoteObserved(editor.ctx, 'work-private-note')
        : null;
    if (typeof prksSaveWorkNoteDurably !== 'function') return { result: { code: 'unavailable' }, base: null };
    const session = editor.ctx && editor.ctx.ui ? editor.ctx.ui.workPrivateNoteSession : null;
    const handoff = session && String(session.entityId) === String(entityId)
        ? session.handoffBase : null;
    /* The ACK is keyed by this session's exact queued op ID. It survives a
     * cold-park route replacement in memory, while a foreign write advances
     * the server revision and still triggers an ordinary revision conflict.
     * If the proof is absent (offline, eviction, reload), retain the earlier
     * safe stale-base behavior instead of guessing from a route response. */
    const receipt = handoff && session.settledOpId &&
        typeof prksAcknowledgedWorkPrivateNote === 'function'
        ? prksAcknowledgedWorkPrivateNote(session.settledOpId) : null;
    const acked = receipt && receipt.entityId === String(entityId) &&
        receipt.baseRevision === handoff.revision &&
        Number.isSafeInteger(receipt.revision) &&
        receipt.revision >= handoff.revision &&
        typeof session.handoffText === 'string';
    const source = acked
        ? { value: session.handoffText, revision: receipt.revision }
        : handoff || observed;
    const base = source ? { value: source.value, revision: prksWorkNoteEditRevision(source) } : null;
    /* Cancel the never-sent X row only when ACK proof is unavailable.
     * An acknowledged revert to V is a real edit from X, not a no-op. */
    const options = handoff && !acked && content === handoff.value
        ? { cancelPendingText: session.handoffText } : null;
    return { result: await prksSaveWorkNoteDurably(entityId, 'work-private-note', content, source, options), base: base };
}

/**
 * The Folder Reminders durable save for one session (#534): the
 * `private_notes` field against its Folder field revision. The base is the
 * session's edit base, the one its text was typed on, wherever the pane is
 * now. A session with no base yet takes the pane's observed one while the
 * pane still shows this Folder, and only when it shows the text editing
 * began from; never another Folder's.
 */
async function prksSaveFolderPrivateNoteForSession(editor, entityId, content, session) {
    if (typeof prksSaveFolderPrivateNoteDurably !== 'function') return { result: { code: 'unavailable' }, base: null };
    const ctx = editor.ctx;
    const id = String(entityId);
    const generation = session ? session.editGeneration : 0;
    /* One save at a time per pane and Folder: each names the row the one
     * before it queued as the row it may replace. */
    if (!ctx.ui.folderPrivateNoteSaveChains) ctx.ui.folderPrivateNoteSaveChains = Object.create(null);
    const chains = ctx.ui.folderPrivateNoteSaveChains;
    const prior = chains[id] || null;
    const run = (async function () {
        if (prior) await prior;
        const out = await prksSaveFolderPrivateNoteInOrder(editor, id, content, session);
        const code = out.result && out.result.code;
        if (code === 'queued' || code === 'unchanged') {
            prksFolderOwnRowQueued(ctx, session, id, code === 'queued' ? out.result.opId : null, content, generation);
        }
        return out;
    })();
    const done = run.then(function () {}, function () {});
    chains[id] = done;
    void done.then(function () { if (chains[id] === done) delete chains[id]; });
    return run;
}

function prksFolderSaveDurably(ctx, id, content, base) {
    const own = prksFolderOwnRows(ctx)[id];
    return prksSaveFolderPrivateNoteDurably(id, content, base, { ownOpId: own ? own.opId : null });
}

async function prksSaveFolderPrivateNoteInOrder(editor, entityId, content, session) {
    const ctx = editor.ctx;
    const pin = session && String(session.entityId) === String(entityId) ? session.editBase : null;
    if (pin && Number.isSafeInteger(pin.revision)) {
        const pinned = { value: pin.value, revision: pin.revision };
        return { result: await prksFolderSaveDurably(ctx, entityId, content, pinned), base: pinned };
    }
    let observed = typeof prksFolderNoteObserved === 'function' ? prksFolderNoteObserved(ctx, entityId) : null;
    const live = ctx && ctx.getEntity ? ctx.getEntity('folder') : null;
    if (!observed && live && String(live.id) === String(entityId) && typeof prksEnsureFolderNotesBase === 'function') {
        const canonical = ctx.getResource ? ctx.getResource('folderNotesCanonical') : null;
        const held = canonical && canonical.id === String(entityId) ? canonical : null;
        observed = await prksEnsureFolderNotesBase(ctx, held || live,
            { pendingCreate: !!(held && held.source === 'pending-create') });
    }
    /* No fallback to the stored Folder: its body may be newer than the text
     * this pane shows, and saving against it would replace that newer text. */
    if (pin && observed) {
        /* Resolve on the queue as it is now, not on the rows last painted. */
        await PRKS_PRIVATE_NOTE_FAMILIES.folder.refreshPending();
        let resolved = prksFolderEditBaseFrom(entityId, observed, pin.start);
        /* Text equal to the observed body replaces nothing on it, whatever
         * the field began from (#1582: after this pane's row was refused). */
        if (!Number.isSafeInteger(resolved.revision) && Number.isSafeInteger(observed.revision) &&
            typeof observed.value === 'string' && prksCanonicalFolderNote(content) === prksCanonicalFolderNote(observed.value)) {
            resolved = { value: observed.value, revision: observed.revision, source: observed.source || 'unknown', start: String(content) };
        }
        if (!Number.isSafeInteger(resolved.revision)) {
            return { result: { code: 'changed_elsewhere', opId: null }, base: null };
        }
        /* Re-read: a newer save may have pinned the session meanwhile. */
        if (session.editBase === pin) session.editBase = resolved;
    }
    const base = observed ? { value: observed.value, revision: observed.revision } : null;
    return { result: await prksFolderSaveDurably(ctx, entityId, content, base), base: base };
}

/* A settled local Work save records the body/revision it was measured on.
 * Later cold-park generations may use this provenance without adopting the
 * unrelated revision of a fresh route read. */
function prksRememberSettledWorkPrivateNoteBase(family, session, usedBase) {
    if (family.entityType !== 'work' || !usedBase ||
        typeof usedBase.value !== 'string' ||
        !Number.isSafeInteger(usedBase.revision)) return;
    session.settledBase = { value: usedBase.value, revision: usedBase.revision };
    session.handoffBase = null;
}

function prksEnqueuePrivateNoteSave(family, editor) {
    if (!family || !editor || !editor.ctx || !editor.ctx.ui) return null;
    const entityId = String(editor.entityId);
    let session = editor.ctx.ui[family.sessionSlot];
    if (!prksPrivateNoteSessionCurrent(family, session, editor.ctx, entityId)) {
        session = prksEnsurePrivateNoteSession(
            family,
            editor.ctx,
            entityId,
            editor.textarea ? editor.textarea.value : ''
        );
    }
    if (!session || String(session.entityId) !== entityId ||
        String(session.ownerTabId) !== String(editor.ctx.tabId)) {
        return null;
    }
    const field = editor.textarea && editor.textarea.isConnected ? editor.textarea : null;
    const content = window.prksNoteSave.noteText(field ? field.value : session.text);
    /* The field shows the text that is saved: later checks compare the two exactly. */
    if (field && field.value !== content) {
        const { selectionStart, selectionEnd } = field;
        field.value = content;
        field.setSelectionRange(selectionStart, selectionEnd);
        editor.shownText = content;
    }
    const token = window.prksNoteSave.beginSave(session, content);
    const savedGeneration = session.latestSaveEditGeneration;
    editor.dirty = false;
    session.dirty = false;
    session.retired = false;
    session.updatedAt = Date.now();
    /* A retry behind another pane's row keeps saying it waits, not "Saving…" each time. */
    if (!session.foreignWaits) prksPrivateNotesSetStatus(editor, 'common.status.saving');
    /* The queue never holds a body newer than recovery storage. */
    const beforeSave = prksPrivateNoteRecoveryHook(family, 'beforeSave');
    if (beforeSave) beforeSave(session);
    const queued = prksPrivateNoteRecoveryHook(family, 'queued');
    const settled = prksPrivateNoteRecoveryHook(family, 'settled');
    let usedBase = null;
    /* The durable save wakes sync before this completion settles the UI. */
    const promise = (async function () {
        const out = await family.save(editor, entityId, content, session);
        usedBase = out.base;
        return out.result;
    })();
    session.promise = promise;
    void promise
        .then(async function (result) {
            const code = result && result.code;
            const ok = family.ok(code);
            /* Recorded whether or not a newer save has taken over: a newer body was typed on it. */
            if (ok && result.opId && queued) queued(session, result.opId, savedGeneration, content, usedBase);
            if (ok) {
                const refreshing = family.refreshPending();
                if (refreshing) await refreshing;
            }
            const hasNewerDraft = session.editGeneration > session.latestSaveEditGeneration;
            const outcome = code === 'scope_busy' ? 'retry' : ok ? 'saved' : 'refused';
            if (!window.prksNoteSave.settleSave(session, token, outcome)) return;
            /* A scope_busy retry did not save a new body. Keep the prior
             * carried op ID until the original ACK can prove its revision;
             * clearing it here would restore the first-edit self-conflict. */
            if (ok) session.settledOpId =
                result && typeof result.opId === 'string' ? result.opId : null;
            session.promise = null;
            const foreign = code === 'scope_busy' && result.foreign === true;
            session.foreignWaits = foreign && !hasNewerDraft ? (session.foreignWaits || 0) + 1 : 0;
            if (code === 'scope_busy' && !hasNewerDraft) {
                // Park-flush may still be in flight; keep this body and retry.
                session.dirty = true;
                session.updatedAt = Date.now();
                editor.dirty = true;
                if (settled) settled(editor.ctx, entityId, session, result, savedGeneration, content);
                if (prksPrivateNotesOwnerCurrent(editor)) {
                    const liveEditor = editor.ctx.getResource ? editor.ctx.getResource('privateNotesEditor') : null;
                    if (liveEditor === editor) {
                        prksPrivateNotesSetStatus(editor, prksPrivateNotesStatusForResult(code, family));
                    }
                }
                const waits = PRKS_PRIVATE_NOTE_FOREIGN_RETRY_MS;
                prksSchedulePrivateNoteBusyRetry(editor, token,
                    foreign ? waits[Math.min(session.foreignWaits, waits.length) - 1] : PRKS_PRIVATE_NOTE_BUSY_RETRY_MS);
                return;
            }
            /* A row that needs resolution: the text stays unsaved, and the next
             * edit, blur or leave tries again; a timer would only meet it again. */
            const keepDirty = (code === 'conflict' || code === 'stale_handoff') && !hasNewerDraft;
            session.dirty = hasNewerDraft || keepDirty;
            if (keepDirty) editor.dirty = true;
            session.updatedAt = Date.now();
            if (settled) settled(editor.ctx, entityId, session, result, savedGeneration, content);
            if (ok && !hasNewerDraft) {
                prksRememberSettledWorkPrivateNoteBase(family, session, usedBase);
                prksReconcileSavedPrivateNote(family, editor.ctx, session, entityId, content);
            }
            if (!prksPrivateNotesOwnerCurrent(editor)) return;
            const liveEditor = editor.ctx.getResource ? editor.ctx.getResource('privateNotesEditor') : null;
            if (liveEditor !== editor) return;
            if (hasNewerDraft) {
                prksPrivateNotesSetStatus(editor, 'notes.reminders.drafting');
                return;
            }
            if (!ok) {
                prksPrivateNotesSetStatus(editor, prksPrivateNotesStatusForResult(code, family));
                if (code === 'conflict') void prksCheckPrivateNotesRefused(editor).catch(function () {});
                return;
            }
            prksPrivateNotesShowSaved(editor);
            /* A refusal that arrived while this save settled wins over its result. */
            void prksCheckPrivateNotesRefused(editor).catch(function () {});
        })
        .catch(function () {
            const hasNewerDraft = session.editGeneration > session.latestSaveEditGeneration;
            if (!window.prksNoteSave.settleSave(session, token, 'refused')) return;
            session.foreignWaits = 0;
            session.promise = null;
            session.dirty = hasNewerDraft;
            session.updatedAt = Date.now();
            if (settled) settled(editor.ctx, entityId, session, { code: 'failed' }, savedGeneration, content);
            if (prksPrivateNotesOwnerCurrent(editor)) {
                prksPrivateNotesSetStatus(editor, hasNewerDraft ? 'notes.reminders.drafting' : 'notes.reminders.failed');
            }
        });
    return promise;
}

/* "Saved" is quiet: it goes after a moment. */
function prksPrivateNotesShowSaved(editor) {
    prksPrivateNotesSetStatus(editor, 'notes.reminders.saved');
    const timer = window.setTimeout(function () {
        if (editor.ctx && editor.ctx.timers && editor.ctx.timers.get('privateNotesStatus') === timer) {
            editor.ctx.clearTimer('privateNotesStatus');
        }
        if (prksPrivateNotesShownStatus(editor) === 'notes.reminders.saved') prksPrivateNotesPaintStatus(editor.statusEl, '');
    }, 1800);
    editor.ctx.setTimer('privateNotesStatus', timer);
}

function prksEnqueueWorkPrivateNoteSave(editor) {
    return prksEnqueuePrivateNoteSave(PRKS_PRIVATE_NOTE_FAMILIES.work, editor);
}

function prksEnqueuePrivateNotesSave(editor) {
    if (!editor) return null;
    return prksEnqueuePrivateNoteSave(prksPrivateNoteFamily(editor.entityType), editor);
}

function prksFlushPendingPrivateNotes(ctx) {
    if (!ctx || typeof ctx.getResource !== 'function') return;
    const editor = ctx.getResource('privateNotesEditor');
    if (editor) {
        if (!editor.dirty) return;
        ctx.clearTimer(editor.timerKey);
        void prksEnqueuePrivateNotesSave(editor);
        return;
    }
    /* The draft outlives its editor: warm park and a focus switch dispose
     * the editor, and a scope_busy settlement can leave the session dirty
     * after that. Flush it from the session so closing or leaving this owner
     * does not drop it. The save never paints: no editor is installed for it
     * to own. */
    Object.keys(PRKS_PRIVATE_NOTE_FAMILIES).forEach(function (name) {
        const family = PRKS_PRIVATE_NOTE_FAMILIES[name];
        const session = ctx.ui ? ctx.ui[family.sessionSlot] : null;
        const entity = ctx.getEntity ? ctx.getEntity(family.entityType) : null;
        if (!entity || !session || !session.dirty || session.promise) return;
        const saver = prksPrivateNoteSessionSaver(family, ctx, entity.id);
        if (saver) void prksEnqueuePrivateNoteSave(family, saver);
    });
}

/** Work and Folder private notes are durable SET_* paths. */
if (typeof prksOfflineRuntimeSubscribe === 'function') {
    prksOfflineRuntimeSubscribe(function (state) {
        if (typeof prksForEachLiveTabContext !== 'function') return;
        void state;
        prksForEachLiveTabContext(function (ctx) {
            const editor = ctx && ctx.getResource ? ctx.getResource('privateNotesEditor') : null;
            if (!editor || !editor.textarea) return;
            if (editor.dirty) void prksEnqueuePrivateNotesSave(editor);
        });
    });
}

function prksPrivateNotesEditorKey(entityType, entityId, ctx) {
    return String(entityType) + ':' + String(ctx ? ctx.tabId : '') + ':' +
        String(ctx ? ctx.generation : '') + ':' + String(entityId);
}

/** The field's text is a new edit: record it on the draft and arm the ordinary save. */
function prksPrivateNotesNoteEdit(editor) {
    const ctx = editor.ctx;
    const ta = editor.textarea;
    const family = prksPrivateNoteFamily(editor.entityType);
    const liveSession = prksEnsurePrivateNoteSession(family, ctx, editor.entityId, ta.value);
    const start = typeof editor.shownText === 'string' ? editor.shownText : null;
    editor.shownText = String(ta.value);
    if (liveSession) {
        /* A clean session's first edit is typed on what the field showed. */
        const pin = family.pin && !prksPrivateNoteUnsaved(liveSession) ? family.pin : null;
        window.prksNoteSave.editNote(liveSession, String(ta.value));
        liveSession.retired = false;
        liveSession.dirty = true;
        liveSession.updatedAt = Date.now();
        if (pin) pin(ctx, liveSession, start);
        /* Every generation reaches recovery storage before the save debounce ends (#474). */
        const edit = prksPrivateNoteRecoveryHook(family, 'edit');
        if (edit) edit(ctx, liveSession);
    }
    editor.dirty = true;
    prksPrivateNotesSetStatus(editor, 'notes.reminders.drafting');
    prksPrivateNotesArmSave(editor);
}

function prksPrivateNotesArmSave(editor) {
    const ctx = editor.ctx;
    const timer = window.setTimeout(function () {
        if (ctx.timers && ctx.timers.get(editor.timerKey) === timer) ctx.clearTimer(editor.timerKey);
        if (editor.dirty) void prksEnqueuePrivateNotesSave(editor);
    }, 850);
    ctx.setTimer(editor.timerKey, timer);
}

/**
 * Binds the Reminders field in the shared right panel as the owner's
 * `privateNotesEditor` session. The session is non-suspendable: warm park
 * disposes it (listeners, debounce, busy retry) and the focused-panel
 * refresh binds a new one from the draft kept on the TabContext. The ticket
 * is captured before the field is touched; a rejected registration binds
 * nothing. The draft and durable save stay on the session and
 * `prksEnqueuePrivateNotesSave`; flushing stays on the leave path.
 */
function prksBindPrivateNotesField(entityType, entityId, ownerCtx) {
    const family = prksPrivateNoteFamily(entityType);
    if (!family) return;
    const idSuffix = `${entityType}-${entityId}`;
    const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (!ctx || !prksRightPanelOwnedBy(ctx)) return;
    const ticket = typeof ctx.resourceTicket === 'function' ? ctx.resourceTicket() : null;
    if (!ctx.resourceRegistry || !ctx.resourceRegistry.accepts(ticket)) return;
    const panel = document.getElementById('panel-content');
    const ta = panel && panel.querySelector(`#prks-private-notes-${idSuffix}`);
    if (!ta || ta.dataset.prksNotesBound === '1') return;
    const statusEl = panel.querySelector(`#prks-private-notes-status-${idSuffix}`);
    const editorKey = prksPrivateNotesEditorKey(entityType, entityId, ctx);
    const shownEntity = function () {
        const live = ctx.getEntity && ctx.getEntity(family.entityType);
        return live && String(live.id) === String(entityId) ? live : null;
    };
    const entity = shownEntity();
    const painted = prksPrivateNoteText(family, ctx, entityId, entity && entity.private_notes);
    const session = prksEnsurePrivateNoteSession(family, ctx, entityId, painted);
    ta.value = session && !session.retired ? session.text : painted;
    const editor = {
        key: editorKey,
        entityType: family.entityType,
        entityId: String(entityId),
        ctx: ctx,
        generation: ctx.generation,
        textarea: ta,
        statusEl: statusEl,
        timerKey: 'privateNotesDebounce:' + editorKey,
        dirty: !!(session && (session.state === 'drafting' || session.dirty)),
        /* What the field shows, so an edit knows the text it began from. */
        shownText: String(ta.value),
    };
    const schedule = function () {
        prksPrivateNotesNoteEdit(editor);
    };
    const blur = function () {
        if (!editor.dirty) return;
        ctx.clearTimer(editor.timerKey);
        void prksEnqueuePrivateNotesSave(editor);
    };
    let stopRefusedCheck = null;
    const attached = ctx.registerResource(ticket, {
        kind: 'privateNotesEditor',
        value: editor,
        suspendable: false,
        dispose: function () {
            ctx.clearTimer(editor.timerKey);
            ctx.clearTimer('privateNotesBusyRetry:' + editor.key);
            if (typeof stopRefusedCheck === 'function') stopRefusedCheck();
            if (editor._prksBusyRetryStop) {
                try { editor._prksBusyRetryStop(); } catch (_e) { /* ignore */ }
                editor._prksBusyRetryStop = null;
            }
            ta.removeEventListener('input', schedule);
            ta.removeEventListener('blur', blur);
        },
    });
    if (attached === 'rejected') return;
    ta.dataset.prksNotesBound = '1';
    ta.addEventListener('input', schedule);
    ta.addEventListener('blur', blur);
    if (window.prksSync && typeof window.prksSync.subscribe === 'function') {
        stopRefusedCheck = window.prksSync.subscribe(function (event) {
            if (!event || event.acknowledged) return;
            void prksCheckPrivateNotesRefused(editor).catch(function () {});
        });
    }
    if (editor.dirty && session && !session.retired && session.state === 'drafting') {
        /* The old field's debounce or busy retry went with it (#1583): this
         * field arms the ordinary save for the edit no save holds yet. */
        prksPrivateNotesSetStatus(editor, 'notes.reminders.drafting');
        prksPrivateNotesArmSave(editor);
    } else {
        /* A remount shows a refused body from the queue: say it is not saved (#1582). */
        void prksCheckPrivateNotesRefused(editor).catch(function () {});
    }
    const refreshing = family.refreshPending();
    if (refreshing) {
        void Promise.resolve(refreshing).then(function () {
            if (!ctx.isCurrent(editor.generation)) return;
            const liveEditor = ctx.getResource && ctx.getResource('privateNotesEditor');
            if (liveEditor !== editor) return;
            if (!editor.dirty && document.activeElement !== ta) {
                const live = shownEntity();
                const next = prksPrivateNoteText(family, ctx, entityId, live && live.private_notes);
                if (ta.value !== next) {
                    ta.value = next;
                    editor.shownText = next;
                }
            }
            /* The bind-time check read an older overlay; a row refused since then may show now (#1582). */
            return prksCheckPrivateNotesRefused(editor);
        }).catch(function () {});
    }
    family.bindSync(ctx);
}

function initPrksPrivateNotesEditor(entityType, entityId, ownerCtx) {
    const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (!ctx || !prksRightPanelOwnedBy(ctx)) return;
    if (String(entityType) === 'work' && typeof window.prksVuePresentWorkPrivateNotes === 'function') {
        if (window.prksVuePresentWorkPrivateNotes(ctx, entityId)) return;
    }
    prksBindPrivateNotesField(entityType, entityId, ctx);
    if (String(entityType) === 'folder' && typeof window.prksVuePresentFolderPrivateNotesRecovery === 'function') {
        window.prksVuePresentFolderPrivateNotesRecovery(ctx, String(entityId));
    }
}

window.prksBindPrivateNotesField = prksBindPrivateNotesField;
window.prksEnsureWorkPrivateNoteSession = prksEnsureWorkPrivateNoteSession;
window.prksFlushPendingPrivateNotes = prksFlushPendingPrivateNotes;
window.prksWorkPrivateNoteConflictDiscarded = prksWorkPrivateNoteConflictDiscarded;
window.prksPrivateNotesTextForEntity = prksPrivateNotesTextForEntity;
window.prksResetPrivateNoteDraftsForTest = function () {
    Object.keys(prksPrivateRecoveryState).forEach(function (name) {
        const state = prksPrivateRecoveryState[name];
        state.sessions.forEach(function (session) { prksPrivateRecoveryDrop(PRKS_PRIVATE_NOTE_FAMILIES[name], session); });
        state.sessions.clear();
        if (state.adapter) state.adapter.resetForTest();
    });
    if (typeof prksForEachLiveTabContext !== 'function') return;
    prksForEachLiveTabContext(function (ctx) {
        if (!ctx || !ctx.ui) return;
        Object.keys(PRKS_PRIVATE_NOTE_FAMILIES).forEach(function (name) {
            ctx.ui[PRKS_PRIVATE_NOTE_FAMILIES[name].sessionSlot] = null;
            ctx.ui[PRKS_PRIVATE_NOTE_FAMILIES[name].holdsSlot] = null;
            if (PRKS_PRIVATE_NOTE_FAMILIES[name].holdBasesSlot) ctx.ui[PRKS_PRIVATE_NOTE_FAMILIES[name].holdBasesSlot] = null;
        });
    });
};

function prksWorkDetailsMode(ownerCtx, work) {
    if (!ownerCtx || !ownerCtx.ui || !work) return 'view';
    const live = ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
    if (!live || String(live.id) !== String(work.id)) return 'view';
    const mode = String(ownerCtx.ui.workDetailsMode || 'view');
    return ['view', 'metadata', 'people', 'tags'].includes(mode) ? mode : 'view';
}

function prksWorkRightPanelStackHtml(work, mode = 'view', ownerCtx) {
    const detailsMode = typeof mode === 'boolean' ? (mode ? 'metadata' : 'view') : mode;
    if (detailsMode === 'metadata') {
        return '<div class="right-panel-stack work-details-panel work-details-panel--metadata">' +
            renderWorkMetaEditTab(work, ownerCtx && ownerCtx.ui ? ownerCtx.ui.workMetaDraft : null) +
            '</div>';
    }
    const notes = renderPrksPrivateNotesCard('work', work.id, work.private_notes);
    const inferred = typeof prksInferWorkSourceKind === 'function' ? prksInferWorkSourceKind(work) : '';
    const playlistCard =
        inferred === 'video' && typeof renderPlaylistAttachControlsHtml === 'function'
            ? renderPlaylistAttachControlsHtml(work, ownerCtx)
            : '';
    const folderCard =
        typeof renderFolderAttachControlsHtml === 'function' ? renderFolderAttachControlsHtml(work, ownerCtx) : '';
    const readAnchor = detailsMode === 'view'
        ? '<div data-prks-role="work-panel-read-anchor" hidden></div>'
        : '';
    return (
        '<div class="right-panel-stack">' +
        readAnchor +
        notes +
        playlistCard +
        folderCard +
        renderWorkMetaTab(work, detailsMode) +
        '</div>'
    );
}

function prksDismissWorkPanelReadSurface() {
    const panel = document.getElementById('panel-content');
    if (panel && panel.__prksWorkPanelReadRequest) delete panel.__prksWorkPanelReadRequest;
    if (typeof window.prksVueDismissWorkPanelRead === 'function') window.prksVueDismissWorkPanelRead();
}

function prksDismissWorkPanelRead() {
    prksDismissWorkPanelReadSurface();
    if (typeof window.prksVueDismissWorkPrivateNotes === 'function') window.prksVueDismissWorkPrivateNotes();
}

function prksWorkPanelTagRows(work) {
    const tags = work && Array.isArray(work.tags) ? work.tags : [];
    return tags.map((tag) => ({
        id: tag && tag.id != null ? String(tag.id) : '',
        name: tag && tag.name != null ? String(tag.name) : '',
        color: tag && tag.color != null ? String(tag.color) : '',
    }));
}

function prksPublishWorkPanelRead(ctx, work) {
    if (!ctx || !work || prksWorkDetailsMode(ctx, work) !== 'view') {
        /* People and tags still show Reminders. Dismiss the read surface only. */
        prksDismissWorkPanelReadSurface();
        return;
    }
    const panel = document.getElementById('panel-content');
    if (!panel || !prksRightPanelOwnedBy(ctx, panel)) return;
    const projection = typeof ctx.getResource === 'function' ? ctx.getResource('workRouteProjection') : null;
    const live = ctx.getEntity ? ctx.getEntity('work') : null;
    const installed = live && String(live.id) === String(work.id) ? live : work;
    const sameProjection = !!(
        projection &&
        String(projection.workId) === String(installed.id) &&
        String(projection.ownerTabId) === String(ctx.tabId) &&
        String(projection.ownerGeneration) === String(ctx.generation)
    );
    /* Folder, playlist, tag, and metadata acknowledgements replace the entity
     * without republishing workRouteProjection. The projection is current only
     * while its Work object is still the one setEntity holds. */
    const projectionMatchesInstalled = !!(sameProjection && projection.work && installed === projection.work);
    const editor = projectionMatchesInstalled ? projection.work : installed;
    let effective = projectionMatchesInstalled && projection.effectiveWork ? projection.effectiveWork : installed;
    if (!projectionMatchesInstalled) {
        if (typeof prksEffectiveWorkSync === 'function') {
            const overlaid = prksEffectiveWorkSync(installed);
            if (overlaid) effective = overlaid;
        }
        if (typeof prksEffectiveWorkDetailRoles === 'function') {
            const withRoles = prksEffectiveWorkDetailRoles(effective);
            if (withRoles) effective = withRoles;
        }
    }
    const docType = typeof prksDocTypeMeta === 'function' ? prksDocTypeMeta(effective.doc_type) : null;
    const statusText = String((effective && effective.status) || '').trim() || 'Not Started';
    const statusIcon = typeof PRKS_PROGRESS_STATUS_ICON === 'object' && PRKS_PROGRESS_STATUS_ICON
        ? PRKS_PROGRESS_STATUS_ICON[statusText] || ''
        : '';
    const publishedRaw = effective && effective.published_date;
    const publishedDisplay = typeof prksFormatPublishedForDisplay === 'function'
        ? prksFormatPublishedForDisplay(publishedRaw)
        : (publishedRaw == null ? '' : String(publishedRaw));
    const roleOverlay = typeof prksEffectiveWorkDetailRoles === 'function'
        ? prksEffectiveWorkDetailRoles(effective)
        : effective;
    const effectiveForRead = roleOverlay && roleOverlay !== effective
        ? Object.assign({}, effective, { roles: roleOverlay.roles })
        : effective;
    const request = {
        ownerTabId: String(ctx.tabId),
        ownerGeneration: ctx.generation,
        workId: String(installed.id),
        work: editor,
        effectiveWork: effectiveForRead,
        tags: prksWorkPanelTagRows(installed),
        sourceKind: typeof prksInferWorkSourceKind === 'function' ? prksInferWorkSourceKind(editor) : '',
        publishedDisplay: publishedDisplay == null ? '' : String(publishedDisplay),
        docType: docType ? {
            value: docType.value,
            label: docType.label,
            color: docType.color,
            border: docType.border,
        } : null,
        statusIcon: statusIcon,
    };
    if (typeof window.prksVuePresentWorkPanelRead === 'function') {
        window.prksVuePresentWorkPanelRead(request);
        return;
    }
    panel.__prksWorkPanelReadRequest = request;
}

/* Pending people stay on the read surface. The role editor does not write chips. */
function prksRefreshOwnedWorkPanelRead(ctx, work) {
    if (!ctx || !work || prksWorkDetailsMode(ctx, work) !== 'view') return false;
    if (!prksRightPanelOwnedBy(ctx)) return false;
    const effective = typeof prksEffectiveWorkDetailRoles === 'function'
        ? prksEffectiveWorkDetailRoles(work)
        : work;
    const roles = effective && Array.isArray(effective.roles) ? effective.roles : [];
    if (typeof window.prksVueRefreshWorkPanelRead === 'function') {
        const painted = window.prksVueRefreshWorkPanelRead({
            ownerTabId: String(ctx.tabId),
            ownerGeneration: ctx.generation,
            workId: String(work.id),
            people: roles,
        });
        if (painted) return true;
    }
    prksPublishWorkPanelRead(ctx, work);
    return true;
}
window.prksRefreshOwnedWorkPanelRead = prksRefreshOwnedWorkPanelRead;

/**
 * A role intent captured on this owner must not run after that Work was replaced
 * or the shared panel belongs to another pane.
 * `openedOnWorkId` is the Work this context was showing when the intent started.
 * A modal may name a different Work; that is allowed only while the opener is unchanged.
 */
function prksWorkRoleIntentStill(ctx, generation, workId, openedOnWorkId) {
    if (!ctx || ctx.destroyed || !workId) return false;
    if (typeof ctx.isCurrent !== 'function' || !ctx.isCurrent(generation)) return false;
    const panel = document.getElementById('panel-content');
    if (panel && panel.dataset.prksOwnerTabId && panel.dataset.prksOwnerTabId !== String(ctx.tabId)) return false;
    const live = ctx.getEntity ? ctx.getEntity('work') : null;
    const route = ctx.lastResolvedRoute || ctx.route;
    if (openedOnWorkId) {
        if (!live || String(live.id) !== String(openedOnWorkId)) return false;
        if (route && route.name === 'work' && route.params &&
            String(route.params.workId || '') !== String(openedOnWorkId)) return false;
    }
    if (live && String(live.id) === String(workId) && route && route.name === 'work' &&
        route.params && String(route.params.workId || '') !== String(workId)) return false;
    return true;
}
window.prksWorkRoleIntentStill = prksWorkRoleIntentStill;

/**
 * The role modal's opener, taken when that modal starts opening.
 * Save consumes this record. It does not read whichever pane is focused later.
 */
function prksCaptureRoleModalOrigin(openGeneration) {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const work = ctx && ctx.getEntity ? ctx.getEntity('work') : null;
    const route = ctx && (ctx.lastResolvedRoute || ctx.route);
    let entityId = '';
    if (route && route.params) {
        entityId = String(route.params.workId || route.params.personId || '');
    }
    if (!entityId && work && work.id != null) entityId = String(work.id);
    window.__prksRoleModalOrigin = {
        tabId: ctx && ctx.tabId ? String(ctx.tabId) : '',
        generation: ctx && typeof ctx.generation === 'number' ? ctx.generation : null,
        openedWorkId: work && work.id != null ? String(work.id) : '',
        entityId: entityId,
        routeName: route && route.name ? String(route.name) : '',
        openGeneration: openGeneration,
    };
}

function prksRoleModalCapturedOrigin() {
    const modalEl = document.getElementById('role-modal');
    const origin = window.__prksRoleModalOrigin;
    if (!modalEl || !origin || origin.openGeneration == null) return null;
    if (String(modalEl.dataset.prksOpenGeneration || '') !== String(origin.openGeneration)) return null;
    if (!origin.tabId || typeof prksGetTabContext !== 'function') return null;
    const ctx = prksGetTabContext(origin.tabId);
    if (!ctx || ctx.destroyed) return null;
    return {
        ctx: ctx,
        generation: origin.generation,
        openedOnWorkId: origin.openedWorkId || '',
        openGeneration: origin.openGeneration,
    };
}

/** Opener session after an await. Focus can move; the opened Work and generation cannot. */
function prksRoleModalOwnerSessionStill(ctx, generation, openedOnWorkId) {
    if (!ctx || ctx.destroyed) return false;
    if (typeof ctx.isCurrent !== 'function' || !ctx.isCurrent(generation)) return false;
    if (!openedOnWorkId) return true;
    const live = ctx.getEntity ? ctx.getEntity('work') : null;
    if (!live || String(live.id) !== String(openedOnWorkId)) return false;
    const route = ctx.lastResolvedRoute || ctx.route;
    if (route && route.name === 'work' && route.params &&
        String(route.params.workId || '') !== String(openedOnWorkId)) return false;
    return true;
}

/**
 * Post-save UI belongs to the opener only while that pane is still focused on
 * the same Work and this role-modal opening is still the visible one.
 */
function prksRoleModalMaySettleUi(ctx, generation, openedOnWorkId, openGeneration) {
    if (!prksRoleModalOwnerSessionStill(ctx, generation, openedOnWorkId)) return false;
    const modalEl = document.getElementById('role-modal');
    if (!modalEl || modalEl.classList.contains('hidden')) return false;
    if (String(modalEl.dataset.prksOpenGeneration || '') !== String(openGeneration)) return false;
    const origin = window.__prksRoleModalOrigin;
    if (!origin || String(origin.openGeneration) !== String(openGeneration)) return false;
    if (String(origin.tabId || '') !== String(ctx.tabId)) return false;
    if (typeof prksTabContextIsFocused === 'function' && !prksTabContextIsFocused(ctx)) return false;
    return true;
}
/**
 * Create Link in the role modal (#1036): the opener checks and the durable
 * write, the same path the Work panel's Link button takes. The Vue form owns
 * the fields, the busy state, and every message; this returns what happened.
 *   { code: 'stale' }                 the opener is gone; say nothing
 *   { code: 'duplicate', maySettle }  the open Work already has this link
 *   { code, maySettle, settle }       the durable result ('saved', 'unavailable',
 *                                     'too-long', 'busy', 'dependency-failed', ...)
 * `maySettle()` says whether this opening may still show UI; `settle()`
 * refreshes the opener's People panel after a saved link.
 */
async function prksLinkPersonFromRoleModal(input) {
    const captured = prksRoleModalCapturedOrigin();
    if (!captured) return { code: 'stale' };
    const ownerCtx = captured.ctx;
    const generation = captured.generation;
    const openedOnWorkId = captured.openedOnWorkId;
    const openGeneration = captured.openGeneration;
    const maySettle = function () {
        return prksRoleModalMaySettleUi(ownerCtx, generation, openedOnWorkId, openGeneration);
    };
    const personId = String((input && input.person_id) || '').trim();
    const workId = String((input && input.work_id) || '').trim();
    const roleType = String((input && input.role_type) || '').trim();
    const creditName = String((input && input.credit_name) || '').trim();
    const focusedWork = typeof prksFocusedEntity === 'function' ? prksFocusedEntity('work') : null;
    if (
        focusedWork &&
        String(focusedWork.id) === workId &&
        prksWorkHasRoleLink(focusedWork.roles, personId, roleType)
    ) {
        return { code: 'duplicate', maySettle: maySettle };
    }
    /* This modal can target a Work other than the one on screen, which is why
     * the save reads the base for whichever Work it is given. */
    const newPerson = (input && input.new_person) || null;
    const cachedPerson = newPerson || (typeof prksFindPersonInCache === 'function'
        ? prksFindPersonInCache(personId) : null);
    const personContext = cachedPerson ? {
        id: personId,
        first_name: cachedPerson.first_name || '',
        last_name: cachedPerson.last_name || '',
        aliases: cachedPerson.aliases || '',
        canonical_name: prksPersonCanonicalName(cachedPerson) || '',
    } : null;
    const workSummary = prksWorkCardSummaryForRoleIntent(focusedWork, workId);
    if (!prksWorkRoleIntentStill(ownerCtx, generation, workId, openedOnWorkId)) return { code: 'stale' };
    let result;
    try {
        result = await prksSaveWorkPersonRoleDurably(
            workId, personId, roleType, creditName, personContext, workSummary,
            function () {
                return prksRoleModalOwnerSessionStill(ownerCtx, generation, openedOnWorkId);
            }, newPerson);
    } catch (e) {
        console.error(e);
        return { code: 'failed', maySettle: maySettle };
    }
    const code = result && result.code ? String(result.code) : 'failed';
    if (code === 'stale') return { code: 'stale' };
    return {
        code: code,
        maySettle: maySettle,
        settle: function () {
            /* Durable save already wrote the pending overlay (and ACK will
             * patch the live Work entity). A GET here races that ACK: a
             * pre-link body can replace the panel and drop the Unlink control
             * until a later remount. Refresh from the owned entity instead;
             * never reload the whole app for a non-focused target. */
            const expectedWork = ownerCtx && ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
            if (expectedWork && String(expectedWork.id) === workId) {
                if (typeof prksSetWorkDetailsMode === 'function') {
                    void prksSetWorkDetailsMode('people');
                } else if (typeof updatePanelContent === 'function') {
                    updatePanelContent('details');
                }
            }
        },
    };
}
window.prksLinkPersonFromRoleModal = prksLinkPersonFromRoleModal;
window.prksCaptureRoleModalOrigin = prksCaptureRoleModalOrigin;
window.prksRoleModalCapturedOrigin = prksRoleModalCapturedOrigin;
window.prksRoleModalOwnerSessionStill = prksRoleModalOwnerSessionStill;
window.prksRoleModalMaySettleUi = prksRoleModalMaySettleUi;

/**
 * The Work-panel opener captured with a pending Folder or Playlist attach.
 * Save revalidates this record. It does not read whichever pane is focused later.
 * A failed check is a stale no-op: creating the Folder or Playlist may finish.
 */
function prksCapturedWorkPanelStill(pending) {
    if (!pending || pending.workId == null || String(pending.workId) === '') return false;
    if (!pending.tabId || typeof prksGetTabContext !== 'function') return false;
    const ctx = prksGetTabContext(String(pending.tabId));
    if (!ctx || ctx.destroyed) return false;
    const workId = String(pending.workId);
    if (typeof prksTabContextOwnsEntityRoute === 'function') {
        if (!prksTabContextOwnsEntityRoute(ctx, pending.generation, 'work', workId, 'work')) return false;
    } else if (typeof ctx.isCurrent !== 'function' || !ctx.isCurrent(pending.generation)) {
        return false;
    }
    if (typeof prksRightPanelOwnedBy === 'function' && !prksRightPanelOwnedBy(ctx)) return false;
    return true;
}
window.prksCapturedWorkPanelStill = prksCapturedWorkPanelStill;

/* Pending tags stay on the read surface. The tag editor does not write chips.
 * null means the Vue bridge is not installed, so the caller may paint the
 * legacy list. false means do not overwrite a Vue-owned target. */
function prksRefreshOwnedWorkPanelTags(ctx, work, tags) {
    if (!ctx || !work || prksWorkDetailsMode(ctx, work) !== 'view') return false;
    if (!prksRightPanelOwnedBy(ctx)) return false;
    const live = ctx.getEntity ? ctx.getEntity('work') : null;
    if (!live || String(live.id) !== String(work.id)) return false;
    if (typeof window.prksVueRefreshWorkPanelRead !== 'function') return null;
    return window.prksVueRefreshWorkPanelRead({
        ownerTabId: String(ctx.tabId),
        ownerGeneration: ctx.generation,
        workId: String(work.id),
        tags: Array.isArray(tags) ? tags : [],
    }) === true;
}
window.prksRefreshOwnedWorkPanelTags = prksRefreshOwnedWorkPanelTags;

function prksFolderRightPanelStackHtml(folder) {
    const notes = renderPrksPrivateNotesCard('folder', folder.id, folder.private_notes);
    return (
        '<div class="right-panel-stack">' +
        notes +
        renderFolderDetailsPanel(folder) +
        '</div>'
    );
}

function updatePanelContent(tabId) {
    const panel = document.getElementById('panel-content');
    if (!panel) return;

    const focusedCtx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const previousOwnerId = panel.dataset.prksOwnerTabId || '';
    if (previousOwnerId && (!focusedCtx || previousOwnerId !== String(focusedCtx.tabId))) {
        const previousOwner =
            typeof prksGetTabContext === 'function' ? prksGetTabContext(previousOwnerId) : null;
        if (previousOwner) {
            if (typeof prksCaptureWorkMetaDraft === 'function') prksCaptureWorkMetaDraft(previousOwner);
            if (typeof prksFlushPendingPrivateNotes === 'function') prksFlushPendingPrivateNotes(previousOwner);
            if (typeof previousOwner.clearResource === 'function') previousOwner.clearResource('privateNotesEditor');
        }
    }
    prksPrepareRightPanelReplace(focusedCtx);
    prksDismissWorkMetadataEditor();
    prksDismissWorkPanelRead();
    if (typeof window.prksVueForgetFolderPrivateNotesRecovery === 'function') window.prksVueForgetFolderPrivateNotesRecovery();
    const focusedRoute = focusedCtx && (focusedCtx.lastResolvedRoute || focusedCtx.route);
    const focusedHash =
        (focusedRoute && (focusedRoute.hash || focusedRoute.canonicalHash)) || (window.location.hash || '');
    const routeName = focusedRoute && focusedRoute.name;

    setRightPanelRouteContext(focusedHash);

    const _fe = typeof prksFocusedEntity === 'function' ? prksFocusedEntity : function () { return null; };
    const _cw = _fe('work');
    const _cf = _fe('folder');
    const _cp = _fe('person');
    const _cpg = _fe('personGroup');
    const _cpl = _fe('playlist');

    if (_cw) {
        if (tabId === 'details') {
            const mode = prksWorkDetailsMode(focusedCtx, _cw);
            prksDismissWorkPanelRead();
            panel.innerHTML = prksWorkRightPanelStackHtml(_cw, mode, focusedCtx);
            if (mode !== 'metadata') initPrksPrivateNotesEditor('work', _cw.id, focusedCtx);
            if (mode !== 'metadata' && typeof mountPlaylistAttachControls === 'function') {
                void mountPlaylistAttachControls(_cw, focusedCtx);
            }
            if (mode !== 'metadata' && typeof mountFolderAttachControlsForWork === 'function') {
                void mountFolderAttachControlsForWork(_cw, focusedCtx);
            }
            initWorkTagCombobox(_cw.id, focusedCtx);
            if (typeof prksMountWorkMetadataEditor === 'function') prksMountWorkMetadataEditor(focusedCtx, _cw.id);
            if (typeof prksMountWorkSourceEditor === 'function') prksMountWorkSourceEditor(focusedCtx, _cw.id);
            if (typeof prksMountWorkRoleEditor === 'function') {
                prksMountWorkRoleEditor(focusedCtx, _cw.id, { editable: mode === 'people' });
            }
            if (typeof initWorkDetailRightPanelActions === 'function') {
                initWorkDetailRightPanelActions(_cw, focusedCtx);
            }
            if (mode === 'metadata') prksMountWorkMetaEditor(focusedCtx, _cw);
            prksPublishWorkPanelRead(focusedCtx, _cw);
        }
    } else if (_cpl && routeName === 'playlist-detail') {
        const editing = !!(focusedCtx && focusedCtx.ui && focusedCtx.ui.playlistEditing);
        panel.innerHTML = renderPlaylistSummarySidebarHtml(_cpl, editing);
        prksBindPlaylistSummaryEditBtn();
        // The panel was just repainted, so re-settle its controls: a Playlist
        // page mounted while online must not expose live mutation controls
        // after the runtime has already left 'online'.
        if (typeof prksApplyPlaylistPanelOfflineState === 'function') {
            prksApplyPlaylistPanelOfflineState(focusedCtx);
        }
    } else if (_cf) {
        if (tabId === 'details') {
            panel.innerHTML = prksFolderRightPanelStackHtml(_cf);
            initPrksPrivateNotesEditor('folder', _cf.id, focusedCtx);
            initFolderTagCombobox(_cf.id);
            if (typeof mountFolderHierarchyControls === 'function') {
                void mountFolderHierarchyControls(_cf);
            }
            if (typeof mountFolderLibraryAttachControls === 'function') {
                void mountFolderLibraryAttachControls(_cf);
            }
        } else {
            panel.innerHTML = `<p class="panel-empty-message">${escapeHtml(prksI18n.t('panel.folderAbove'))}</p>`;
        }
    } else if (_cp && (routeName === 'person' || isPersonDetailHash(focusedHash))) {
        if (tabId === 'details') {
            let topHtml;
            if (typeof renderPersonProfileDetailsSidebarHtml === 'function') {
                topHtml = renderPersonProfileDetailsSidebarHtml(_cp);
            } else {
                topHtml = `<p class="meta-row">${escapeHtml(prksI18n.t('panel.personUnavailable'))}</p>`;
            }
            panel.innerHTML = '<div class="right-panel-stack">' + topHtml + '</div>';
        } else {
            panel.innerHTML = `<p class="panel-empty-message">${escapeHtml(prksI18n.t('panel.useDetails'))}</p>`;
        }
    } else if (
        _cpg &&
        (routeName === 'person-group-detail' || isPersonGroupDetailHash(focusedHash))
    ) {
        if (tabId === 'details') {
            const g = _cpg;
            let topHtml;
            if (typeof renderPersonGroupSummarySidebarHtml === 'function') {
                topHtml = renderPersonGroupSummarySidebarHtml(g,
                    focusedCtx && focusedCtx.ui ? focusedCtx.ui.personGroupEditNotice : null);
            } else {
                topHtml = `<p class="meta-row">${escapeHtml(prksI18n.t('panel.groupUnavailable'))}</p>`;
            }
            panel.innerHTML = '<div class="right-panel-stack">' + topHtml + '</div>';
        } else {
            panel.innerHTML = `<p class="panel-empty-message">${escapeHtml(prksI18n.t('panel.useDetails'))}</p>`;
        }
    } else {
        if (_cpl && routeName === 'playlist-detail') {
            const pl = _cpl;
            const editing = !!(focusedCtx && focusedCtx.ui && focusedCtx.ui.playlistEditing);
            const panel = document.getElementById('panel-content');
            if (!panel) return;
            panel.innerHTML = renderPlaylistSummarySidebarHtml(pl, editing);
            prksBindAutosizeTextareas(panel);
            prksBindPlaylistSummaryEditBtn();
            if (typeof prksApplyPlaylistPanelOfflineState === 'function') {
                prksApplyPlaylistPanelOfflineState(focusedCtx);
            }
            if (typeof prksRefreshMountedPersonSurfaces === 'function') {
                prksRefreshMountedPersonSurfaces();
            }
            return;
        }
        const mode = inferRightPanelListMode(focusedHash);
        panel.innerHTML = renderRouteContextSidebar(mode);
        if (mode === 'graph' && typeof window.renderGraphInspector === 'function') {
            window.renderGraphInspector();
        }
        if (mode === 'playlists' && typeof window.prksBindPlaylistsIndexCreateBtn === 'function') {
            window.prksBindPlaylistsIndexCreateBtn();
            if (typeof prksApplyPlaylistPanelOfflineState === 'function') {
                prksApplyPlaylistPanelOfflineState(focusedCtx);
            }
        }
    }

    prksBindAutosizeTextareas(panel);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(panel);
    if (typeof prksRefreshMountedPersonSurfaces === 'function') {
        prksRefreshMountedPersonSurfaces();
    }
}

async function prksReopenStalePlaylistEdit(ctx, playlistId) {
    let fresh = null;
    try {
        fresh = typeof prksReloadPlaylistDetail === 'function'
            ? await prksReloadPlaylistDetail(ctx, playlistId) : null;
    } catch (_e) { fresh = null; }
    if (!ctx.ui || ctx.ui.playlistStale !== playlistId) return;
    if (!fresh) {
        await prksAlertMessage(prksI18n.t('panel.playlist.reloadFailed'), prksI18n.t('panel.playlist.changedElsewhere'));
        return;
    }
    ctx.ui.playlistStale = null;
    ctx.ui.playlistEditing = true;
    updatePanelContent('details');
    if (typeof prksRefreshPlaylistDetailMain === 'function') prksRefreshPlaylistDetailMain(ctx);
}

/* Done keeps what was typed: a form with unsaved fields is saved, and its save closes it. */
function prksClosePlaylistEdit(ctx) {
    if (typeof prksSavePlaylistEditForm === 'function' && prksSavePlaylistEditForm(ctx)) return;
    ctx.ui.playlistEditing = false;
    if (typeof prksClearPlaylistRenameState === 'function') prksClearPlaylistRenameState(ctx);
    updatePanelContent('details');
    if (typeof prksRefreshPlaylistDetailMain === 'function') prksRefreshPlaylistDetailMain(ctx);
}

function prksTogglePlaylistEdit(ctx) {
    if (!ctx || !ctx.ui || ctx.destroyed) return;
    if (ctx.ui.playlistEditing) {
        prksClosePlaylistEdit(ctx);
        return;
    }
    const pl = ctx.getEntity ? ctx.getEntity('playlist') : null;
    const staleId = pl && pl.id != null ? String(pl.id) : '';
    if (staleId && ctx.ui.playlistStale === staleId) {
        /* A refused Save showed a held version; Edit opens only on the current one. */
        void prksReopenStalePlaylistEdit(ctx, staleId);
        return;
    }
    ctx.ui.playlistEditing = true;
    updatePanelContent('details');
    if (typeof prksRefreshPlaylistDetailMain === 'function') prksRefreshPlaylistDetailMain(ctx);
}

function prksBindPlaylistSummaryEditBtn() {
    const btn = document.getElementById('prks-playlist-edit-btn');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.onclick = () => {
        const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
        prksTogglePlaylistEdit(ctx);
    };
}

function renderPlaylistSummarySidebarHtml(pl, editing) {
    if (!pl) return `<p class="meta-row">${escapeHtml(prksI18n.t('panel.playlist.notFound'))}</p>`;
    const title = escapeHtml(pl.title || prksI18n.t('panel.playlist.fallback'));
    const desc = escapeHtml(pl.description || '').trim();
    const originalUrl = String(pl.original_url || '').trim();
    const originalUrlHtml = originalUrl
        ? prksExternalUrlRowHtml(prksI18n.t('panel.playlist.originalUrl'), originalUrl, true)
        : `<p class="meta-row meta-row--compact meta-row--muted-italic">${escapeHtml(prksI18n.t('panel.playlist.noOriginalUrl'))}</p>`;
    const count = Array.isArray(pl.items) ? pl.items.length : 0;
    const editLabel = escapeHtml(editing ? prksI18n.t('panel.playlist.done') : prksI18n.t('common.action.edit'));
    return `
        <div class="right-panel-stack">
            <div class="doc-meta-card">
                <div class="card-heading-row">
                    <h3>${escapeHtml(prksI18n.t('panel.playlist.fallback'))}</h3>
                    <button type="button" class="prks-btn prks-btn--secondary" id="prks-playlist-edit-btn">${editLabel}</button>
                </div>
                <p class="card-title">${title}</p>
                ${desc ? `<p class="meta-row meta-row--compact">${desc}</p>` : `<p class="meta-row meta-row--compact meta-row--muted-italic">${escapeHtml(prksI18n.t('panel.playlist.noDescription'))}</p>`}
                ${originalUrlHtml}
                <p class="meta-row meta-row--spaced">${escapeHtml(prksI18n.t('panel.playlist.items', { count }))}</p>
            </div>
        </div>
    `;
}

function prksWorkMetaDraftFromWork(rawWork) {
    /* EFFECTIVE, not acknowledged. A synchronized field with a pending durable
     * edit is already saved as far as the user is concerned, so comparing
     * against the acknowledged value would ask them whether to discard changes
     * they had just saved -- and re-opening the form would show them the old
     * text. The draft guard protects unsaved typing, not saved work. */
    const work = typeof prksEffectiveWorkSync === 'function' ? prksEffectiveWorkSync(rawWork) : rawWork;
    const inferredKind = typeof prksInferWorkSourceKind === 'function' ? prksInferWorkSourceKind(work) : '';
    const published = typeof prksWorkFieldToDisplay === 'function'
        ? prksWorkFieldToDisplay('published_date', work.published_date)
        : work.published_date;
    return {
        title: work.title || '', status: work.status || '', doc_type: work.doc_type || 'article',
        year: work.year || '', published_date: published || '', publisher: work.publisher || '',
        location: work.location || '', edition: work.edition || '', journal: work.journal || '',
        volume: work.volume || '', issue: work.issue || '', pages: work.pages || '', isbn: work.isbn || '',
        doi: work.doi || '', source_url: work.source_url || '', abstract: work.abstract || '',
        thumb_page: work.thumb_page == null ? '' : String(work.thumb_page),
        /* Every Work carries `author_text`, and now every Work has a control
         * for it -- "Channel name" for a video, the textual Author otherwise.
         * Restricting the draft to videos would make a non-video edit read as
         * unchanged, and the leave guard would let it be discarded silently. */
        author_text: work.author_text || '',
    };
}

function prksWorkMetaDraftIsDirty(ctx, work) {
    if (!ctx || !ctx.ui || ctx.ui.workMetaDraftWorkId !== String(work.id) || !ctx.ui.workMetaDraft) return false;
    const baseline = ctx.ui.workMetaBaseline;
    if (!baseline) return false;
    /* The baseline is the session the form opened with, including a pending
     * overlay that was already saved. It is not recomputed from effectiveWork,
     * and it is not the acknowledged server base a save diffs against. */
    if (typeof prksVueWorkMetaDraftIsDirty === 'function') {
        return prksVueWorkMetaDraftIsDirty(ctx.ui.workMetaDraft, baseline);
    }
    const draft = ctx.ui.workMetaDraft;
    return Object.keys(baseline).some((key) => String(baseline[key] || '') !== String(draft[key] || ''));
}

function prksBeginWorkMetaSession(ctx, work) {
    if (!ctx || !ctx.ui || !work) return;
    if (ctx.ui.workMetaDraftWorkId === String(work.id) && ctx.ui.workMetaDraft && ctx.ui.workMetaBaseline) return;
    const seed = prksWorkMetaDraftFromWork(work);
    if (typeof prksInferWorkSourceKind === 'function' && prksInferWorkSourceKind(work) === 'video' &&
        typeof prksNormalizeDocType === 'function') {
        seed.doc_type = prksNormalizeDocType('online');
    }
    ctx.ui.workMetaDraft = seed;
    ctx.ui.workMetaBaseline = Object.assign({}, seed);
    ctx.ui.workMetaDraftWorkId = String(work.id);
    const current = Number(ctx.ui.workMetaEditSession);
    ctx.ui.workMetaEditSession = (Number.isFinite(current) ? current : 0) + 1;
}

function prksEndWorkMetaSession(ctx) {
    if (!ctx || !ctx.ui) return;
    const current = Number(ctx.ui.workMetaEditSession);
    ctx.ui.workMetaEditSession = (Number.isFinite(current) ? current : 0) + 1;
    ctx.ui.workMetaDraft = null;
    ctx.ui.workMetaBaseline = null;
    ctx.ui.workMetaDraftWorkId = null;
    /* The browser leave warning is held exactly while the draft is dirty (#590). */
    if (typeof prksVueSyncWorkMetadataLeaveGuard === 'function') prksVueSyncWorkMetadataLeaveGuard(ctx);
}

function prksWorkMetaSessionStill(ctx, workId, session) {
    if (typeof prksVueWorkMetaSessionStill === 'function') {
        return prksVueWorkMetaSessionStill(ctx, workId, session);
    }
    if (!ctx || ctx.destroyed || !ctx.ui) return false;
    if (ctx.ui.workDetailsMode !== 'metadata') return false;
    if (ctx.ui.workMetaEditSession !== session) return false;
    if (String(ctx.ui.workMetaDraftWorkId || '') !== String(workId)) return false;
    const live = ctx.getEntity ? ctx.getEntity('work') : null;
    if (live && String(live.id) !== String(workId)) return false;
    const route = ctx.lastResolvedRoute || ctx.route;
    if (route && route.name === 'work' && route.params && route.params.workId &&
        String(route.params.workId) !== String(workId)) return false;
    const panel = document.getElementById('panel-content');
    if (panel && panel.dataset.prksOwnerTabId && panel.dataset.prksOwnerTabId !== String(ctx.tabId)) return false;
    return true;
}

/* The shared state helper is intentionally panel-independent: the original
 * Work's editor baseline must retire after durable save even if B is focused.
 * The visible panel remains protected by prksWorkMetaSessionStill. */
function prksCommitWorkMetaBaseline(ctx, workId, session, snapshot, fields) {
    if (typeof prksCommitDurableWorkMetaBaseline === 'function') {
        prksCommitDurableWorkMetaBaseline(ctx, workId, session, snapshot, fields);
    }
    if (typeof prksVueSyncWorkMetadataLeaveGuard === 'function') prksVueSyncWorkMetadataLeaveGuard(ctx);
}

function prksWorkMetaRetainWorkId(ctx) {
    const entity = ctx && ctx.getEntity ? ctx.getEntity('work') : null;
    if (entity && entity.id) return String(entity.id);
    /* beginRoute clears the entity before the route's reads return. A second
     * render in that gap still has the retained draft, and that Work id is
     * what a same-route refresh must keep. */
    if (ctx && ctx.ui && ctx.ui.workMetaDraft && ctx.ui.workMetaDraftWorkId) {
        return String(ctx.ui.workMetaDraftWorkId);
    }
    return '';
}

function prksRetainWorkMetaEditAcrossRefresh(ctx, keep, saved) {
    if (!ctx || !ctx.ui) return;
    if (keep && saved && saved.draft && saved.baseline && saved.workId) {
        ctx.ui.workDetailsMode = 'metadata';
        ctx.ui.workMetaDraft = saved.draft;
        ctx.ui.workMetaBaseline = saved.baseline;
        ctx.ui.workMetaDraftWorkId = String(saved.workId);
        ctx.ui.workMetaDetailBase = saved.detailBase || null;
        if (typeof saved.session === 'number' && Number.isFinite(saved.session)) {
            ctx.ui.workMetaEditSession = saved.session;
        }
        if (typeof prksVueSyncWorkMetadataLeaveGuard === 'function') prksVueSyncWorkMetadataLeaveGuard(ctx);
        return;
    }
    ctx.ui.workDetailsMode = 'view';
    if (typeof prksVueSyncWorkMetadataLeaveGuard === 'function') prksVueSyncWorkMetadataLeaveGuard(ctx);
}
window.prksWorkMetaSessionStill = prksWorkMetaSessionStill;
window.prksCommitWorkMetaBaseline = prksCommitWorkMetaBaseline;
window.prksWorkMetaRetainWorkId = prksWorkMetaRetainWorkId;
window.prksRetainWorkMetaEditAcrossRefresh = prksRetainWorkMetaEditAcrossRefresh;
window.prksBeginWorkMetaSession = prksBeginWorkMetaSession;
window.prksEndWorkMetaSession = prksEndWorkMetaSession;

function prksCaptureWorkMetaDraft(ownerCtx) {
    if (!ownerCtx || !ownerCtx.ui || ownerCtx.ui.workDetailsMode !== 'metadata') return;
    const work = ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
    if (!work || ownerCtx.ui.workMetaDraftWorkId !== String(work.id)) return;
    const panel = document.getElementById('panel-content');
    /* Focus commits before the panel refresh, so the previous owner is no
     * longer the focused tab while its form is still the one on screen. */
    if (!panel || ownerCtx.destroyed || !ownerCtx.mounted) return;
    const ownerTabId = panel.dataset.prksOwnerTabId || '';
    const ownerGeneration = panel.dataset.prksOwnerGeneration || '';
    if (ownerTabId !== String(ownerCtx.tabId)) return;
    if (ownerGeneration && ownerGeneration !== String(ownerCtx.generation)) return;
    const draft = ownerCtx.ui.workMetaDraft || prksWorkMetaDraftFromWork(work);
    const fields = {
        title: 'meta-title', status: 'meta-status', doc_type: 'meta-doc-type', year: 'meta-year',
        published_date: 'meta-date', publisher: 'meta-publisher', location: 'meta-location',
        edition: 'meta-edition', journal: 'meta-journal', volume: 'meta-volume', issue: 'meta-issue',
        pages: 'meta-pages', isbn: 'meta-isbn', doi: 'meta-doi', source_url: 'meta-source-url',
        abstract: 'meta-abstract', thumb_page: 'meta-thumb-page', author_text: 'meta-author-text',
    };
    Object.keys(fields).forEach((key) => {
        const el = panel.querySelector('#' + fields[key]);
        if (el) draft[key] = el.value;
    });
    const videoUrl = panel.querySelector('#meta-video-url');
    if (videoUrl) draft.source_url = videoUrl.value;
    if (typeof prksVueCaptureWorkMetaDraft === 'function') prksVueCaptureWorkMetaDraft(ownerCtx);
    ownerCtx.ui.workMetaDraft = draft;
}

/**
 * Work metadata leave answer. Captures the open form and asks
 * prksWorkMetaDraftIsDirty. The styled confirm stays Keep editing /
 * Discard changes. Retires when the Vue metadata editor registers this probe.
 */
function prksAssessWorkMetadataLeave(ctx) {
    const prevRoute = ctx && ctx.lastResolvedRoute;
    if (!ctx || !ctx.ui || !prevRoute || prevRoute.name !== 'work' || ctx.ui.workDetailsMode !== 'metadata') {
        return null;
    }
    const work = ctx.getEntity ? ctx.getEntity('work') : null;
    if (!work) return null;
    if (typeof prksCaptureWorkMetaDraft === 'function') prksCaptureWorkMetaDraft(ctx);
    if (typeof prksWorkMetaDraftIsDirty !== 'function' || !prksWorkMetaDraftIsDirty(ctx, work)) return null;
    if (typeof prksConfirmUnsavedRouteLeave !== 'function') {
        return { status: 'rejected-unsaved-edit', feature: 'work-metadata' };
    }
    return prksConfirmUnsavedRouteLeave({
        message: prksI18n.t('panel.metadata.discardWork'),
    }).then(function (ok) {
        return ok ? null : { status: 'rejected-unsaved-edit', feature: 'work-metadata' };
    });
}
window.prksAssessWorkMetadataLeave = prksAssessWorkMetadataLeave;
if (typeof prksTabLeave !== 'undefined' && prksTabLeave && typeof prksTabLeave.registerProbe === 'function') {
    prksTabLeave.registerProbe({
        id: 'work-metadata',
        order: 30,
        assess: prksAssessWorkMetadataLeave,
    });
}

function prksBindWorkMetaDraftEditor(ownerCtx, work) {
    if (!ownerCtx || !ownerCtx.ui || ownerCtx.ui.workDetailsMode !== 'metadata') return;
    const panel = document.getElementById('panel-content');
    if (!prksRightPanelOwnedBy(ownerCtx, panel)) return;
    const editorRoot = panel.querySelector('.work-meta-editor');
    const capture = () => prksCaptureWorkMetaDraft(ownerCtx);
    panel.querySelectorAll('.work-meta-editor input, .work-meta-editor textarea').forEach((el) => {
        el.addEventListener('input', capture);
        el.addEventListener('change', capture);
    });
    const date = panel.querySelector('#meta-date');
    const dateError = panel.querySelector('#meta-date-error');
    if (date && dateError) {
        const clearDateError = () => {
            /* One chrome.fieldError slot serves every field. This listener is
             * only for Published Date, so it must not drop a thumbnail error. */
            if (typeof prksVueWorkMetadataEditorOwns === 'function' &&
                prksVueWorkMetadataEditorOwns(ownerCtx)) {
                if (typeof prksVueSetWorkMetadataFieldError === 'function') {
                    prksVueSetWorkMetadataFieldError('published_date', '');
                }
                return;
            }
            date.removeAttribute('aria-invalid');
            dateError.textContent = '';
        };
        date.addEventListener('input', clearDateError);
        date.addEventListener('change', clearDateError);
    }
    /* Bind the capture-on-click listener to the ephemeral editor root itself, not the
     * persistent #panel-content. Repeated editor mount/cancel/render cycles replace
     * panel.innerHTML, which discards editorRoot and its listeners along with it; a listener
     * on #panel-content itself would instead accumulate one per cycle and retain old
     * TabContexts via its closure indefinitely. */
    if (editorRoot) {
        editorRoot.addEventListener('click', () => window.setTimeout(capture, 0));
    }
}

function prksDismissWorkMetadataEditor() {
    if (typeof prksVueDismissWorkMetadataEditor === 'function') prksVueDismissWorkMetadataEditor();
}

function prksMountWorkMetaEditor(ownerCtx, work) {
    if (!ownerCtx || !work || !prksRightPanelOwnedBy(ownerCtx)) return;
    if (prksWorkDetailsMode(ownerCtx, work) !== 'metadata') return;
    prksBeginWorkMetaSession(ownerCtx, work);
    const sourceKind = typeof prksInferWorkSourceKind === 'function' ? prksInferWorkSourceKind(work) : '';
    if (typeof prksVuePresentWorkMetadataEditor === 'function') {
        prksVuePresentWorkMetadataEditor(ownerCtx, sourceKind);
    }
    prksBindWorkMetaDraftEditor(ownerCtx, work);
    const panel = document.getElementById('panel-content');
    if (panel && typeof prksBindAutosizeTextareas === 'function') prksBindAutosizeTextareas(panel);
    if (typeof prksMountWorkMetadataEditor === 'function') prksMountWorkMetadataEditor(ownerCtx, work.id, { editing: true });
    if (typeof prksMountWorkSourceEditor === 'function') prksMountWorkSourceEditor(ownerCtx, work.id, { editing: true });
    if (typeof prksMountWorkRoleEditor === 'function') prksMountWorkRoleEditor(ownerCtx, work.id, { editable: true });
}

function toggleWorkMetaEdit(isEditing) {
    const ownerCtx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    void toggleWorkMetaEditForContext(ownerCtx, isEditing);
}

/* A pending durable edit that has not been read out of IndexedDB yet is
 * indistinguishable from no pending edit at all. Building the metadata draft
 * from that would show the user stale text after a reload and then ask whether
 * to discard changes they had already saved -- so the one path that must be
 * correct rather than merely fast waits for the hydration ALREADY in flight.
 * Never a second read, never a poll, and no wait once it has settled. */
function prksAwaitPendingWorkMetadata() {
    if (typeof prksPendingWorkMetadataSettled !== 'function' ||
        typeof prksEnsurePendingWorkMetadata !== 'function' ||
        prksPendingWorkMetadataSettled()) {
        return null;
    }
    return prksEnsurePendingWorkMetadata();
}

async function prksSetWorkDetailsMode(mode, focusTarget) {
    const ownerCtx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const work = ownerCtx && ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
    const next = ['view', 'metadata', 'people', 'tags'].includes(mode) ? mode : 'view';
    if (!ownerCtx || !ownerCtx.ui || !work || !prksOwnerTabIsFocused(ownerCtx)) return;
    if (prksPanelTab !== 'details') prksChooseRightPanelTab('details');
    prksCaptureWorkMetaDraft(ownerCtx);
    ownerCtx.ui.workDetailsMode = next;
    if (next === 'metadata') {
        if (ownerCtx.ui.workMetaDraftWorkId !== String(work.id) || !ownerCtx.ui.workMetaDraft) {
            const hydration = prksAwaitPendingWorkMetadata();
            if (hydration) {
                await hydration;
                // Anything could have changed across that await.
                if (!ownerCtx.ui || ownerCtx.destroyed || ownerCtx.ui.workDetailsMode !== 'metadata' ||
                    !prksOwnerTabIsFocused(ownerCtx)) return;
                const current = ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
                if (!current || current.id !== work.id) return;
            }
            prksBeginWorkMetaSession(ownerCtx, work);
        }
    } else if (next !== 'metadata') {
        prksEndWorkMetaSession(ownerCtx);
    }
    if (typeof updatePanelContent === 'function') updatePanelContent('details');
    if (!focusTarget) return;
    // Let the active panel mount its Vue controls before transferring focus.
    requestAnimationFrame(() => {
        const panel = document.getElementById('panel-content');
        const wanted = () => !ownerCtx.destroyed && prksOwnerTabIsFocused(ownerCtx) &&
            ownerCtx.ui.workDetailsMode === next && ownerCtx.getEntity('work')?.id === work.id;
        const targetOf = () => focusTarget === 'status'
            ? panel.querySelector('[data-prks-role="work-status-editor"] [aria-checked="true"]:enabled') ||
                panel.querySelector('[data-prks-role="work-status-editor"]')
            : focusTarget === 'tags' ? panel.querySelector('#work-tag-search')
            : focusTarget === 'people' ? panel.querySelector('.work-link-person-btn')
            : focusTarget === 'back-tags' ? panel.querySelector('[data-work-focus="tags"]')
            : panel.querySelector('[data-work-focus="people"]');
        if (!panel || !wanted()) return;
        const active = document.activeElement;
        if (active && active !== document.body && !panel.contains(active)) return;
        const target = targetOf();
        if (!target) return;
        target.scrollIntoView({ block: 'nearest' });
        if (!target.disabled) {
            target.focus({ preventScroll: true });
            return;
        }

        // People and tags need their revision before accepting input. Wait on
        // their card, also when the panel is painted again in the meantime, and
        // stop if the user tabs away or closes it.
        let card = null;
        const waitOnCard = control => {
            card = control.closest('.doc-meta-card');
            if (!card) return;
            card.tabIndex = -1;
            card.focus({ preventScroll: true });
        };
        waitOnCard(target);
        if (!card) return;
        const ready = new MutationObserver(() => {
            const repainted = !card.isConnected && document.activeElement === document.body;
            if (!wanted() || (document.activeElement !== card && !repainted)) {
                ready.disconnect();
                return;
            }
            const control = targetOf();
            if (!control) return;
            if (control.disabled) {
                if (repainted) waitOnCard(control);
                return;
            }
            ready.disconnect();
            control.focus();
        });
        ready.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    });
}
window.prksSetWorkDetailsMode = prksSetWorkDetailsMode;

async function prksCancelWorkMetaEdit() {
    const ownerCtx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const work = ownerCtx && ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
    if (!ownerCtx || !ownerCtx.ui || !work) return;
    prksCaptureWorkMetaDraft(ownerCtx);
    if (prksWorkMetaDraftIsDirty(ownerCtx, work)) {
        const confirmed = await prksConfirmUnsavedRouteLeave({ message: prksI18n.t('panel.metadata.discardWork') });
        if (!confirmed) return;
    }
    if (!ownerCtx.ui || ownerCtx.destroyed || ownerCtx.ui.workDetailsMode !== 'metadata') return;
    const current = ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
    if (!current || String(current.id) !== String(work.id)) return;
    if (!prksOwnerTabIsFocused(ownerCtx)) {
        prksEndWorkMetaSession(ownerCtx);
        ownerCtx.ui.workDetailsMode = 'view';
        return;
    }
    await toggleWorkMetaEditForContext(ownerCtx, false);
}
window.prksCancelWorkMetaEdit = prksCancelWorkMetaEdit;

async function toggleWorkMetaEditForContext(ownerCtx, isEditing) {
    if (!ownerCtx || !prksOwnerTabIsFocused(ownerCtx)) return;
    const _cw = ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
    if (_cw) {
        if (!ownerCtx.ui) return;
        if (isEditing) {
            ownerCtx.ui.workDetailsMode = 'metadata';
            if (ownerCtx.ui.workMetaDraftWorkId !== String(_cw.id) || !ownerCtx.ui.workMetaDraft) {
                const hydration = prksAwaitPendingWorkMetadata();
                if (hydration) {
                    await hydration;
                    if (!ownerCtx.ui || ownerCtx.destroyed || !prksOwnerTabIsFocused(ownerCtx)) return;
                    const current = ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
                    if (!current || current.id !== _cw.id) return;
                }
                prksBeginWorkMetaSession(ownerCtx, _cw);
            }
        } else {
            prksEndWorkMetaSession(ownerCtx);
            ownerCtx.ui.workDetailsMode = 'view';
        }
        const panel = prksPrepareRightPanelReplace(ownerCtx);
        if (panel) {
            prksDismissWorkMetadataEditor();
            prksDismissWorkPanelRead();
            panel.innerHTML = prksWorkRightPanelStackHtml(_cw, ownerCtx.ui.workDetailsMode, ownerCtx);
            if (!isEditing) initPrksPrivateNotesEditor('work', _cw.id, ownerCtx);
            initWorkTagCombobox(_cw.id, ownerCtx);
            if (!isEditing && typeof mountPlaylistAttachControls === 'function') {
                void mountPlaylistAttachControls(_cw, ownerCtx);
            }
            if (!isEditing && typeof mountFolderAttachControlsForWork === 'function') {
                void mountFolderAttachControlsForWork(_cw, ownerCtx);
            }
            if (typeof initWorkDetailRightPanelActions === 'function') {
                initWorkDetailRightPanelActions(_cw, ownerCtx);
            }
            if (isEditing) {
                prksMountWorkMetaEditor(ownerCtx, _cw);
            }
            if (!isEditing) prksBindAutosizeTextareas(panel);
            prksPublishWorkPanelRead(ownerCtx, _cw);
        }
        if (ownerCtx.ui) ownerCtx.ui.rightPanelTab = 'details';
    }
}

/* `submitWorkMetaEdit()` and its post-save settle helper are gone. Every
 * user-editable Work metadata value they used to PATCH now belongs to a
 * durable save group -- Identity, Progress, Video source and Bibliographic
 * details -- so the editor has no online-only mutation path left. The last
 * version of that function sent an EMPTY payload, which is what finishing
 * the program looks like from the inside.
 */

/**
 * The card-shaped subset of a Work that a pending role intent carries.
 *
 * Bounded on purpose: the whole Work record holds an abstract that can reach a
 * megabyte, and no card renders it. What is here is what a Work card and the
 * credit line read.
 */
function prksWorkCardSummaryForRoleIntent(work, workId) {
    if (!work || String(work.id || '') !== String(workId || '')) return null;
    const fields = ['id', 'title', 'doc_type', 'status', 'year', 'published_date',
        'author_text', 'file_path', 'source_kind', 'source_url', 'thumb_url',
        'thumb_page', 'linked_authors', 'primary_author', 'primary_editor',
        'linked_people', 'folder_id', 'created_at', 'last_opened_at'];
    const out = {};
    fields.forEach((key) => {
        if (Object.prototype.hasOwnProperty.call(work, key)) out[key] = work[key];
    });
    return out;
}

function prksWorkHasRoleLink(roles, personId, roleType) {
    const pid = String(personId || '').trim();
    const rt = String(roleType || '').trim();
    if (!pid || !rt || !Array.isArray(roles)) return false;
    return roles.some(
        (r) =>
            String(r.person_id || r.id || '').trim() === pid &&
            String(r.role_type || '').trim() === rt
    );
}

/** Linked persons on the work details panel, grouped by role (order follows DB order_index). */

/** Linked persons on the work details panel, grouped by role (order follows DB order_index). */
function buildWorkLinkedPersonsHtml(work, options = {}) {
    const editable = !!options.editable;
    if (!work.roles || work.roles.length === 0) {
        return `<p class="meta-row work-linked-persons__empty">${escapeHtml(prksI18n.t('panel.roles.none'))}</p>`;
    }
    const wid = String(work.id || '').trim();
    const roleOrder = [];
    const groups = Object.create(null);
    for (const r of work.roles) {
        const rt = (r.role_type && String(r.role_type).trim()) || 'Linked';
        if (!groups[rt]) {
            groups[rt] = [];
            roleOrder.push(rt);
        }
        groups[rt].push(r);
    }
    return roleOrder
        .map((rt) => {
            const chips = groups[rt]
                .map((a) => {
                    const display = prksRoleDisplayName(a) || 'Person';
                    const canonical = prksPersonCanonicalName(a) || display;
                    const safePersonId = encodeURIComponent(String(a.id || ''));
                    const pid = String(a.id || '').trim();
                    const oi =
                        a.order_index != null && a.order_index !== ''
                            ? String(a.order_index)
                            : '0';
                    const roleAttr = escapeHtml(rt);
                    const titleAttr =
                        display !== canonical
                            ? ` title="Profile: ${escapeHtml(canonical)}"`
                            : '';
                    const controls = editable
                        ? `<button type="button" class="work-linked-persons__edit-credit" aria-label="Edit name on this file" data-work-id="${escapeHtml(wid)}" data-person-id="${escapeHtml(pid)}" data-role-type="${roleAttr}" data-order-index="${escapeHtml(oi)}" data-display-name="${escapeHtml(display)}" data-canonical-name="${escapeHtml(canonical)}" data-prks-action="work-role-credit-edit">${typeof prksIcon === 'function' ? prksIcon('pencil', { size: 'sm' }) : '✎'}</button><button type="button" class="work-linked-persons__unlink" aria-label="Remove link from this file" data-work-id="${escapeHtml(wid)}" data-person-id="${escapeHtml(pid)}" data-role-type="${roleAttr}" data-order-index="${escapeHtml(oi)}" data-prks-action="work-role-unlink">×</button>`
                        : '';
                    return `<span class="work-linked-persons__chip tag"><a class="work-linked-persons__chip-link" href="#/people/${safePersonId}"${titleAttr}>${typeof prksIcon === 'function' ? prksIcon('user', { size: 'sm' }) : ''} ${escapeHtml(display)}</a>${controls}</span>`;
                })
                .join(' ');
            return `<div class="work-linked-persons__role"><h4 class="work-linked-persons__role-title">${escapeHtml(rt)}</h4><div class="tag-cloud">${chips}</div></div>`;
        })
        .join('');
}

/**
 * Unlink a Person from this file, durably.
 *
 * No offline guard and no direct DELETE: the operation is written locally
 * first whether or not the server is reachable, and the same path runs online.
 * A semantic action that is durable offline and a direct API call online is
 * two mutation boundaries for one decision, and only one of them advances the
 * relationship revision other devices measure staleness against.
 */
function prksWorkRoleUnlinkFileLabel(btn, workId, ownerCtx) {
    const fromBtn = btn && (btn.getAttribute('data-work-title') || '').trim();
    if (fromBtn) return fromBtn;
    const work = ownerCtx && ownerCtx.getEntity ? ownerCtx.getEntity('work') : null;
    if (work && String(work.id) === String(workId) && work.title) return String(work.title).trim();
    const person = ownerCtx && ownerCtx.getEntity ? ownerCtx.getEntity('person') : null;
    const rows = person && Array.isArray(person.works) ? person.works : [];
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row && String(row.id) === String(workId) && row.title) return String(row.title).trim();
    }
    return '';
}

function prksWorkRoleUnlinkMessage(fileLabel, roleType) {
    const file = fileLabel || prksI18n.t('panel.roles.thisFile');
    const role = roleType
        ? (typeof prksRoleLabel === 'function' ? prksRoleLabel(roleType) : roleType)
        : prksI18n.t('panel.roles.thisRole');
    return prksI18n.t('panel.roles.unlinkMessage', { file, role });
}

/**
 * Re-read after the unmounted base fetch. A Person page has no role editor,
 * so that fetch is another await. The confirming pane's route, entity, and
 * generation are the fence; a Work page fences the captured Work owner.
 */
function prksWorkRoleUnlinkSessionStill(ctx, generation, routeName, personId, workId) {
    if (!ctx || ctx.destroyed) return false;
    if (typeof ctx.isCurrent !== 'function' || !ctx.isCurrent(generation)) return false;
    if (routeName === 'person') {
        const person = ctx.getEntity ? ctx.getEntity('person') : null;
        if (!person || String(person.id) !== String(personId)) return false;
        const route = ctx.lastResolvedRoute || ctx.route;
        if (!route || route.name !== 'person' || !route.params) return false;
        return String(route.params.personId || '') === String(personId);
    }
    const openedOnWorkId = routeName === 'work' ? workId : '';
    return typeof prksWorkRoleIntentStill === 'function' &&
        prksWorkRoleIntentStill(ctx, generation, workId, openedOnWorkId);
}

async function prksRemoveWorkRoleLink(btn) {
    if (!btn) return;
    const workId = (btn.getAttribute('data-work-id') || '').trim();
    const personId = (btn.getAttribute('data-person-id') || '').trim();
    const roleType = (btn.getAttribute('data-role-type') || '').trim();
    if (!workId || !personId || !roleType) {
        await prksAlertMessage(prksI18n.t('panel.roles.missing'), prksI18n.t('common.dialogTitle.error'));
        return;
    }
    const ownerCtx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const generation = ownerCtx && ownerCtx.generation;
    const route = ownerCtx && (ownerCtx.lastResolvedRoute || ownerCtx.route);
    const routeName = route && route.name;
    const entityType = routeName === 'person' ? 'person' : (routeName === 'work' ? 'work' : '');
    const entityId = entityType === 'person' ? personId : workId;
    const fileLabel = prksWorkRoleUnlinkFileLabel(btn, workId, ownerCtx);
    const confirmed = await prksConfirmDestructive({
        title: prksI18n.t('panel.roles.unlinkTitle'),
        message: prksWorkRoleUnlinkMessage(fileLabel, roleType),
        confirmLabel: prksI18n.t('common.action.remove'),
    });
    if (!confirmed) return;
    if (
        entityType &&
        typeof prksTabContextOwnsEntityRoute === 'function' &&
        !prksTabContextOwnsEntityRoute(ownerCtx, generation, entityType, entityId, routeName)
    ) return;
    const openedOnWorkId = entityType === 'work' ? workId : '';
    if (!prksWorkRoleIntentStill(ownerCtx, generation, workId, openedOnWorkId)) return;
    const result = await prksSaveWorkPersonRoleDurably(
        workId, personId, roleType, null, null, null,
        function () {
            return prksWorkRoleUnlinkSessionStill(
                ownerCtx, generation, routeName, personId, workId);
        });
    if (result.code === 'stale') return;
    if (result.code === 'unavailable') {
        await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.unavailable'),
            prksI18n.t('createForms.roleLink.unavailableTitle'));
    } else if (result.code === 'busy') {
        await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.busy'), prksI18n.t('createForms.roleLink.busyTitle'));
    } else if (result.code === 'dependency-failed') {
        await prksAlertMessage(prksI18n.t('createForms.roleLink.failure.dependencyFailed'), prksI18n.t('panel.roles.removeFailedTitle'));
    } else if (result.code !== 'saved') {
        await prksAlertMessage(prksI18n.t('panel.roles.removeFailed'), prksI18n.t('common.dialogTitle.error'));
    }
}

/** A compact action shows only its icon; others keep a visible label. */
function prksWorkSectionAction(mode, icon, label, focusTarget, compact) {
    const name = escapeHtml(label);
    const glyph = typeof prksIcon === 'function' ? prksIcon(icon, { size: 'nav' }) : '';
    const size = compact ? 'prks-btn--compact' : 'prks-btn--sm';
    const named = compact ? ` title="${name}" aria-label="${name}"` : '';
    return `<button type="button" class="prks-btn prks-btn--secondary ${size}"
        data-prks-action="work-details-mode" data-prks-action-arg="${escapeHtml(mode)}"
        data-work-focus="${escapeHtml(focusTarget || '')}"${named}>
        ${glyph}<span class="prks-btn__label">${name}</span></button>`;
}

function prksWorkPanelViewShellHtml(work, parts) {
    const yearRow = parts && work.year
        ? `<p class="meta-row"><strong>${escapeHtml(prksI18n.t('work.panel.year'))}</strong> ${escapeHtml(work.year)}</p>`
        : '';
    const publishedRow = parts && parts.showPublishedDate && work.published_date
        ? `<p class="meta-row"><strong>${escapeHtml(prksI18n.t('work.panel.published'))}</strong> ${escapeHtml(typeof prksFormatPublishedForDisplay === 'function' ? prksFormatPublishedForDisplay(work.published_date) : work.published_date)}</p>`
        : '';
    const originalUrl = parts && parts.originalUrlPdf
        ? prksExternalUrlRowHtml(prksI18n.t('work.panel.sourceUrl'), parts.originalUrlPdf)
        : '';
    const abstractRow = work.abstract
        ? `<p class="meta-row"><strong>${escapeHtml(prksI18n.t('work.panel.abstract'))}</strong> ${escapeHtml(work.abstract)}</p>`
        : '';
    const emptyRow = parts && !parts.hasMetadata
        ? `<p class="meta-row meta-row--muted-italic" data-prks-role="work-meta-empty">${escapeHtml(prksI18n.t('work.panel.noMetadata'))}</p>`
        : '';
    return `
        <div data-prks-role="work-panel-summary">${parts.stateSummaryHtml || ''}</div>
        <div class="doc-meta-card">
            <div class="card-heading-row">
                <h3>${escapeHtml(prksI18n.t('work.panel.titleHeading'))}</h3>
                ${prksWorkSectionAction('metadata', 'pencil', prksI18n.t('work.panel.editMetadata'), '', true)}
            </div>
            <div data-prks-role="work-panel-identity">
                <p class="card-title">${escapeHtml(work.title)}</p>
                <div class="card-heading-row card-heading-row--wrap">
                    <span class="meta-row">${escapeHtml(prksI18n.t('work.panel.status'))}</span>
                    <span class="status-badge ${parts.statusClass}">${parts.statusIconHtml}${escapeHtml(parts.statusText)}</span>
                </div>
                <div class="card-heading-row card-heading-row--wrap">
                    <span class="meta-row">${escapeHtml(prksI18n.t('work.panel.docType'))}</span>
                    ${typeof prksDocTypeBadgeHtml === 'function' ? prksDocTypeBadgeHtml(work.doc_type) : ''}
                </div>
            </div>
        </div>
        <details class="doc-meta-card work-details-metadata">
            <summary><span>${escapeHtml(prksI18n.t('work.panel.metadata'))}</span><span class="meta-row">${escapeHtml(prksI18n.t('work.panel.bibliographic'))}</span></summary>
            <div class="work-details-metadata__body">
            <div data-prks-role="work-panel-dates">${yearRow}${publishedRow}</div>
            <div id="work-bib-rows" data-prks-role="work-bib-rows">${prksWorkBibRowsHtml(work)}</div>
            <div data-prks-role="work-panel-source">${originalUrl}${abstractRow}${emptyRow}</div>
            <div data-prks-role="work-panel-citation"></div>
            <button type="button" class="prks-btn prks-btn--secondary prks-btn--sm copy-bibtex-btn" aria-live="polite">${typeof prksIcon === 'function' ? prksIcon('copy', { size: 'sm' }) : ''} ${escapeHtml(prksI18n.t('work.panel.copyBibtex'))}</button>
            </div>
        </details>
        <div class="doc-meta-card">
            <div class="card-heading-row card-heading-row--wrap">
                <h3>${escapeHtml(prksI18n.t('work.panel.linkedPersons'))}</h3>
                ${prksWorkSectionAction('people', 'users', prksI18n.t('work.panel.manageRelationships'), 'people')}
            </div>
            <div class="work-linked-persons-by-role" data-prks-role="work-people-read">${buildWorkLinkedPersonsHtml(typeof prksEffectiveWorkDetailRoles === 'function' ? prksEffectiveWorkDetailRoles(work) : work, { editable: false })}</div>
            <div class="meta-row" data-prks-role="work-people-sync" aria-live="polite"></div>
        </div>
        <div data-prks-role="work-panel-arguments"></div>
        <div data-prks-role="work-panel-passages"></div>
        <div data-prks-role="work-panel-projects"></div>
        <div class="doc-meta-card">
            <div class="card-heading-row card-heading-row--wrap"><h3>${escapeHtml(prksI18n.t('work.panel.tags'))}</h3>${prksWorkSectionAction('tags', 'tag', prksI18n.t('work.panel.manageTags'), 'tags')}</div>
            <div id="work-tags-list" class="tag-cloud work-tags-list" data-prks-role="work-tags-read">${renderWorkTagsChips(work, { editable: false })}</div>
        </div>
        <details class="doc-meta-card work-details-advanced">
            <summary>${escapeHtml(prksI18n.t('work.panel.more'))}</summary>
            <button type="button" class="prks-btn prks-btn--secondary merge-work-btn" title="${escapeHtml(prksI18n.t('work.panel.mergeTitle'))}">${escapeHtml(prksI18n.t('work.panel.merge'))}</button>
            <button type="button" class="prks-btn prks-btn--danger delete-work-btn" title="${escapeHtml(prksI18n.t('work.panel.deleteTitle'))}">${typeof prksIcon === 'function' ? prksIcon('trash', { size: 'sm' }) : ''} ${escapeHtml(prksI18n.t('work.panel.delete'))}</button>
        </details>
    `;
}

/** The line under the Folder card: status, type, Folder and counts. */
function prksWorkStateSummaryHtml(work) {
    if (typeof prksStateSummaryHtml !== 'function') return '';
    const { roles } = typeof prksEffectiveWorkDetailRoles === 'function' ? prksEffectiveWorkDetailRoles(work) : work;
    const folderTitle = work.folder_title || (work.folder && work.folder.title) || '';
    const folderId = work.folder_id || (work.folder && work.folder.id) || '';
    const docType = typeof prksDocTypeMeta === 'function'
        ? prksDocTypeMeta(work.doc_type).label : String(work.doc_type || '');
    return prksStateSummaryHtml({
        parts: [
            String(work.status || '').trim() || 'Not Started',
            docType || null,
            folderTitle && folderId
                ? { text: folderTitle, href: '#/folders/' + encodeURIComponent(String(folderId)) }
                : folderTitle || null,
            Array.isArray(roles) ? prksI18n.t('work.panel.peopleCount', { count: roles.length }) : null,
            Array.isArray(work.tags) ? { text: prksWorkTagCountText(work.tags), name: 'tags' } : null,
        ],
    });
}

function prksWorkTagCountText(tags) {
    return prksI18n.t('work.panel.tagCount', { count: tags.length });
}

/** The tag editor changes the tags; the rest of the line stays as painted. */
function prksRepaintWorkTagCount(panel, tags) {
    const count = panel.querySelector('[data-prks-summary-part="tags"]');
    if (count) count.textContent = prksWorkTagCountText(tags);
}

function renderWorkMetaTab(work, mode = 'view') {
    const managingPeople = mode === 'people';
    const managingTags = mode === 'tags';
    /* The synchronized rows below are repainted from the overlay by the
     * metadata editor module, but the Original URL row is rendered HERE, from
     * this Work -- and `source_url` is a synchronized field. Rendering it from
     * the acknowledged record would hide a pending provenance edit and, worse,
     * point the link at the address the user just replaced. Same overlay,
     * same answer. */
    if (typeof prksEffectiveWorkSync === 'function') work = prksEffectiveWorkSync(work);

    const renderRow = (label, val) =>
        val ? `<p class="meta-row"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(val)}</p>` : '';
    const showPublishedDate = !(work.year && String(work.year).trim());
    const inferredKindView = typeof prksInferWorkSourceKind === 'function' ? prksInferWorkSourceKind(work) : '';
    const originalUrlPdf = inferredKindView === 'pdf' ? String(work.source_url || '').trim() : '';
    const statusRaw = String(work.status || '').trim();
    const statusText = statusRaw || 'Not Started';
    const statusClass = statusText.replace(/[^A-Za-z0-9 ]+/g, ' ').trim().replace(/\s+/g, ' ');
    const statusIconHtml =
        typeof prksProgressStatusIconHtml === 'function'
            ? prksProgressStatusIconHtml(statusText, { className: 'status-badge__icon', size: 'sm' })
            : '';
    const hasMetadata =
        work.year ||
        (showPublishedDate && work.published_date) ||
        work.publisher ||
        work.location ||
        work.edition ||
        work.journal ||
        work.volume ||
        work.issue ||
        work.pages ||
        work.isbn ||
        work.doi ||
        work.abstract ||
        originalUrlPdf;

    if (!managingPeople && !managingTags) {
        return prksWorkPanelViewShellHtml(work, {
            stateSummaryHtml: prksWorkStateSummaryHtml(work),
            statusText,
            statusClass,
            statusIconHtml,
            showPublishedDate,
            originalUrlPdf,
            hasMetadata,
        });
    }

    return `
        ${prksWorkStateSummaryHtml(work)}
        <div class="doc-meta-card">
            <div class="card-heading-row">
                <h3>${escapeHtml(prksI18n.t('work.panel.titleHeading'))}</h3>
                ${prksWorkSectionAction('metadata', 'pencil', prksI18n.t('work.panel.editMetadata'), '', true)}
            </div>
            <p class="card-title">${escapeHtml(work.title)}</p>
            <div class="card-heading-row card-heading-row--wrap">
                <span class="meta-row">${escapeHtml(prksI18n.t('work.panel.status'))}</span>
                <button type="button" class="prks-btn prks-btn--ghost prks-btn--sm work-status-shortcut" data-prks-action="work-details-mode" data-prks-action-arg="metadata" data-work-focus="status" title="${escapeHtml(prksI18n.t('work.panel.editStatus'))}">
                    <span class="prks-sr-only">${escapeHtml(prksI18n.t('work.panel.editStatus'))}</span>
                    <span class="status-badge ${statusClass}">${statusIconHtml}${escapeHtml(statusText)}</span>
                </button>
            </div>
            <div class="card-heading-row card-heading-row--wrap">
                <span class="meta-row">${escapeHtml(prksI18n.t('work.panel.docType'))}</span>
                ${typeof prksDocTypeBadgeHtml === 'function' ? prksDocTypeBadgeHtml(work.doc_type) : ''}
            </div>
        </div>
        <details class="doc-meta-card work-details-metadata">
            <summary><span>${escapeHtml(prksI18n.t('work.panel.metadata'))}</span><span class="meta-row">${escapeHtml(prksI18n.t('work.panel.bibliographic'))}</span></summary>
            <div class="work-details-metadata__body">
            ${renderRow(prksI18n.t('work.panel.yearLabel'), work.year)}
            ${showPublishedDate ? renderRow(prksI18n.t('work.panel.publishedLabel'), typeof prksFormatPublishedForDisplay === 'function' ? prksFormatPublishedForDisplay(work.published_date) : work.published_date) : ''}
            <div id="work-bib-rows" data-prks-role="work-bib-rows">${prksWorkBibRowsHtml(work)}</div>
            ${
                originalUrlPdf
                    ? prksExternalUrlRowHtml(prksI18n.t('work.panel.sourceUrl'), originalUrlPdf)
                    : ''
            }
            ${renderRow(prksI18n.t('work.panel.abstractLabel'), work.abstract)}
            ${!hasMetadata ? `<p class="meta-row meta-row--muted-italic" data-prks-role="work-meta-empty">${escapeHtml(prksI18n.t('work.panel.noMetadata'))}</p>` : ''}
            <button type="button" class="prks-btn prks-btn--secondary prks-btn--sm copy-bibtex-btn" aria-live="polite">${typeof prksIcon === 'function' ? prksIcon('copy', { size: 'sm' }) : ''} ${escapeHtml(prksI18n.t('work.panel.copyBibtex'))}</button>
            </div>
        </details>
        <div class="doc-meta-card">
            <div class="card-heading-row card-heading-row--wrap">
                <h3>${escapeHtml(prksI18n.t('work.panel.linkedPersons'))}</h3>
                ${managingPeople ? prksWorkSectionAction('view', 'check', prksI18n.t('work.panel.done'), 'back-people') : prksWorkSectionAction('people', 'users', prksI18n.t('work.panel.manageRelationships'), 'people')}
            </div>
            ${managingPeople ? `<button type="button" class="prks-btn prks-btn--secondary prks-btn--sm work-link-person-btn" disabled data-prks-action="open-modal" data-prks-action-arg="role-modal" title="${escapeHtml(prksI18n.t('work.panel.linkPersonTitle'))}">${escapeHtml(prksI18n.t('work.panel.linkPerson'))}</button>` : ''}
            <div class="work-linked-persons-by-role">${buildWorkLinkedPersonsHtml(typeof prksEffectiveWorkDetailRoles === 'function' ? prksEffectiveWorkDetailRoles(work) : work, { editable: managingPeople })}</div>
            <div class="meta-row" data-prks-role="work-people-sync" aria-live="polite"></div>
        </div>
        <div class="doc-meta-card">
            <div class="card-heading-row card-heading-row--wrap"><h3>${escapeHtml(prksI18n.t('work.panel.tags'))}</h3>${managingTags ? prksWorkSectionAction('view', 'check', prksI18n.t('work.panel.done'), 'back-tags') : prksWorkSectionAction('tags', 'tag', prksI18n.t('work.panel.manageTags'), 'tags')}</div>
            <div id="work-tags-list" class="tag-cloud work-tags-list">${renderWorkTagsChips(work, { editable: managingTags })}</div>
            ${managingTags ? `<p class="tag-add-field__caption">${escapeHtml(prksI18n.t('common.addTag'))}</p>
            <div class="tag-add-shell combobox-container prks-panel-tag-picker">
                <div class="tag-add-shell__field">
                    ${typeof prksTagSearchIconHtml === 'function' ? prksTagSearchIconHtml() : '<span class="tag-add-shell__icon"></span>'}
                    <input type="text" id="work-tag-search" disabled class="tag-add-shell__input" placeholder="${escapeHtml(prksI18n.t('work.panel.tagSearch'))}" maxlength="120" autocomplete="off" aria-label="${escapeHtml(prksI18n.t('work.panel.tagSearchLabel'))}">
                    <button type="button" class="tag-add-shell__clear" aria-label="${escapeHtml(prksI18n.t('common.clearSearch'))}" title="${escapeHtml(prksI18n.t('common.clearSearch'))}">&times;</button>
                </div>
                <div id="work-tag-search-results" class="combobox-results combobox-results--tag-panel hidden"></div>
            </div>` : ''}
        </div>
        <details class="doc-meta-card work-details-advanced">
            <summary>${escapeHtml(prksI18n.t('work.panel.more'))}</summary>
            <button type="button" class="prks-btn prks-btn--secondary merge-work-btn" title="${escapeHtml(prksI18n.t('work.panel.mergeTitle'))}">${escapeHtml(prksI18n.t('work.panel.merge'))}</button>
            <button type="button" class="prks-btn prks-btn--danger delete-work-btn" title="${escapeHtml(prksI18n.t('work.panel.deleteTitle'))}">${typeof prksIcon === 'function' ? prksIcon('trash', { size: 'sm' }) : ''} ${escapeHtml(prksI18n.t('work.panel.delete'))}</button>
        </details>
    `;
}

function renderFolderDetailsPanel(folder) {
    if (!folder) return `<p class="meta-row">${escapeHtml(prksI18n.t('folders.panel.notFound'))}</p>`;
    const desc = (folder.description || '').trim() || prksI18n.t('folders.panel.noDescription');
    const parentEditing =
        !(typeof prksLibraryReadOnly === 'function' && prksLibraryReadOnly()) &&
        window.__prksFolderParentEdit &&
        typeof window.__prksFolderParentEdit === 'object' &&
        window.__prksFolderParentEdit[String(folder.id)] === true;
    const parentLine = folder.parent
        ? prksTHtml('folders.panel.parent', {
              folder: `<a href="#/folders/${encodeURIComponent(String(folder.parent.id || ''))}" class="route-sidebar__link">${escapeHtml(
                  folder.parent.title || folder.parent.id
              )}</a>`,
          })
        : escapeHtml(prksI18n.t('folders.panel.topLevel'));
    const children = Array.isArray(folder.children) ? folder.children : [];
    const childrenLine = children.length
        ? `<p class="meta-row">${prksTHtml('folders.panel.subfolders', {
              folders: children
                  .map(
                      (ch) =>
                          `<a href="#/folders/${encodeURIComponent(String(ch.id || ''))}" class="route-sidebar__link">${escapeHtml(
                              ch.title || ch.id
                          )}</a>`
                  )
                  .join(' · '),
          })}</p>`
        : `<p class="meta-row">${escapeHtml(prksI18n.t('folders.panel.noSubfolders'))}</p>`;
    const editing =
        window.__prksFolderDetailEditing &&
        typeof window.__prksFolderDetailEditing === 'object' &&
        window.__prksFolderDetailEditing[folder.id] === true;
    const editLabel = escapeHtml(editing ? prksI18n.t('folders.panel.done') : prksI18n.t('folders.panel.manageFiles'));
    const searchBlock = editing
        ? `
            <div class="tag-add-shell combobox-container folder-picker">
                <div class="tag-add-shell__field">
                    ${typeof prksTagSearchIconHtml === 'function' ? prksTagSearchIconHtml() : '<span class="tag-add-shell__icon"></span>'}
                    <input type="text" id="prks-folder-library-add-search" class="tag-add-shell__input" placeholder="${escapeHtml(prksI18n.t('folders.panel.searchFiles'))}" maxlength="300" autocomplete="off" aria-label="${escapeHtml(prksI18n.t('folders.panel.searchFilesLabel'))}">
                    <button type="button" class="tag-add-shell__clear folder-picker__clear" aria-label="${escapeHtml(prksI18n.t('common.clearSearch'))}">&times;</button>
                </div>
                <div id="prks-folder-library-results" class="combobox-results combobox-results--tag-panel hidden"></div>
            </div>
        `
        : '';
    return `
        <div class="doc-meta-card">
            <h3>${escapeHtml(prksI18n.t('folders.panel.heading'))}</h3>
            <p class="card-title">${escapeHtml(folder.title)}</p>
            <p class="meta-row">${escapeHtml(desc)}</p>
        </div>
        <div class="doc-meta-card">
            <div class="card-heading-row">
                <h3>${escapeHtml(prksI18n.t('folders.panel.hierarchy'))}</h3>
                <button type="button" class="prks-btn prks-btn--secondary" id="prks-folder-parent-edit-btn" aria-expanded="${
                    parentEditing ? 'true' : 'false'
                }">${escapeHtml(parentEditing ? prksI18n.t('folders.panel.done') : prksI18n.t('folders.panel.moveFolder'))}</button>
            </div>
            <p class="meta-row">${parentLine}</p>
            ${childrenLine}
            <div id="prks-folder-parent-edit-wrap" class="${parentEditing ? '' : 'hidden'}">
                <div class="tag-add-shell combobox-container folder-picker tag-add-shell--flush prks-inline-combobox-shell">
                    <div class="tag-add-shell__field">
                        ${typeof prksTagSearchIconHtml === 'function' ? prksTagSearchIconHtml() : '<span class="tag-add-shell__icon"></span>'}
                        <input type="text" id="prks-folder-parent-search" class="tag-add-shell__input" placeholder="${escapeHtml(prksI18n.t('folders.panel.searchDestination'))}" autocomplete="off" aria-label="${escapeHtml(prksI18n.t('folders.panel.searchDestinationLabel'))}">
                        <button type="button" class="tag-add-shell__clear folder-picker__clear" aria-label="${escapeHtml(prksI18n.t('common.clearSearch'))}">&times;</button>
                    </div>
                    <input type="hidden" id="prks-folder-parent-id" value="">
                    <div id="prks-folder-parent-results" class="combobox-results combobox-results--tag-panel hidden"></div>
                </div>
                <div id="prks-folder-parent-search-selection" class="meta-row folder-picker__selection"></div>
                <div class="prks-work-folder-controls">
                    <button type="button" class="prks-btn prks-btn--primary" id="prks-folder-parent-save-btn" disabled>${escapeHtml(prksI18n.t('folders.panel.moveHere'))}</button>
                    ${
                        folder.parent
                            ? `<button type="button" class="prks-btn prks-btn--secondary" id="prks-folder-parent-top-btn">${escapeHtml(prksI18n.t('folders.panel.makeTopLevel'))}</button>`
                            : ''
                    }
                </div>
                <p id="prks-folder-parent-status" class="meta-row meta-row--spaced" aria-live="polite"></p>
            </div>
        </div>
        <div class="doc-meta-card">
            <div class="card-heading-row">
                <h3>${escapeHtml(prksI18n.t('folders.panel.files'))}</h3>
                <button type="button" class="prks-btn prks-btn--secondary" id="prks-folder-library-edit-btn" aria-expanded="${editing ? 'true' : 'false'}">${editLabel}</button>
            </div>
            <p class="meta-row">${escapeHtml(prksI18n.t(editing ? 'folders.panel.searchHelp' : 'folders.panel.filesHelp'))}</p>
            ${searchBlock}
            <p id="prks-folder-library-status" class="meta-row meta-row--spaced" aria-live="polite"></p>
            <p id="prks-folder-library-outcome" class="meta-row" aria-live="polite"></p>
        </div>
        <div class="doc-meta-card">
            <h3>${escapeHtml(prksI18n.t('folders.panel.tags'))}</h3>
            <div id="folder-panel-tags-list" class="tag-cloud work-tags-list">${renderFolderTagsChipsHtml(folder)}</div>
            <p class="tag-add-field__caption">${escapeHtml(prksI18n.t('common.addTag'))}</p>
            <div class="tag-add-shell combobox-container prks-panel-tag-picker">
                <div class="tag-add-shell__field">
                    ${typeof prksTagSearchIconHtml === 'function' ? prksTagSearchIconHtml() : '<span class="tag-add-shell__icon"></span>'}
                    <input type="text" id="folder-tag-search" disabled class="tag-add-shell__input" placeholder="${escapeHtml(prksI18n.t('folders.panel.tagSearch'))}" maxlength="120" autocomplete="off" aria-label="${escapeHtml(prksI18n.t('work.panel.tagSearchLabel'))}">
                    <button type="button" class="tag-add-shell__clear" aria-label="${escapeHtml(prksI18n.t('common.clearSearch'))}" title="${escapeHtml(prksI18n.t('common.clearSearch'))}">&times;</button>
                </div>
                <div id="folder-tag-search-results" class="combobox-results combobox-results--tag-panel hidden"></div>
            </div>
        </div>
    `;
}

function renderFolderTagsChipsHtml(folder) {
    const tags = folder.tags || [];
    if (tags.length === 0) {
        return `<span class="work-tags-empty">${escapeHtml(prksI18n.t('common.noTags'))}</span>`;
    }
    return tags
        .map(
            (t) =>
                `<span class="tag work-tag-chip work-tag-chip--colored ${prksCssVarClass('--tag-accent', prksSafeTagColorCss(t.color))}" ` +
                `role="button" tabindex="0" data-tag-nav="${encodeURIComponent(t.name)}" ` +
                `data-prks-route="#/search?tag=${encodeURIComponent(t.name)}" ` +
                `data-prks-key-activate>` +
                `${escapeHtml(t.name)}` +
                `<button type="button" class="work-tag-remove" title="Remove tag" aria-label="Remove" data-folder-id="${escapeHtml(folder.id)}" data-tag-id="${escapeHtml(t.id)}">×</button>` +
                `</span>`
        )
        .join('');
}

window.renderFolderTagsChipsHtml = renderFolderTagsChipsHtml;

function escapeHtml(s) {
    if (typeof window.prksEscapeHtml === 'function') return window.prksEscapeHtml(s);
    if (s == null || s === '') return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* Stored colors are CSS values, not HTML: escaping quotes does not stop
 * semicolons or url(). Restrict the style attribute to CSS hex colors. */
function prksSafeTagColorCss(value) {
    const color = String(value == null ? '' : value).trim();
    return /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color) ? color : '#6d6cf7';
}

/* Render imported/synced URLs as links only when the destination is absolute
 * HTTP(S). Invalid/unsafe schemes remain visible as escaped plain text. */
function prksSafeHttpUrl(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    try {
        const parsed = new URL(raw);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '';
    } catch (_e) {
        return '';
    }
}

function prksExternalUrlRowHtml(label, value, compact = false) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    const href = prksSafeHttpUrl(raw);
    const html = href
        ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(raw)}</a>`
        : escapeHtml(raw);
    return `<p class="meta-row${compact ? ' meta-row--compact' : ''}"><strong>${escapeHtml(label)}:</strong> ${html}</p>`;
}

function prksEscapeAttr(s) {
    if (s == null || s === '') return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function prksSegmentedControlHtml(hiddenId, ariaLabel, labels, selectedValue, variant, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const labelsArr = Array.isArray(labels) ? labels : [];
    const fallback = labelsArr[0] || '';
    const selRaw = selectedValue != null ? String(selectedValue) : '';
    const sel = labelsArr.includes(selRaw) ? selRaw : fallback;
    const compact = !!opts.compact;
    const withRoleIcons = !!opts.withRoleIcons && variant === 'roles';
    const icons = !variant && opts.icons && typeof opts.icons === 'object' ? opts.icons : null;
    const shown = typeof opts.labelOf === 'function' ? opts.labelOf : (l) => l;
    const segMod =
        (variant === 'status'
            ? ' prks-segmented--status prks-segmented--single-row'
            : variant === 'roles'
              ? ' prks-segmented--roles' + (withRoleIcons ? ' prks-segmented--roles-icons' : '')
              : ' prks-segmented--normal' + (icons ? ' prks-segmented--icons' : '')) +
        (compact ? ' prks-segmented--compact' : '');
    const buttons = labelsArr
        .map((l) => {
            const active = l === sel ? ' prks-segmented__btn--active' : '';
            // role=radio requires aria-checked (not aria-pressed).
            const checked = l === sel ? 'true' : 'false';
            const tab = l === sel ? '0' : '-1';
            if (withRoleIcons) {
                const iconFn = typeof prksRoleTypeIconHtml === 'function' ? prksRoleTypeIconHtml : null;
                const shortFn = typeof prksRoleTypeShortLabel === 'function' ? prksRoleTypeShortLabel : null;
                const label = shortFn ? shortFn(l) : l;
                const iconHtml = iconFn
                    ? `<span class="prks-segmented__btn-icon">${iconFn(l, { size: 'sm' })}</span>`
                    : '';
                return `<button type="button" class="prks-segmented__btn${active}" data-value="${prksEscapeAttr(l)}" aria-checked="${checked}" tabindex="${tab}" role="radio" aria-label="${prksEscapeAttr(l)}">${iconHtml}<span class="prks-segmented__btn-label">${escapeHtml(label)}</span></button>`;
            }
            const titleAttr = variant === 'status' ? ` title="${prksEscapeAttr(l)}"` : '';
            if (variant === 'status') {
                const statusIcon =
                    typeof prksProgressStatusIconHtml === 'function'
                        ? prksProgressStatusIconHtml(l, { size: 'sm' })
                        : '';
                const iconWrap = statusIcon
                    ? `<span class="prks-segmented__btn-icon">${statusIcon}</span>`
                    : '';
                return `<button type="button" class="prks-segmented__btn${active}" data-value="${prksEscapeAttr(l)}" aria-checked="${checked}" tabindex="${tab}" role="radio" aria-label="${prksEscapeAttr(l)}"${titleAttr}>${iconWrap}<span class="prks-segmented__btn-label">${escapeHtml(l)}</span></button>`;
            }
            if (icons && icons[l] && typeof prksIcon === 'function') {
                return `<button type="button" class="prks-segmented__btn${active}" data-value="${prksEscapeAttr(l)}" aria-checked="${checked}" tabindex="${tab}" role="radio" aria-label="${prksEscapeAttr(shown(l))}" title="${prksEscapeAttr(shown(l))}"><span class="prks-segmented__btn-icon">${prksIcon(icons[l], { size: 'sm' })}</span>${opts.showLabels ? '<span class="prks-segmented__btn-label">' + escapeHtml(shown(l)) + '</span>' : ''}</button>`;
            }
            return `<button type="button" class="prks-segmented__btn${active}" data-value="${prksEscapeAttr(l)}" aria-checked="${checked}" tabindex="${tab}" role="radio"${titleAttr}>${escapeHtml(shown(l))}</button>`;
        })
        .join('');
    let wrapMod = variant === 'status' ? ' prks-segmented-wrap--status-row' : '';
    if (compact) wrapMod += ' prks-segmented-wrap--compact';
    const hiddenExtra = [
        opts.dataField ? ` data-field="${prksEscapeAttr(opts.dataField)}"` : '',
        opts.dataRole ? ` data-role="${prksEscapeAttr(opts.dataRole)}"` : '',
        // The hidden input IS the field control as far as the synchronized
        // metadata editor is concerned: it holds the value, and the buttons
        // are its presentation.
        opts.workField ? ` data-prks-work-field="${prksEscapeAttr(opts.workField)}"` : '',
    ].join('');
    return `<div class="prks-segmented-wrap${wrapMod}">
    <input type="hidden" id="${prksEscapeAttr(hiddenId)}" value="${prksEscapeAttr(sel)}"${hiddenExtra}>
    <div class="prks-segmented${segMod}" role="radiogroup" aria-label="${prksEscapeAttr(ariaLabel)}">${buttons}</div>
  </div>`;
}

function prksSegmentedSelect(seg, btn) {
    seg.querySelectorAll('.prks-segmented__btn').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('prks-segmented__btn--active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
    });
}

/* Radio group keys: one Tab stop, arrows move focus and choose, as a click does. */
function prksSegmentedKeydown(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const btn = event.target instanceof Element ? event.target.closest('.prks-segmented__btn') : null;
    if (!btn || btn.disabled) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll('.prks-segmented__btn'));
    const index = buttons.indexOf(btn);
    const count = buttons.length;
    let next;
    switch (event.key) {
        case 'ArrowLeft':
        case 'ArrowUp': next = (index + count - 1) % count; break;
        case 'ArrowRight':
        case 'ArrowDown': next = (index + 1) % count; break;
        case 'Home': next = 0; break;
        case 'End': next = count - 1; break;
        default: return;
    }
    event.preventDefault();
    buttons[next].focus();
    buttons[next].click();
}

/* Takes the hidden input itself where tiled panes repeat its id. */
function prksBindSegmentedHidden(hiddenOrId) {
    const hidden = typeof hiddenOrId === 'string' ? document.getElementById(hiddenOrId) : hiddenOrId;
    if (!hidden || hidden.dataset.prksSegBound === '1') return;
    const wrap = hidden.closest('.prks-segmented-wrap');
    const seg = wrap && wrap.querySelector('.prks-segmented');
    if (!seg) return;
    hidden.dataset.prksSegBound = '1';
    seg.addEventListener('keydown', prksSegmentedKeydown);
    seg.querySelectorAll('.prks-segmented__btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            hidden.value = btn.getAttribute('data-value') || '';
            prksSegmentedSelect(seg, btn);
        });
    });
}

function renderWorkTagsChips(work, options = {}) {
    const editable = !!options.editable;
    const tags = work.tags || [];
    if (tags.length === 0) {
        return `<span class="work-tags-empty">${escapeHtml(prksI18n.t('common.noTags'))}</span>`;
    }
    return tags
        .map(
            (t) =>
                `<span class="tag work-tag-chip work-tag-chip--colored ${prksCssVarClass('--tag-accent', prksSafeTagColorCss(t.color))}">` +
                `<a href="#/search?tag=${encodeURIComponent(t.name)}" class="work-tag-chip__link">${escapeHtml(t.name)}</a>` +
                (editable ? `<button type="button" class="work-tag-remove" title="Remove tag" aria-label="Remove" data-work-id="${escapeHtml(work.id)}" data-tag-id="${escapeHtml(t.id)}">×</button>` : '') +
                `</span>`
        )
        .join('');
}

/* The latest Folder reload of each tab: an older read that lands later must not roll back a newer one. */
const prksFolderReloads = new WeakMap();

/* `options.keepPanel`: when it answers true after the read, the Folder and its route update but the right panel stays, unless the Folder is gone.
 * `options.requireIncoming`: a pending filing into the Folder that no catalogue can show fails the reload.
 * A Folder reload resolves to the Folder it committed (null when gone), or undefined when it committed nothing. */
async function prksReloadEntityTagsUI(entityType, entityId, ownerCtx, coherenceToken, options) {
    const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (entityType === 'work') {
        const fresh = await fetchWorkDetails(entityId, { coherenceToken });
        if (typeof prksApplyOwnedWorkEntity !== 'function' || !prksApplyOwnedWorkEntity(ctx, entityId, fresh)) {
            return;
        }
        prksReplaceFocusedWorkDetailsPanel(ctx, fresh && ctx.getEntity('work'));
    } else {
        const reload = {};
        if (ctx) prksFolderReloads.set(ctx, reload);
        const generation = ctx?.generation;
        // A navigation away and back starts a new route generation: this read belongs to the old one.
        const newest = () => !ctx || (prksFolderReloads.get(ctx) === reload && ctx.generation === generation);
        const requireIncoming = options?.requireIncoming === true;
        let _tf = null;
        let folder;
        try {
            /* The queue before the detail, as the route reads them, and again after: a change that settles
             * between them reads the detail again. A strict reload cannot take an unread queue for an empty one. */
            folder = await prksReadAcrossQueue(requireIncoming, async (ops) => {
                if (!newest()) return null;
                // As on the route: a Folder this device created and has not sent has no server copy to read.
                const unsent = !prksPendingFolderDeletions(ops).has(entityId) &&
                    prksPendingFolderCreates(ops).some(op => op.entity_id === entityId);
                let base;
                _tf = null;
                if (unsent) {
                    base = await prksPendingCreatedFolder(entityId, ops);
                    if (!newest()) return null;
                    if (!base) throw new Error('The pending Folder cannot be read.');
                } else {
                    const read = {};
                    const fresh = await fetchFolderDetails(entityId, { errorOwner: read });
                    const failed = prksConsumeApiError(read);
                    if (!newest()) return null;
                    // Only a 404 means the Folder is gone; any other failed read keeps what is on screen.
                    if (failed && failed.status !== 404) throw new Error(failed.message);
                    _tf = fresh;
                    base = fresh;
                }
                if (!ctx || ctx.destroyed) return null;
                // The route shows pending filings and moves; a raw server read must not undo them on screen.
                return base ? await prksProjectFolderDetail(base, ops, { requireIncoming }) : base;
            });
        } catch (error) {
            if (!newest()) return;
            throw error;
        }
        if (!ctx || ctx.destroyed || !newest()) return;
        const liveFolder = ctx.getEntity ? ctx.getEntity('folder') : null;
        if (!liveFolder || String(liveFolder.id) !== String(entityId)) return;
        const route = ctx.lastResolvedRoute || ctx.route;
        if (
            !route ||
            route.name !== 'folder-detail' ||
            !route.params ||
            String(route.params.folderId) !== String(entityId)
        ) {
            return;
        }
        if (typeof ctx.setEntity === 'function') ctx.setEntity('folder', folder);
        /* A fresh Folder read refreshes the Reminders base (#534). */
        if (_tf && typeof prksRememberFolderNotesCanonical === 'function') {
            prksRememberFolderNotesCanonical(ctx, _tf, 'server');
            if (typeof prksEnsureFolderNotesBase === 'function') void prksEnsureFolderNotesBase(ctx, _tf);
        }
        if (ctx.root && ctx.mounted) {
            prksPresentVueRoute(ctx, ctx.root, 'folder-detail', {
                availability: folder ? 'ready' : 'not-found',
                folder,
                folderId: entityId,
                preserveWorkspace: false,
                generation: ctx.generation,
            });
        }
        if (!prksOwnerTabIsFocused(ctx)) return folder;
        // A Folder that is gone keeps none of its editing controls, a newer search included: the panel shows what the route shows.
        if (!folder) {
            updatePanelContent((ctx.ui && ctx.ui.rightPanelTab) || 'details');
            return folder;
        }
        if (options?.keepPanel?.()) return folder;
        const panel = prksPrepareRightPanelReplace(ctx);
        if (panel && ((ctx.ui && ctx.ui.rightPanelTab) || 'details') === 'details' && folder && folder.id === entityId) {
            panel.innerHTML = prksFolderRightPanelStackHtml(folder);
            initPrksPrivateNotesEditor('folder', entityId, ctx);
            initFolderTagCombobox(entityId);
            void mountFolderHierarchyControls(folder);
            if (typeof mountFolderLibraryAttachControls === 'function') {
                void mountFolderLibraryAttachControls(folder);
            }
        }
        return folder;
    }
}

function prksWorkTagOwnerLive(ownerCtx, generation, workId, input) {
    if (!ownerCtx || ownerCtx.destroyed || !ownerCtx.ui || ownerCtx.ui.workDetailsMode !== 'tags') return false;
    if (
        typeof prksTabContextOwnsEntityRoute === 'function' &&
        !prksTabContextOwnsEntityRoute(ownerCtx, generation, 'work', workId, 'work')
    ) return false;
    if (!prksOwnerTabIsFocused(ownerCtx) || !prksRightPanelOwnedBy(ownerCtx)) return false;
    const liveInput = document.getElementById('work-tag-search');
    return !!liveInput && liveInput === input && prksRightPanelOwnedBy(ownerCtx, liveInput);
}

async function prksAttachExistingTag(entityType, entityId, tagId, ownerCtx, triggerInput, knownTag) {
    if (entityType === 'work') {
        try {
            const attached = await prksWorkTagEdit(ownerCtx, tagId, true, knownTag);
            if (attached === false) throw new Error('Could not queue the Work Tag attachment.');
        } finally {
            if (triggerInput) {
                triggerInput.disabled = false;
                triggerInput.removeAttribute('aria-busy');
            }
        }
        return;
    }
    if (entityType === 'folder') {
        try {
            const attached = await prksFolderTagEdit(ownerCtx, tagId, true, knownTag);
            if (attached === false) throw new Error('Could not queue the Folder Tag attachment.');
        } finally {
            if (triggerInput) {
                triggerInput.disabled = false;
                triggerInput.removeAttribute('aria-busy');
            }
        }
        return;
    }
    if (typeof prksOfflineGuardMutation === 'function' && prksOfflineGuardMutation()) return;
    const owner = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const generation = owner && typeof owner.generation === 'number' ? owner.generation : undefined;
    if (triggerInput) {
        triggerInput.disabled = true;
        triggerInput.setAttribute('aria-busy', 'true');
    }
    try {
        await addTagToFolder(entityId, tagId);
        const coherenceToken = null;
        if (entityType === 'work') {
            const input = document.getElementById('work-tag-search');
            if (prksWorkTagOwnerLive(owner, generation, entityId, input)) input.value = '';
        } else {
            const input = document.getElementById('folder-tag-search');
            if (input) input.value = '';
        }
        await prksReloadEntityTagsUI(entityType, entityId, owner, coherenceToken);
    } catch (e) {
        if (triggerInput) {
            triggerInput.disabled = false;
            triggerInput.removeAttribute('aria-busy');
        }
        if (prksOfflineWasGuardRefusal(e)) return;
        console.error(e);
        await prksAlertMessage(prksI18n.t('tags.vocabulary.addFailed'), prksI18n.t('common.dialogTitle.error'));
    }
}

function prksTagAliasesList(tag) {
    return Array.isArray(tag.aliases) ? tag.aliases : [];
}

/* Tag names and aliases share one identity namespace on the server, so every
 * tag picker searches both. */
function prksTagKey(value) {
    return prksNameFilterKey(String(value || ''));
}

function prksTagMatchesQuery(tag, query) {
    const key = prksTagKey(query);
    return !key || prksKeyHas(prksTagKey(tag.name), key) ||
        prksTagAliasesList(tag).some(alias => prksKeyHas(prksTagKey(alias), key));
}

function prksTagExactMatch(tag, query) {
    return !!String(query || '').trim() &&
        [tag.name, ...prksTagAliasesList(tag)].some(name => prksSameSpelling(name, query));
}

/** Show the matching alias alongside the canonical name. */
function prksTagComboboxLabel(tag, query) {
    const name = tag.name || '';
    const key = prksTagKey(query);
    if (!key || prksKeyIs(prksTagKey(name), key)) return name;
    const aliases = prksTagAliasesList(tag);
    const hit = aliases.find(alias => prksKeyIs(prksTagKey(alias), key)) ||
        aliases.find(alias => prksKeyHas(prksTagKey(alias), key));
    return hit ? String(hit) + ' → ' + name : name;
}

/** Rank the owner's effective catalogue before applying the display limit.
 * An already assigned exact name also rules out creating a duplicate. */
function prksPanelTagChoices(catalog, assigned, query) {
    const key = prksTagKey(query);
    const groups = [[], [], [], [], [], [], []];
    let create = !!key;
    for (const tag of catalog) {
        if (!key) {
            if (!assigned.has(tag.id)) groups[0].push(tag);
            if (groups[0].length === 40) break;
            continue;
        }
        const name = prksTagKey(tag.name);
        const aliases = prksTagAliasesList(tag).map(prksTagKey);
        const named = aliases.some(alias => prksKeyIs(alias, key));
        const exact = prksTagExactMatch(tag, query);
        if (exact) create = false;
        else if (assigned.has(tag.id) && !prksKeyIs(name, key) && !named) continue;
        if (exact) groups[prksSameSpelling(tag.name, query) ? 0 : 1].push(tag);
        else if (prksKeyIs(name, key)) groups[2].push(tag);
        else if (named) groups[3].push(tag);
        else if (prksKeyStarts(name, key)) groups[4].push(tag);
        else if (prksKeyHas(name, key)) groups[5].push(tag);
        else if (aliases.some(alias => prksKeyHas(alias, key))) groups[6].push(tag);
    }
    const matches = groups.flat().slice(0, 40);
    const similar = matches.length || !key ? [] : prksSimilarNames(
        catalog.filter(tag => !assigned.has(tag.id)), query, tag => [tag.name || '', ...prksTagAliasesList(tag)]).slice(0, 5);
    return { matches: matches.concat(similar), similar, create };
}

function prksBindPanelTagPicker(input, results, owner) {
    const clear = input.parentElement?.querySelector?.('.tag-add-shell__clear');
    let allowDefault = false;
    let request = 0;
    let blurTimer;
    function dismiss() {
        request++;
        clearTimeout(blurTimer);
        prksHideInlineComboboxResults(results);
    }
    async function dropdown() {
        clearTimeout(blurTimer);
        const ticket = ++request;
        if (!owner.active() || input.disabled) return;
        const value = input.value.trim();
        const current = () => ticket === request && owner.active() && !input.disabled && input.value.trim() === value;
        const data = await owner.choices();
        if (!current() || !data) return;
        const { catalog, assigned } = data;
        const { matches, similar, create } = prksPanelTagChoices(catalog, assigned, value);
        // An unavailable exact match must not turn Enter into a different
        // assignment. A deliberate arrow or pointer choice can still pick it.
        const disabled = tag => assigned.has(tag.id) || owner.blocked(tag.id);
        allowDefault = create || !matches.length || !disabled(matches[0]);
        const first = value && allowDefault && matches.find(tag => !disabled(tag));
        results.replaceChildren();
        function item(text, action, inactive, icon, enter, detail) {
            const div = document.createElement('div');
            div.className = 'result-item' + (icon === 'plus' ? ' result-item--create' : '');
            const label = document.createElement('span');
            label.textContent = text;
            div.appendChild(label);
            if (detail) {
                const note = document.createElement('span');
                note.className = 'result-item__note';
                note.textContent = detail;
                div.appendChild(note);
            }
            if (typeof prksIcon === 'function') {
                div.insertAdjacentHTML('afterbegin', prksIcon(icon));
                if (enter) div.insertAdjacentHTML('beforeend', prksIcon('corner-down-left', { size: 'sm', className: 'prks-tag-enter' }));
            }
            if (inactive) div.setAttribute('aria-disabled', 'true');
            else div.onmousedown = ev => {
                if (ev.button !== 0) return;
                ev.preventDefault();
                if (!current()) return;
                dismiss();
                void action();
            };
            results.appendChild(div);
        }
        for (const tag of matches) {
            const icon = assigned.has(tag.id) ? 'check' : 'tag';
            item(prksTagComboboxLabel(tag, value), () => owner.pick(tag.id), disabled(tag), icon, tag === first,
                similar.includes(tag) ? prksI18n.t('components.similarName') : '');
        }
        if (create) {
            item(prksI18n.t('sync.tagEditor.create', { name: value }), () => owner.create(value), false, 'plus', !first);
        }
        if (results.childElementCount) {
            if (typeof prksRefreshIcons === 'function') prksRefreshIcons(results);
            prksShowInlineComboboxResults(input, results);
        } else dismiss();
    }
    input.onfocus = input.oninput = () => void dropdown();
    input.onmousedown = () => {
        if (document.activeElement === input && !results.classList.contains('is-open')) void dropdown();
    };
    input.onblur = () => {
        request++;
        clearTimeout(blurTimer);
        blurTimer = setTimeout(dismiss, 200);
    };
    if (clear) {
        clear.onmousedown = event => event.preventDefault();
        clear.onclick = () => {
            if (input.disabled || !owner.active()) return;
            input.value = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
        };
    }
    // An open list closes through the shared keys; this also drops one still loading.
    input.onkeydown = event => {
        if (event.key === 'Escape' && !event.isComposing) request++;
    };
    const unbind = window.prksBindComboboxKeys?.(input, results, {
        enterCreates: true,
        allowDefault: () => allowDefault,
        onOpen: dropdown,
        onEscape: dismiss,
    });
    return () => {
        request++;
        clearTimeout(blurTimer);
        unbind?.();
        input.onfocus = input.oninput = input.onblur = input.onmousedown = input.onkeydown = null;
        if (clear) clear.onmousedown = clear.onclick = null;
    };
}

/** Action phrases that cached callers still send. */
const PRKS_TAG_VOCABULARY_ACTIONS = {
    'create this tag': 'create',
    'merge these tags': 'merge',
    'delete this tag': 'delete',
};

/** One message per refusal the Tag vocabulary can produce. `action` is `create`, `merge` or `delete`. */
function prksTagVocabularyMessage(error, action) {
    const t = window.prksI18n.t;
    action = PRKS_TAG_VOCABULARY_ACTIONS[action] || action;
    switch (error && error.prksLocalStoreCode) {
        case 'name_taken':
            return String(error.message || t('tags.vocabulary.nameTaken'));
        case 'entity_deleted':
            return t('tags.vocabulary.deleted');
        case 'entity_merged':
            return String(error.message || t('tags.vocabulary.merged'));
        case 'scope_busy':
            return String(error.message || t('tags.vocabulary.busy'));
        case 'invalid_envelope':
            return String(error.message || t('tags.vocabulary.invalid'));
        default:
            if (action === 'merge') return t('tags.vocabulary.mergeFailed');
            if (action === 'delete') return t('tags.vocabulary.deleteFailed');
            return t('tags.vocabulary.createFailed');
    }
}
window.prksTagVocabularyMessage = prksTagVocabularyMessage;

/**
 * Create a Tag and attach it, durably.
 *
 * No connectivity guard: the id is minted on this device, so the Tag is real
 * the moment it is written and the relationship that follows is ordered behind
 * its creation by the generic dependency mechanism. Name uniqueness stays
 * canonical -- only the server sees every Tag -- and an obvious local
 * collision is refused early as a better error sooner.
 */
async function prksSubmitNewTag(entityType, entityId, name, ownerCtx, triggerInput) {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    const key = JSON.stringify([entityType, entityId, trimmed.toLowerCase()]);
    /* A fast double-click can activate the same result twice even after the
     * input is disabled: the result's mousedown handler is a separate node.
     * Claim this input synchronously, before the first catalogue await. */
    if (triggerInput && (triggerInput.dataset.prksTagCreatePending ||
        triggerInput.dataset.prksTagCreateDone === key)) return;
    if (triggerInput) {
        triggerInput.dataset.prksTagCreatePending = key;
        triggerInput.disabled = true;
        triggerInput.setAttribute('aria-busy', 'true');
    }
    let created = null;
    try {
        const known = typeof fetchTags === 'function' ? await fetchTags() : [];
        created = await prksCreateTagDurably({ name: trimmed, color: '#6d6cf7' }, known);
        /* Creation has already been committed locally. Even if attachment
         * fails, another Create would mint a duplicate instead of repairing
         * the existing Tag. Keep the accepted claim until the input unmounts. */
        if (triggerInput) triggerInput.dataset.prksTagCreateDone = key;
        await prksAttachExistingTag(entityType, entityId, created.entity_id, ownerCtx,
            triggerInput, { id: created.entity_id, name: trimmed, color: '#6d6cf7', aliases: [] });
    } catch (e) {
        if (triggerInput) {
            triggerInput.disabled = false;
            triggerInput.removeAttribute('aria-busy');
        }
        if (created) {
            /* The Tag already has a durable identity. Retrying Create would
             * mint a duplicate. Explain the recovery path accurately. */
            await prksAlertMessage(
                entityType === 'folder'
                    ? prksI18n.t('tags.vocabulary.attachFailedFolder', { name: trimmed })
                    : prksI18n.t('tags.vocabulary.attachFailedWork', { name: trimmed }),
                prksI18n.t('tags.vocabulary.attachFailedTitle'));
        } else {
            await prksAlertMessage(prksTagVocabularyMessage(e, 'create'), prksI18n.t('common.dialogTitle.couldNotSave'));
        }
    } finally {
        if (triggerInput && triggerInput.dataset.prksTagCreatePending === key) {
            delete triggerInput.dataset.prksTagCreatePending;
        }
    }
}

function initWorkTagCombobox(workId, ownerCtx) {
    const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const _cw = ctx && ctx.getEntity ? ctx.getEntity('work') : (typeof prksFocusedEntity === 'function' ? prksFocusedEntity('work') : null);
    if (!_cw || _cw.id !== workId) return;
    if (typeof prksMountWorkTags === 'function') prksMountWorkTags(ctx, workId);
}

function initFolderTagCombobox(folderId) {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const _cf = ctx && ctx.getEntity ? ctx.getEntity('folder') : (typeof prksFocusedEntity === 'function' ? prksFocusedEntity('folder') : null);
    if (!_cf || _cf.id !== folderId) return;
    if (typeof prksMountFolderTags === 'function') prksMountFolderTags(ctx, folderId);
}

async function mountFolderHierarchyControls(folder) {
    const fid = folder && folder.id ? String(folder.id) : '';
    if (!fid) return;
    const toggleBtn = document.getElementById('prks-folder-parent-edit-btn');
    const wrap = document.getElementById('prks-folder-parent-edit-wrap');
    if (!toggleBtn || !wrap) return;

    if (toggleBtn.dataset.bound !== '1') {
        toggleBtn.dataset.bound = '1';
        toggleBtn.onclick = () => {
            if (!window.__prksFolderParentEdit || typeof window.__prksFolderParentEdit !== 'object') {
                window.__prksFolderParentEdit = {};
            }
            window.__prksFolderParentEdit[fid] = !(window.__prksFolderParentEdit[fid] === true);
            if (typeof updatePanelContent === 'function') updatePanelContent('details');
        };
    }

    const editing =
        window.__prksFolderParentEdit &&
        typeof window.__prksFolderParentEdit === 'object' &&
        window.__prksFolderParentEdit[fid] === true;
    if (!editing) return;

    const input = document.getElementById('prks-folder-parent-search');
    const hidden = document.getElementById('prks-folder-parent-id');
    const results = document.getElementById('prks-folder-parent-results');
    const saveBtn = document.getElementById('prks-folder-parent-save-btn');
    const topBtn = document.getElementById('prks-folder-parent-top-btn');
    const status = document.getElementById('prks-folder-parent-status');
    if (!input || !hidden || !results || !saveBtn) return;

    let folderRows = await fetchFolders();
    if (!Array.isArray(folderRows)) folderRows = [];
    const descendants =
        typeof window.prksCollectFolderDescendantIds === 'function'
            ? window.prksCollectFolderDescendantIds(fid, folderRows)
            : new Set();
    descendants.add(fid);

    if (!input.isConnected) return;
    if (folder.parent) descendants.add(folder.parent.id);
    prksBindFolderDestination(input, hidden, results, prksFolderChoices(folderRows, descendants), {
        limit: 80,
        changed() {
            saveBtn.disabled = !hidden.value;
            if (status) status.textContent = '';
        },
    });

    saveBtn.onclick = async () => {
        const pid = String(hidden.value || '').trim();
        if (!pid) {
            if (status) status.textContent = prksI18n.t('folders.panel.pickDestination');
            return;
        }
        try {
            if (typeof patchFolder !== 'function') return;
            await patchFolder(fid, { parent_id: pid });
            window.location.reload();
        } catch (e) {
            if (status) status.textContent = String((e && e.message) || prksI18n.t('folders.panel.moveFailed'));
        }
    };
    if (topBtn) {
        topBtn.onclick = async () => {
            try {
                if (typeof patchFolder !== 'function') return;
                await patchFolder(fid, { parent_id: null });
                window.location.reload();
            } catch (e) {
                if (status) status.textContent = String((e && e.message) || prksI18n.t('folders.panel.moveFailed'));
            }
        };
    }
}

async function mountFolderLibraryAttachControls(folder) {
    const ownerCtx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const fid = folder && folder.id ? String(folder.id) : '';
    if (!fid) return;
    const editBtn = document.getElementById('prks-folder-library-edit-btn');
    if (editBtn && editBtn.dataset.bound !== '1') {
        editBtn.dataset.bound = '1';
        editBtn.onclick = () => {
            if (!window.__prksFolderDetailEditing || typeof window.__prksFolderDetailEditing !== 'object') {
                window.__prksFolderDetailEditing = {};
            }
            window.__prksFolderDetailEditing[fid] = !(window.__prksFolderDetailEditing[fid] === true);
            if (typeof updatePanelContent === 'function') updatePanelContent('details');
        };
    }
    const editing =
        window.__prksFolderDetailEditing &&
        typeof window.__prksFolderDetailEditing === 'object' &&
        window.__prksFolderDetailEditing[fid] === true;
    if (!editing) return;

    const input = document.getElementById('prks-folder-library-add-search');
    const results = document.getElementById('prks-folder-library-results');
    const status = document.getElementById('prks-folder-library-status');
    const outcome = document.getElementById('prks-folder-library-outcome');
    if (!input || !results) return;

    const picker = input.closest('.folder-picker');
    const clear = picker.querySelector('.folder-picker__clear');
    const owns = () => prksRightPanelOwnedBy(ownerCtx, input);
    let timer;
    let request;
    let filing = false;

    let generation = 0;
    let listed = false;
    let latestFiling = 0;

    function dismiss() {
        generation += 1;
        listed = false;
        window.clearTimeout(timer);
        request?.abort();
        request = null;
        results.replaceChildren();
        prksHideInlineComboboxResults(results);
        if (status) status.textContent = '';
    }
    // Only the latest filing speaks on the outcome line.
    function report(filingId, text) {
        if (outcome && owns() && filingId === latestFiling) outcome.textContent = text;
    }
    // A disabled button drops focus to the page, so a keyboard user's place moves to the search first.
    function holdFocus() {
        if (!results.contains(document.activeElement)) return false;
        input.focus();
        return true;
    }
    // The filing is saved locally; the outcome line names a refusal that sync recorded since.
    // `committed` is the Folder a successful refresh read: a Work it no longer holds was filed elsewhere or cancelled.
    async function filingText(workId, moving, refreshed, committed) {
        const filings = ((await prksReadDurableOperations()) || [])
            .filter(op => op && op.operation === 'SET_WORK_FOLDER' && op.entity_type === 'work' && op.entity_id === workId);
        const last = filings.reduce((a, op) => (!a || (op.sequence || 0) >= (a.sequence || 0) ? op : a), null);
        if (last && (last.status === 'conflict' || last.status === 'discarded') && last.payload?.folder_id === fid) {
            return prksI18n.t(moving ? 'folders.panel.moveRefused' : 'folders.panel.addRefused');
        }
        if (committed !== undefined && !(committed?.works || []).some(work => String(work?.id) === workId)) return '';
        if (refreshed) return prksI18n.t(moving ? 'folders.panel.moved' : 'folders.panel.added');
        return prksI18n.t(moving ? 'folders.panel.movedNotRefreshed' : 'folders.panel.addedNotRefreshed');
    }
    // The filing is saved before this runs, so a failed refresh offers only another refresh.
    async function refreshAfterFiling(filingId, workId, moving, keyboard, current) {
        // A newer search, a newer filing still in flight, or a newer mount of this picker keeps its panel:
        // replacing it would drop its input and any filing it starts.
        const superseded = () => current !== generation || (filing && filingId !== latestFiling) || !owns();
        // Shown or pending search rows predate the filing: read them again. A newer filing still in
        // flight refreshes the panel itself; re-searching now would mark it superseded.
        function reread() {
            if ((!listed && !request) || !owns() || (filing && filingId !== latestFiling)) return;
            holdFocus();
            schedule();
        }
        const held = picker.contains(document.activeElement);
        let replaced = false;
        const keepPanel = () => {
            replaced = !superseded();
            return !replaced;
        };
        let committed;
        try {
            committed = await prksReloadEntityTagsUI('folder', fid, ownerCtx, null, { keepPanel, requireIncoming: true });
        } catch {
            committed = undefined;
        }
        // undefined: the reload failed, or a newer one superseded it before it published the Folder.
        if (committed === undefined) {
            if (!owns()) return;
            const text = await filingText(workId, moving, false);
            if (!owns()) return;
            report(filingId, text);
            // Focus follows the recovery action only from the search that started this filing.
            offerRefresh(filingId, workId, moving, keyboard && !superseded());
            reread();
            return;
        }
        // The picker this reload mounted. A later render may replace it while the outcome is read.
        const next = replaced ? document.getElementById('prks-folder-library-add-search') : null;
        const mount = next && next !== input && prksRightPanelOwnedBy(ownerCtx, next)
            ? { input: next, outcome: document.getElementById('prks-folder-library-outcome'), generation: ownerCtx.generation }
            : null;
        if (mount) mount.filings = mount.outcome?.dataset.prksFilings ?? '';
        const text = await filingText(workId, moving, true, committed);
        if (replaced) {
            handOver(filingId, text, held, mount);
            return;
        }
        // A retry that kept this picker clears its failure; an older filing's retry keeps the newer outcome.
        if (owns() && filingId === latestFiling) report(filingId, text);
        if (owns() && (filingId === latestFiling || filingId === refreshFor)) withdrawRefresh();
        reread();
    }
    // The recovery action sits beside the outcome, so a newer search keeps it. It stays until a
    // folder refresh succeeds: a newer filing whose write fails leaves the folder as stale as before.
    let refreshAction = null;
    let refreshFor = 0;
    function withdrawRefresh() {
        refreshAction?.remove();
        refreshAction = null;
        refreshFor = 0;
    }
    function offerRefresh(filingId, workId, moving, keyboard) {
        if (!outcome || (filingId !== latestFiling && filingId !== refreshFor)) return;
        withdrawRefresh();
        refreshFor = filingId;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.id = 'prks-folder-library-refresh';
        retry.className = 'prks-btn prks-btn--secondary';
        retry.textContent = prksI18n.t('folders.panel.refreshFolder');
        // A press keeps focus where it is: moving it out of the search closes the list and shifts this button before the click lands.
        retry.onmousedown = event => {
            if (event.button !== 0) return;
            event.preventDefault();
        };
        retry.onclick = () => {
            // A disabled button drops focus to the page, so a keyboard user's place moves to the search first.
            const again = document.activeElement === retry;
            if (again) input.focus();
            retry.disabled = true;
            retry.dataset.prksRefreshing = 'true';
            void refreshAfterFiling(filingId, workId, moving, again, generation);
        };
        outcome.after(retry);
        refreshAction = retry;
        if (keyboard && document.activeElement === input) retry.focus();
    }
    // The refresh rebuilt the panel: that exact picker carries the outcome and a focus that the rebuild dropped.
    function handOver(filingId, text, held, mount) {
        if (!mount || !mount.input.isConnected || ownerCtx.generation !== mount.generation ||
            !prksRightPanelOwnedBy(ownerCtx, mount.input)) return;
        // A filing that the rebuilt picker started since owns its outcome line.
        // An older filing's refresh carries the newer outcome over.
        const shown = filingId === latestFiling ? text : outcome?.textContent || '';
        if (mount.outcome?.isConnected && (mount.outcome.dataset.prksFilings ?? '') === mount.filings) {
            mount.outcome.textContent = shown;
        }
        if (held && (!document.activeElement || document.activeElement === document.body)) mount.input.focus();
    }
    async function file(workId, moving, title) {
        if (filing || !owns()) return;
        filing = true;
        const filingId = ++latestFiling;
        if (outcome) outcome.dataset.prksFilings = String(filingId);
        const keyboard = holdFocus();
        const current = generation;
        report(filingId, '');
        // A refresh during the filing could rebuild the panel under it.
        if (refreshAction) refreshAction.disabled = true;
        for (const button of results.querySelectorAll('button')) button.disabled = true;
        try {
            try {
                const folder = ownerCtx.getEntity('folder');
                const name = folder && String(folder.id) === fid ? folder.title : '';
                if (moving) await patchWorkFolder(workId, fid, owns, name);
                else await addWorkToFolder(fid, workId, owns, name);
            } catch (e) {
                // Once the search changed, the refusal names its Work.
                const fallback = prksI18n.t(
                    current === generation
                        ? (moving ? 'folders.panel.moveFileFailed' : 'folders.panel.addFailed')
                        : (moving ? 'folders.panel.moveFileFailedFor' : 'folders.panel.addFailedFor'),
                    { title },
                );
                report(filingId, current === generation ? String(e?.message || fallback) : [fallback, e?.message].filter(Boolean).join(' '));
                return;
            }
            // The filing is saved: its Folder refreshes even after the picker closed.
            report(filingId, prksI18n.t(moving ? 'folders.panel.moved' : 'folders.panel.added'));
            await refreshAfterFiling(filingId, workId, moving, keyboard, current);
        } finally {
            filing = false;
            if (refreshAction && !refreshAction.dataset.prksRefreshing) refreshAction.disabled = false;
            // Focus left the picker while filing held the list open: close it, keeping the outcome.
            if (owns() && !picker.contains(document.activeElement)) dismiss();
            else for (const button of results.querySelectorAll('button')) button.disabled = false;
        }
    }

    function result(work) {
        const row = document.createElement('div');
        row.className = 'result-item folder-choice';
        const title = work.title || work.id;
        const credit = work.primary_author || work.author_text || work.primary_editor;
        const detail = [credit, work.year].filter(Boolean).join(' · ');
        const here = work.folder_id === fid;
        const state = here ? prksI18n.t('folders.panel.inFolder') : '';
        row.appendChild(prksFolderChoiceLabel(title, [detail, state].filter(Boolean).join(' · ')));
        if (here) {
            row.insertAdjacentHTML('beforeend', prksIcon('check'));
        } else {
            const moving = !!work.folder_id;
            const action = prksI18n.t(moving ? 'folders.panel.moveHere' : 'folders.panel.add');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'prks-btn prks-btn--secondary prks-btn--sm';
            button.disabled = filing;
            button.setAttribute('aria-label', [action, title, detail].filter(Boolean).join(' · '));
            if (moving) button.textContent = action;
            else {
                button.title = action;
                // The text stays when the icon fails to render; the stylesheet hides it beside an SVG.
                button.innerHTML = `${prksIcon('plus')}<span class="prks-btn__label">${escapeHtml(action)}</span>`;
            }
            button.onclick = () => void file(work.id, moving, title);
            row.appendChild(button);
        }
        return row;
    }

    async function search(query, controller) {
        const current = () => controller === request && owns() && input.value.trim() === query;
        if (!owns() || controller !== request) return;
        let rows = [];
        let error = null;
        for (let tries = 1; ; tries++) {
            // The queue on both sides of the search: a filing that commits during it may be missing from the answer.
            const before = await prksDurableOperationsOrNone();
            if (!current()) return;
            const found = await fetchSearch(query, '', { signal: controller.signal });
            if (!current()) return;
            error = prksConsumeApiError(controller.signal);
            const ops = await prksDurableOperationsOrNone();
            if (!current()) return;
            if (!error && before && ops && prksQueueSettledDuring(before, ops)) {
                if (tries < PRKS_QUEUE_READ_ATTEMPTS) continue;
                error = new PrksQueueSettledDuringRead();
            }
            // Membership as this device shows it: a pending filing decides Add, Move here or In this folder.
            const shown = Array.isArray(found) ? found.slice(0, 40) : found;
            rows = prksEffectiveWorkFolderRows(shown, ops) || [];
            break;
        }
        if (status) status.textContent = '';
        if (error) {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'prks-btn prks-btn--secondary';
            retry.textContent = prksI18n.t('common.action.retry');
            retry.onclick = () => { input.focus(); schedule(); };
            results.appendChild(retry);
            if (status) status.textContent = prksI18n.t('folders.panel.searchFailed');
        } else if (!rows.length) {
            if (status) status.textContent = prksI18n.t('folders.panel.noFiles');
            return;
        } else {
            listed = true;
            for (const work of rows) results.appendChild(result(work));
            prksRefreshIcons(results);
        }
        prksShowInlineComboboxResults(input, results);
    }

    function schedule() {
        // Invalidate the old rows as soon as the user types, before debouncing.
        dismiss();
        const query = input.value.trim();
        if (!query) return;
        if (status) status.textContent = prksI18n.t('common.status.loading');
        const controller = new AbortController();
        request = controller;
        timer = window.setTimeout(() => void search(query, controller), 280);
    }
    input.oninput = schedule;
    input.onfocus = () => { if (!request && !prksComboboxPanelIsOpen(results) && input.value.trim()) schedule(); };
    input.onkeydown = event => {
        if (event.isComposing) return;
        // A recovery action stands in for the search rows, with no query behind it.
        const open = request || prksComboboxPanelIsOpen(results);
        if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            dismiss();
        } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            if (open) results.querySelector('button:enabled')?.focus();
            else schedule();
        }
    };
    clear.onmousedown = event => event.preventDefault();
    clear.onclick = () => {
        input.value = '';
        dismiss();
        input.focus();
    };
    // A press anywhere in the list keeps focus in the search: browsers that do
    // not focus a pressed button would otherwise blur the picker before the click.
    results.onmousedown = event => {
        if (event.button !== 0) return;
        event.preventDefault();
    };
    results.onkeydown = event => {
        if (event.isComposing) return;
        const buttons = [...results.querySelectorAll('button:enabled')];
        const index = buttons.indexOf(document.activeElement);
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            // Focus first: the input's focus handler reopens a dismissed search.
            input.focus();
            dismiss();
        } else if (event.key === 'ArrowDown' && index !== -1) {
            event.preventDefault();
            buttons[Math.min(index + 1, buttons.length - 1)].focus();
        } else if (event.key === 'ArrowUp' && index !== -1) {
            event.preventDefault();
            (index > 0 ? buttons[index - 1] : input).focus();
        }
    };
    // Browsers have no onfocusout property; replace this mount's earlier listener.
    if (picker.__prksFocusOut) picker.removeEventListener('focusout', picker.__prksFocusOut);
    picker.__prksFocusOut = event => {
        if (!filing && !picker.contains(event.relatedTarget)) dismiss();
    };
    picker.addEventListener('focusout', picker.__prksFocusOut);
}

async function prksRemoveWorkTag(workId, tagId, btn) {
    const panel = document.getElementById('panel-content');
    const ownerCtx = panel && typeof prksGetTabContext === 'function' ? prksGetTabContext(panel.dataset.prksOwnerTabId) : null;
    try { await prksWorkTagEdit(ownerCtx, tagId, false); }
    finally { if (btn && typeof prksSetButtonBusy === 'function') prksSetButtonBusy(btn, false); }
}

/* The synchronized bibliographic rows, rendered from whatever Work object is
 * handed in -- the cached one for the first paint, the effective one (cached +
 * durable pending edits) once `work-metadata-editor.js` has read the queue. One
 * renderer, so the two can never drift apart. */
function prksWorkBibRowsHtml(work) {
    const fields = typeof PRKS_SYNCED_WORK_FIELDS !== 'undefined'
        ? PRKS_SYNCED_WORK_FIELDS
        : ['publisher', 'location', 'edition', 'journal', 'volume', 'issue', 'pages', 'isbn', 'doi'];
    const labels = typeof PRKS_SYNCED_WORK_FIELD_LABELS !== 'undefined' ? PRKS_SYNCED_WORK_FIELD_LABELS : {};
    return fields
        .map((field) => {
            const value = work && work[field] != null ? String(work[field]) : '';
            if (!value) return '';
            const label = labels[field] || field;
            // Publisher stays a search link; the rest are plain values.
            const rendered =
                field === 'publisher'
                    ? `<a href="#/search?publisher=${encodeURIComponent(value.trim())}" class="route-sidebar__link">${escapeHtml(value)}</a>`
                    : escapeHtml(value);
            return `<p class="meta-row"><strong>${escapeHtml(label)}:</strong> ${rendered}</p>`;
        })
        .join('');
}

function renderWorkMetaEditTab(work, draft) {
    /* The form itself is the Vue metadata editor. This shell is the mount
     * point. `draft` stays on the owning TabContext; the DOM is not the copy
     * that saves or the leave guard measure against. */
    void work;
    void draft;
    return '<div data-prks-role="work-metadata-editor-anchor"></div>';
}

function prksHintBtnHtml(hintType, ariaLabel, extraClass) {
    const translated = hintType === 'notes-private-file' || hintType === 'notes-private-folder'
        ? ' data-i18n-attr="aria-label:work.surface.aboutReminders"' : '';
    const type = escapeHtml(hintType || '');
    const aria = escapeHtml(ariaLabel || 'Help');
    const xcls = extraClass ? ` ${extraClass}` : '';
    return `<button type="button" class="prks-hint-btn${xcls}" data-prks-hint-type="${type}" aria-label="${aria}"${translated} aria-expanded="false" aria-controls="prks-hint-popover">?</button>`;
}

function prksRouteSidebarTitleRow(titleInnerHtml, hintType, ariaLabel) {
    const btn = hintType ? prksHintBtnHtml(hintType, ariaLabel, 'route-sidebar__hint-btn') : '';
    return `<div class="route-sidebar__title-row"><h2 class="prks-page-title route-sidebar__title">${titleInnerHtml}</h2>${btn}</div>`;
}

// Shared YouTube URL/host contract used by creation validation. Kept in sync
// with backend _is_youtube_host()/_youtube_video_id() and
// frontend-app/src/features/work/video-embed.ts embed-URL parsing.
const PRKS_YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']);

function prksIsRecognizedYoutubeHost(hostname) {
    return PRKS_YOUTUBE_HOSTS.has(String(hostname || '').trim().toLowerCase());
}

function prksExtractYoutubeVideoId(rawUrl) {
    let u;
    try {
        u = new URL(String(rawUrl || '').trim());
    } catch (_e) {
        return '';
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const host = (u.hostname || '').toLowerCase();
    if (!prksIsRecognizedYoutubeHost(host)) return '';
    if (host === 'youtu.be') {
        const id = u.pathname.replace(/^\//, '').split('/')[0];
        return id || '';
    }
    const v = u.searchParams.get('v') || '';
    if (v) return v;
    const parts = u.pathname.replace(/^\//, '').split('/');
    if (parts[0] === 'embed' && parts[1]) return parts[1];
    return '';
}

function prksIsValidYoutubeUrl(rawUrl) {
    return !!prksExtractYoutubeVideoId(rawUrl);
}

window.prksIsRecognizedYoutubeHost = prksIsRecognizedYoutubeHost;
window.prksExtractYoutubeVideoId = prksExtractYoutubeVideoId;
window.prksIsValidYoutubeUrl = prksIsValidYoutubeUrl;

// Person and Work pickers (role link, Person Group members). New File
// keeps its own lists in the Vue form (#1036).
let allPersons = [];
let allWorks = [];

/**
 * The one writer of the shared person catalogue: the lexical list the
 * classic pickers append to and its window alias always move together, so
 * a quick-create never publishes a catalogue missing the people a Vue form
 * loaded (#1036).
 */
function prksSetPersonCatalogue(persons) {
    allPersons = Array.isArray(persons) ? persons : [];
    window.allPersons = allPersons;
}
window.prksSetPersonCatalogue = prksSetPersonCatalogue;

/** Extra line under the name in person comboboxes (disambiguate same names). Uses helpers from people.js when loaded. */
function formatPersonComboboxSubtitle(p) {
    const bits = [];
    if (typeof personLifespanDisplay === 'function') {
        const life = personLifespanDisplay(p);
        if (life) bits.push(life);
    }
    const aliases = (p.aliases || '').replace(/\s+/g, ' ').trim();
    if (aliases) {
        const aka = aliases.length > 52 ? `${aliases.slice(0, 49)}…` : aliases;
        bits.push(`Also known as: ${aka}`);
    }
    if (Array.isArray(p.assigned_roles) && p.assigned_roles.length) {
        bits.push(`Roles: ${p.assigned_roles.join(', ')}`);
    }
    if (typeof personExternalRefsSummary === 'function') {
        const refs = personExternalRefsSummary(p);
        if (refs) bits.push(refs);
    }
    if (Array.isArray(p.groups) && p.groups.length) {
        const names = p.groups.map((g) => g.name).filter(Boolean);
        const head = names.slice(0, 2).join(', ');
        const more = names.length > 2 ? ` +${names.length - 2}` : '';
        bits.push(`Groups: ${head}${more}`);
    }
    if (bits.length === 0 && typeof truncatePersonPreviewText === 'function') {
        const about = truncatePersonPreviewText(p.about || '', 90);
        if (about) bits.push(about);
    }
    let s = bits.join(' · ');
    if (s.length > 160) s = `${s.slice(0, 157)}…`;
    return s;
}

function personMatchesComboboxQuery(p, q) {
    const key = prksNameFilterKey(q || '');
    if (!key) return true;
    const has = (value) => prksKeyHas(prksNameFilterKey(String(value || '')), key);
    const named = (value) => prksNameMatches(String(value || ''), key);
    return (
        named(`${p.first_name || ''} ${p.last_name || ''}`) ||
        String(p.aliases || '').split(',').some(named) ||
        has(p.about) ||
        (Array.isArray(p.assigned_roles) && p.assigned_roles.some(has)) ||
        (Array.isArray(p.groups) && p.groups.some((g) => has(g.name)))
    );
}

const PRKS_INLINE_COMBOBOX_COLLAPSE_MS = 220;

function prksIsInlineComboboxPanel(results) {
    return results && results.classList.contains('combobox-results--tag-panel');
}

function prksHideInlineComboboxResults(results) {
    if (!results || results.classList.contains('hidden')) return;
    if (!prksIsInlineComboboxPanel(results)) {
        results.classList.add('hidden');
        return;
    }
    if (results.__prksCollapseTimer) {
        clearTimeout(results.__prksCollapseTimer);
    }
    results.classList.remove('is-open');
    results.__prksCollapseTimer = window.setTimeout(() => {
        results.classList.add('hidden');
        results.__prksCollapseTimer = null;
    }, PRKS_INLINE_COMBOBOX_COLLAPSE_MS);
}

function prksShowInlineComboboxResults(input, results) {
    if (!results) return;
    if (results.__prksCollapseTimer) {
        clearTimeout(results.__prksCollapseTimer);
        results.__prksCollapseTimer = null;
    }
    if (!prksIsInlineComboboxPanel(results)) {
        results.classList.remove('hidden');
    } else {
        const needsOpenAnim =
            results.classList.contains('hidden') || !results.classList.contains('is-open');
        results.classList.remove('hidden');
        if (needsOpenAnim) {
            // Restart the open transition with a forced reflow, but set
            // `is-open` in this turn. Deferring it to rAF left a frame where
            // rows were already in the DOM (Playwright can see them) while
            // keyboard Enter/ArrowDown still treated the panel as closed —
            // the intermittent Work Create E2E race.
            results.classList.remove('is-open');
            void results.offsetHeight;
            results.classList.add('is-open');
        }
    }
    if (input && typeof input.scrollIntoView === 'function') {
        window.setTimeout(() => {
            try {
                input.scrollIntoView({ block: 'nearest', behavior: window.prksAnimationsReduced?.() ? 'auto' : 'smooth' });
            } catch (_e) {
                input.scrollIntoView({ block: 'nearest' });
            }
        }, 40);
    }
}

function initSearchableCombobox(inputId, resultsId, hiddenId, type, comboboxOptions = {}) {
    const lookup = comboboxOptions.lookup || ((id) => document.getElementById(id));
    const input = lookup(inputId);
    const results = lookup(resultsId);
    const hidden = lookup(hiddenId);
    if (!input || !results || !hidden) return;

    const excludePersonIds =
        comboboxOptions.excludePersonIds instanceof Set ? comboboxOptions.excludePersonIds : null;

    input.onfocus = () => {
        renderResults();
    };
    input.oninput = () => {
        hidden.value = '';
        renderResults();
    };
    
    // Hide results when focus moves away
    input.onblur = () => {
        // Delay hide to allow clicks on result items to fire first
        setTimeout(() => {
            // Focus came back meanwhile (e.g. validation refocused the field
            // and reopened the list): this stale blur must not close it.
            if (document.activeElement === input) return;
            prksHideInlineComboboxResults(results);
        }, 200);
    };

    function renderResults() {
        const valRaw = input.value || '';
        const val = prksNameFilterKey(valRaw);
        const data =
            type === 'person'
                ? (Array.isArray(window.allPersons) ? window.allPersons : allPersons)
                : Array.isArray(window.allWorks)
                  ? window.allWorks
                  : allWorks;
        const hostWorkInputId = comboboxOptions.hostWorkInputId;
        const hostWorkEl = hostWorkInputId ? document.getElementById(hostWorkInputId) : null;
        const hostWorkId = hostWorkEl && hostWorkEl.value ? String(hostWorkEl.value).trim() : '';
        // Bound suggestions on focus. A typed query always searches the whole catalogue.
        const limit = type === 'person' && !val ? comboboxOptions.initialPersonLimit : null;
        const filtered = [];
        for (const item of data) {
            if (type === 'person') {
                if (excludePersonIds?.has(String(item.id)) || !personMatchesComboboxQuery(item, val)) continue;
            } else {
                if (type === 'work' && hostWorkId && String(item.id) === hostWorkId) continue;
                if (!prksNameMatches(item.title || '', val)) continue;
            }
            filtered.push(item);
            if (limit && filtered.length >= limit) break;
        }

        const nameOf = (item) =>
            type === 'person' ? `${item.first_name || ''} ${item.last_name || ''}`.trim() : item.title || '';

        results.innerHTML = '';
        if (filtered.length === 0) {
            const allExcluded =
                type === 'person' &&
                excludePersonIds &&
                data.length > 0 &&
                data.every((item) => excludePersonIds.has(String(item.id)));
            if (results.childElementCount === 0) {
                const empty = document.createElement('div');
                empty.className = 'result-item no-results';
                empty.textContent = allExcluded ? prksI18n.t('personGroups.detail.allMembers') : prksI18n.t('common.noResults');
                results.appendChild(empty);
            }
        } else {
            prksSpelledFirst(filtered, valRaw, nameOf).forEach(item => {
                const label = nameOf(item);
                const div = document.createElement('div');
                div.className =
                    type === 'person' ? 'result-item result-item--person-pick' : 'result-item';
                if (type === 'person') {
                    const primary = document.createElement('div');
                    primary.className = 'result-item__primary';
                    primary.textContent = label || prksI18n.t('common.unnamed');
                    div.appendChild(primary);
                    const sub = formatPersonComboboxSubtitle(item);
                    if (sub) {
                        const secondary = document.createElement('div');
                        secondary.className = 'result-item__secondary';
                        secondary.textContent = sub;
                        div.appendChild(secondary);
                    }
                } else {
                    div.textContent = label;
                }
                div.onmousedown = (e) => {
                    if (e.button !== 0) return;
                    e.preventDefault(); // Prevent input blur before click
                    input.value = label;
                    hidden.value = item.id;
                    if (type === 'person' && typeof comboboxOptions.onPersonPick === 'function') {
                        comboboxOptions.onPersonPick(item);
                    }
                    prksHideInlineComboboxResults(results);
                };
                results.appendChild(div);
            });
        }
        prksShowInlineComboboxResults(input, results);
    }
}

(function prksInitTagRemoveDelegation() {
    if (typeof document === 'undefined' || window.__prksTagRemoveDelegationBound) return;
    window.__prksTagRemoveDelegationBound = true;
    document.addEventListener(
        'click',
        (e) => {
            const btn = e.target.closest('.work-tag-remove');
            if (!btn) return;
            const tagId = btn.getAttribute('data-tag-id');
            if (!tagId) return;
            e.stopPropagation();
            if (typeof prksSetButtonBusy === 'function') prksSetButtonBusy(btn, true);
            const folderId = btn.getAttribute('data-folder-id');
            if (folderId != null && folderId !== '') {
                if (typeof prksRemoveFolderTag === 'function') {
                    void prksRemoveFolderTag(folderId, tagId, btn);
                }
                return;
            }
            const workId = btn.getAttribute('data-work-id');
            if (workId != null && workId !== '') {
                void prksRemoveWorkTag(workId, tagId, btn);
            }
        },
        true
    );
})();
