/**
 * BibTeX-aligned document types: stored value = @entry type. Colors shared by type names, pickers and graph nodes.
 */
const PRKS_DOC_TYPES = [
    { value: 'article', get label() { return prksI18n.t('types.docType.article'); }, color: '#3b82f6', border: '#1d4ed8' },
    { value: 'book', get label() { return prksI18n.t('types.docType.book'); }, color: '#a855f7', border: '#6d28d9' },
    { value: 'booklet', get label() { return prksI18n.t('types.docType.booklet'); }, color: '#c084fc', border: '#7c3aed' },
    { value: 'inbook', get label() { return prksI18n.t('types.docType.inbook'); }, color: '#8b5cf6', border: '#5b21b6' },
    { value: 'incollection', get label() { return prksI18n.t('types.docType.incollection'); }, color: '#6366f1', border: '#4338ca' },
    { value: 'inproceedings', get label() { return prksI18n.t('types.docType.inproceedings'); }, color: '#0ea5e9', border: '#0369a1' },
    { value: 'proceedings', get label() { return prksI18n.t('types.docType.proceedings'); }, color: '#06b6d4', border: '#0e7490' },
    { value: 'online', get label() { return prksI18n.t('types.docType.online'); }, color: '#22c55e', border: '#15803d' },
    { value: 'manual', get label() { return prksI18n.t('types.docType.manual'); }, color: '#64748b', border: '#334155' },
    { value: 'mastersthesis', get label() { return prksI18n.t('types.docType.mastersthesis'); }, color: '#f59e0b', border: '#b45309' },
    { value: 'phdthesis', get label() { return prksI18n.t('types.docType.phdthesis'); }, color: '#d97706', border: '#92400e' },
    { value: 'techreport', get label() { return prksI18n.t('types.docType.techreport'); }, color: '#10b981', border: '#047857' },
    { value: 'unpublished', get label() { return prksI18n.t('types.docType.unpublished'); }, color: '#94a3b8', border: '#475569' },
    { value: 'misc', get label() { return prksI18n.t('types.docType.misc'); }, color: '#78716c', border: '#44403c' },
    { value: 'audio', get label() { return prksI18n.t('types.docType.audio'); }, color: '#ec4899', border: '#9d174d' },
    { value: 'interview', get label() { return prksI18n.t('types.docType.interview'); }, color: '#f43f5e', border: '#9f1239' },
    { value: 'archival', get label() { return prksI18n.t('types.docType.archival'); }, color: '#ca8a04', border: '#713f12' },
    { value: 'film', get label() { return prksI18n.t('types.docType.film'); }, color: '#ef4444', border: '#991b1b' },
    { value: 'lecture', get label() { return prksI18n.t('types.docType.lecture'); }, color: '#14b8a6', border: '#0f766e' },
];

const PRKS_DOC_TYPE_BY_VALUE = Object.fromEntries(PRKS_DOC_TYPES.map((d) => [d.value, d]));

function prksNormalizeDocType(raw) {
    if (raw == null || String(raw).trim() === '') return 'misc';
    const s = String(raw).trim().toLowerCase();
    return PRKS_DOC_TYPE_BY_VALUE[s] ? s : 'misc';
}

function prksDocTypeMeta(value) {
    const v = prksNormalizeDocType(value);
    return PRKS_DOC_TYPE_BY_VALUE[v] || PRKS_DOC_TYPE_BY_VALUE.misc;
}

function prksEscapeDocTypeAttr(s) {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** The same markup as `PrksDocType.vue`. */
function prksDocTypeHtml(docType) {
    const m = prksDocTypeMeta(docType);
    const label = prksEscapeDocTypeAttr(m.label);
    return (
        '<span class="prks-doc-type ' +
        prksCssVarClass('--doc-type-color', m.color) + ' ' +
        prksCssVarClass('--doc-type-border', m.border) +
        '" title="' +
        prksEscapeDocTypeAttr(prksI18n.t('types.bibtexType', { type: m.value })) +
        '">' +
        label +
        '</span>'
    );
}

/**
 * Markup for custom doc-type menu (hidden value + trigger + empty listbox panel).
 * @param {string} prefix - element id prefix, e.g. "work-doc-type" → work-doc-type-trigger, work-doc-type-listbox
 * @param {string} selectedValue
 * @param {boolean} [disabled]
 */
function prksDocTypeMenuShellHtml(prefix, selectedValue, disabled, options) {
    const sel = prksNormalizeDocType(selectedValue);
    const meta = prksDocTypeMeta(sel);
    const dis = disabled ? ' disabled' : '';
    const ariaDis = disabled ? ' aria-disabled="true"' : '';
    /* The hidden input IS the field control as far as the synchronized
     * metadata editor is concerned: it holds the value, and the menu is its
     * presentation. */
    const workField = options && options.workField
        ? ` data-prks-work-field="${prksEscapeDocTypeAttr(options.workField)}"` : '';
    return (
        `<div class="prks-doc-type-menu combobox-container">` +
        `<input type="hidden" id="${prefix}" name="${prefix}" value="${prksEscapeDocTypeAttr(sel)}"${workField}>` +
        `<button type="button" class="prks-doc-type-menu__trigger" id="${prefix}-trigger"${dis}${ariaDis} ` +
        `aria-haspopup="listbox" aria-expanded="false" aria-controls="${prefix}-listbox" ` +
        `aria-label="${prksEscapeDocTypeAttr(prksI18n.t('types.docTypeMenu'))}">` +
        `<span class="prks-doc-type-menu__label">${prksEscapeDocTypeAttr(meta.label)}</span>` +
        `<span class="prks-doc-type-menu__caret">${typeof prksIcon === 'function' ? prksIcon('chevronDown', { size: 12 }) : ''}</span>` +
        `</button>` +
        `<div id="${prefix}-listbox" class="prks-doc-type-menu__panel hidden" role="listbox"></div>` +
        `</div>`
    );
}

function prksCloseAllDocTypeMenus(exceptWrap) {
    document.querySelectorAll('.prks-doc-type-menu').forEach((w) => {
        if (exceptWrap && w === exceptWrap) return;
        const p = w.querySelector('.prks-doc-type-menu__panel');
        const t = w.querySelector('.prks-doc-type-menu__trigger');
        const hadFocus = p && p.contains(document.activeElement);
        if (p) p.classList.add('hidden');
        if (t) t.setAttribute('aria-expanded', 'false');
        if (hadFocus && t) t.focus();
    });
}

/** @param {readonly string[]} [first] the types that stand at the top, in this order */
function prksRefreshDocTypeMenu(wrap, first = (wrap.dataset.first || '').split(' ')) {
    const hidden = wrap.querySelector('input[type="hidden"]');
    const trigger = wrap.querySelector('.prks-doc-type-menu__trigger');
    const panel = wrap.querySelector('.prks-doc-type-menu__panel');
    const labelEl = wrap.querySelector('.prks-doc-type-menu__label');
    if (!hidden || !trigger || !panel) return;
    const current = prksNormalizeDocType(hidden.value || 'article');
    hidden.value = current;
    const meta = prksDocTypeMeta(current);
    if (labelEl) labelEl.textContent = meta.label;

    panel.innerHTML = '';
    const rank = (type) => first.indexOf(type.value) + 1 || first.length + 1;
    for (const d of [...PRKS_DOC_TYPES].sort((a, b) => rank(a) - rank(b))) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'prks-doc-type-menu__option' + (d.value === current ? ' is-selected' : '');
        b.setAttribute('role', 'option');
        b.tabIndex = -1;
        b.setAttribute('data-value', d.value);
        b.setAttribute('aria-selected', d.value === current ? 'true' : 'false');
        b.innerHTML =
            `<span class="prks-doc-type-menu__swatch ${prksCssVarClass('--doc-type-color', d.color)}"></span>` +
            `<span class="prks-doc-type-menu__option-label">${prksEscapeDocTypeAttr(d.label)}</span>`;
        panel.appendChild(b);
    }
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(wrap);
}

function prksEnsureDocTypeMenuGlobals() {
    if (window.__prksDocTypeMenuGlobals) return;
    window.__prksDocTypeMenuGlobals = true;
    document.addEventListener('click', (e) => {
        if (e.target.closest('.prks-doc-type-menu')) return;
        prksCloseAllDocTypeMenus(null);
    });
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        prksCloseAllDocTypeMenus(null);
    });
}

/**
 * Custom app-styled doc type picker (not native &lt;select&gt;).
 * @param {string} hiddenInputId - id of hidden input (e.g. work-doc-type)
 * @param {{ selectedValue?: string, disabled?: boolean, first?: readonly string[] }} [opts]
 */
function initPrksDocTypeMenu(hiddenInputId, opts) {
    opts = opts || {};
    prksEnsureDocTypeMenuGlobals();
    const hidden = document.getElementById(hiddenInputId);
    if (!hidden || hidden.type !== 'hidden') return;
    const wrap = hidden.closest('.prks-doc-type-menu');
    if (!wrap) return;
    const trigger = wrap.querySelector('.prks-doc-type-menu__trigger');
    const panel = wrap.querySelector('.prks-doc-type-menu__panel');
    if (!trigger || !panel) return;

    if (opts.selectedValue != null) {
        hidden.value = prksNormalizeDocType(opts.selectedValue);
    }
    if (!hidden.value) hidden.value = 'article';
    if (opts.first) wrap.dataset.first = opts.first.join(' ');

    prksRefreshDocTypeMenu(wrap);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(wrap);

    if (opts.disabled != null) {
        trigger.disabled = !!opts.disabled;
        if (trigger.disabled) {
            trigger.setAttribute('aria-disabled', 'true');
            panel.classList.add('hidden');
            trigger.setAttribute('aria-expanded', 'false');
        } else {
            trigger.removeAttribute('aria-disabled');
        }
    }

    if (wrap.dataset.prksDocMenuInit === '1') return;
    wrap.dataset.prksDocMenuInit = '1';

    function openPanel() {
        prksCloseAllDocTypeMenus(wrap);
        panel.classList.remove('hidden');
        trigger.setAttribute('aria-expanded', 'true');
        const option = panel.querySelector('[aria-selected="true"]') || panel.firstElementChild;
        if (option) option.focus();
    }

    // Moving focus previews a choice. Only activating the button changes the draft.
    wrap.addEventListener('keydown', (e) => {
        if (trigger.disabled || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.target === trigger && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            openPanel();
            return;
        }
        if (!panel.contains(e.target)) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            prksCloseAllDocTypeMenus(null);
            return;
        }
        const option = e.target.closest('[role="option"]');
        if (!option) return;
        let next;
        if (e.key === 'Home') next = panel.firstElementChild;
        else if (e.key === 'End') next = panel.lastElementChild;
        else if (e.key === 'ArrowDown') next = option.nextElementSibling;
        else if (e.key === 'ArrowUp') next = option.previousElementSibling;
        else return;
        e.preventDefault();
        if (next) next.focus();
    });

    wrap.addEventListener('focusout', (e) => {
        if (!e.relatedTarget || wrap.contains(e.relatedTarget)) return;
        panel.classList.add('hidden');
        trigger.setAttribute('aria-expanded', 'false');
    });

    wrap.addEventListener('click', (e) => {
        const optBtn = e.target.closest('.prks-doc-type-menu__option');
        if (optBtn && panel.contains(optBtn)) {
            e.preventDefault();
            e.stopPropagation();
            if (trigger.disabled) return;
            const v = optBtn.getAttribute('data-value');
            if (!v) return;
            hidden.value = prksNormalizeDocType(v);
            prksRefreshDocTypeMenu(wrap);
            panel.classList.add('hidden');
            trigger.setAttribute('aria-expanded', 'false');
            trigger.focus();
            return;
        }
        if (e.target.closest('.prks-doc-type-menu__trigger')) {
            e.stopPropagation();
            if (trigger.disabled) return;
            const open = !panel.classList.contains('hidden');
            if (open) {
                panel.classList.add('hidden');
                trigger.setAttribute('aria-expanded', 'false');
            } else {
                openPanel();
            }
        }
    });
}

/* Also published as a property of the global object, not only as a script-scope
 * binding. A classic script's top-level `const` is visible to later scripts by
 * bare identifier but is NOT reachable as `window.PRKS_DOC_TYPES`, so anything
 * that wants the canonical list without depending on script order -- or that
 * runs under a module loader, as the Node selftests do -- has nothing to read.
 * One list, two ways to reach it; never a second copy. */
if (typeof window !== 'undefined') {
    window.PRKS_DOC_TYPES = PRKS_DOC_TYPES;
    window.prksNormalizeDocType = prksNormalizeDocType;
} else if (typeof globalThis !== 'undefined') {
    globalThis.PRKS_DOC_TYPES = PRKS_DOC_TYPES;
    globalThis.prksNormalizeDocType = prksNormalizeDocType;
}
