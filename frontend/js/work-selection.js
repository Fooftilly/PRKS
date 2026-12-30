/**
 * Route-scoped multi-select and bulk organization for generic work-card grids.
 * Selection is ephemeral UI state. Mutations go through POST /api/works/bulk.
 */
(function (root) {
    'use strict';

    const T = (key, params) => root.prksI18n.t(key, params);

    const PRKS_BULK_SUPPORTED_ROUTES = new Set([
        'folder-detail',
        'recent',
        'saved-view-detail',
        'type-detail',
        'progress',
        'search',
    ]);

    const state = {
        active: false,
        ids: new Set(),
        /* The Work whose selection changed last: Shift extends from there. */
        anchor: '',
        rangeClick: false,
        submitting: false,
        /* The one file a sheet is open for, without Select mode. */
        file: null,
        sheetKind: null,
        catalogueReady: false,
        catalogueLoadId: 0,
        tagsById: new Map(),
        inited: false,
        inFlightGen: null,
        inFlightHash: '',
        lastResolvedHash: '',
    };

    function esc(s) {
        if (typeof root.prksEscapeHtml === 'function') return root.prksEscapeHtml(s);
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function currentRoute() {
        if (typeof root.prksParseRoute === 'function') {
            return root.prksParseRoute(root.location ? root.location.hash : '');
        }
        return { name: '', canonicalHash: '', hash: '' };
    }

    function isSupportedRoute(route, contentDiv) {
        if (!route || !PRKS_BULK_SUPPORTED_ROUTES.has(route.name)) return false;
        if (route.name !== 'saved-view-detail') return true;
        // The header and the command palette must agree when a view could not load.
        const host = contentDiv || root.prksGetMainTabContext?.()?.root || pageContent();
        return !host?.querySelector?.('[data-prks-saved-view-load-error], [data-prks-saved-view-not-found]');
    }

    function pageContent() {
        return typeof document !== 'undefined' ? document.getElementById('page-content') : null;
    }

    // The toolbar and command palette can also enter selection without
    // clicking the disabled Select button. Scope the guard to the main pane.
    function searchRefreshPending() {
        const host = root.prksGetMainTabContext?.()?.root || pageContent();
        return !!host?.querySelector?.('[data-prks-work-selection-host][disabled]');
    }

    function countLabel(n) {
        const count = Number(n) || 0;
        return T('bulk.selected', { count: count });
    }

    function filesText(n) {
        return T('bulk.files', { count: Number(n) || 0 });
    }

    function selectedIds() {
        return state.file ? [state.file.id] : Array.from(state.ids);
    }

    function isCardVisible(el) {
        if (!el) return false;
        let cur = el;
        while (cur && cur !== document && cur !== document.documentElement) {
            if (cur.hidden) return false;
            if (typeof root.getComputedStyle === 'function') {
                try {
                    const st = root.getComputedStyle(cur);
                    if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
                } catch (_e) {
                    /* ignore */
                }
            }
            cur = cur.parentElement;
        }
        return true;
    }

    function workCards() {
        const host = pageContent();
        return host && host.querySelectorAll
            ? Array.from(host.querySelectorAll('.project-card--work-card[data-work-id]'))
            : [];
    }

    /**
     * Every file of the lists on the page, in their order, also those whose card is not drawn yet.
     * The same Work can be in several panes: a shown copy wins, with its place.
     */
    function listedWorks() {
        const files = new Map();
        for (const list of root.prksWorkListsIn(pageContent())) {
            const visible = isCardVisible(list.el.parentElement);
            for (const work of list.works()) {
                const shown = visible && work.shown;
                if (shown && !files.get(work.id)?.shown) files.delete(work.id);
                if (shown || !files.has(work.id)) files.set(work.id, { title: work.title, meta: work.meta, shown });
            }
        }
        return files;
    }

    function shownIds() {
        return Array.from(listedWorks()).filter(([, file]) => file.shown).map(([id]) => id);
    }

    function selectionAction(attribute, icon, label) {
        const name = esc(label);
        const glyph = root.prksIcon?.(icon, { size: 'nav' }) || '';
        return '<button type="button" class="prks-btn prks-btn--secondary prks-btn--sm" ' +
            attribute + ' title="' + name + '">' + glyph +
            '<span class="prks-btn__label">' + name + '</span></button>';
    }

    function ensureToolbar() {
        if (typeof document === 'undefined') return null;
        let bar = document.getElementById('prks-bulk-toolbar');
        if (bar) return bar;
        bar = document.createElement('div');
        bar.id = 'prks-bulk-toolbar';
        bar.className = 'prks-bulk-toolbar hidden';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', T('bulk.toolbar'));
        bar.innerHTML =
            '<button type="button" class="prks-btn prks-btn--secondary prks-btn--sm prks-bulk-toolbar__count" ' +
            'data-bulk-open="review" aria-haspopup="dialog">' +
            '<span data-bulk-count></span><span data-bulk-number aria-hidden="true"></span>' +
            (root.prksIcon?.('chevronUp', { size: 'sm' }) || '') + '</button>' +
            '<div class="prks-bulk-toolbar__actions">' +
            selectionAction('data-bulk-open="status"', 'circle-check', T('bulk.status')) +
            selectionAction('data-bulk-open="folder"', 'folder', T('bulk.folder')) +
            selectionAction('data-bulk-open="tags"', 'tags', T('bulk.tags')) +
            selectionAction('data-bulk-open="cite"', 'quote', T('bulk.citeMenu')) +
            '</div>' +
            selectionAction('data-bulk-select-all', 'list-checks', T('bulk.selectAll')) +
            selectionAction('data-bulk-clear', 'square-dashed', T('bulk.clear')) +
            selectionAction('data-bulk-exit', 'x', T('bulk.exit')) +
            '<span class="prks-sr-only" role="status" data-bulk-announce></span>';
        document.body.appendChild(bar);
        root.prksRefreshIcons?.();
        bar.addEventListener('click', onToolbarClick);
        return bar;
    }

    function ensureSheet() {
        if (typeof document === 'undefined') return null;
        let sheet = document.getElementById('prks-bulk-sheet');
        if (sheet) return sheet;
        sheet = document.createElement('div');
        sheet.id = 'prks-bulk-sheet';
        sheet.className = 'prks-bulk-sheet hidden';
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        sheet.setAttribute('aria-labelledby', 'prks-bulk-sheet-title');
        sheet.setAttribute('aria-hidden', 'true');
        sheet.innerHTML =
            '<div class="prks-bulk-sheet__scrim" data-bulk-cancel="1"></div>' +
            '<div class="prks-bulk-sheet__panel">' +
            '<h3 class="prks-bulk-sheet__title" tabindex="-1" id="prks-bulk-sheet-title"></h3>' +
            '<div class="prks-bulk-sheet__body"></div>' +
            '<p class="prks-bulk-sheet__confirm" role="status"></p>' +
            '<p class="prks-bulk-sheet__error" role="alert"></p>' +
            '<div class="prks-bulk-sheet__actions">' +
            '<button type="button" class="prks-btn prks-btn--secondary" data-bulk-cancel="1">' + esc(T('common.action.cancel')) + '</button>' +
            '<button type="button" class="prks-btn prks-btn--primary" data-bulk-apply="1">' + esc(T('bulk.apply')) + '</button>' +
            '</div>' +
            '</div>';
        document.body.appendChild(sheet);
        sheet.addEventListener('click', onSheetClick);
        sheet.addEventListener('change', onSheetChange);
        return sheet;
    }

    function toolbarEls() {
        const bar = ensureToolbar();
        if (!bar) return {};
        return {
            bar: bar,
            number: bar.querySelector('[data-bulk-number]'),
            count: bar.querySelector('[data-bulk-count]'),
            announce: bar.querySelector('[data-bulk-announce]'),
            applyBtns: bar.querySelectorAll('[data-bulk-open]'),
        };
    }

    function setToolbarVisible(on) {
        const bar = ensureToolbar();
        if (!bar) return;
        bar.classList.toggle('hidden', !on);
        if (typeof document !== 'undefined' && document.body) {
            document.body.classList.toggle('prks-bulk-selection-active', !!on);
        }
    }

    function syncCountUi() {
        const n = state.ids.size;
        const label = countLabel(n);
        const els = toolbarEls();
        if (els.count) els.count.textContent = label;
        if (els.announce) els.announce.textContent = state.active ? label : '';
        if (els.number) els.number.textContent = root.prksI18n.format.number(n);
        if (els.applyBtns) {
            els.applyBtns.forEach((btn) => {
                btn.disabled = n === 0 || state.submitting;
            });
        }
        const bar = els.bar;
        if (bar) {
            const review = bar.querySelector('[data-bulk-open="review"]');
            // The visible count names the button; the action is its description.
            if (review) review.title = T('bulk.review', { files: filesText(n) });
            const selectAll = bar.querySelector('[data-bulk-select-all]');
            const clear = bar.querySelector('[data-bulk-clear]');
            if (selectAll) selectAll.disabled = state.submitting;
            if (clear) clear.disabled = n === 0 || state.submitting;
        }
        const apply = document.querySelector('#prks-bulk-sheet [data-bulk-apply]');
        if (apply && state.sheetKind && state.sheetKind !== 'cite') {
            apply.disabled = !canApplySheet() || state.submitting;
        }
    }

    function decorateCard(card) {
        if (!card || !card.getAttribute) return;
        const id = String(card.getAttribute('data-work-id') || '').trim();
        if (!id) return;
        const selected = state.ids.has(id);
        card.classList.toggle('is-selected', selected);
        card.setAttribute('aria-selected', selected ? 'true' : 'false');
        /* While selecting, the inner Work href is not a tab stop: checkbox is
         * the keyboard control, and Enter/Space on the card/link toggles. */
        const link = card.querySelector('a.work-card__link');
        if (link && !link.hasAttribute('data-prks-bulk-nav-tabindex')) {
            const prevLinkTab = link.getAttribute('tabindex');
            if (prevLinkTab != null) link.setAttribute('data-prks-bulk-nav-tabindex', prevLinkTab);
            else link.setAttribute('data-prks-bulk-nav-tabindex', '');
        }
        if (link) link.setAttribute('tabindex', '-1');
        if (!card.hasAttribute('data-prks-bulk-nav-role')) {
            const prevRole = card.getAttribute('role');
            if (prevRole != null) card.setAttribute('data-prks-bulk-nav-role', prevRole);
            else card.setAttribute('data-prks-bulk-nav-role', '');
            const prevTab = card.getAttribute('tabindex');
            if (prevTab != null) card.setAttribute('data-prks-bulk-nav-tabindex', prevTab);
            else card.setAttribute('data-prks-bulk-nav-tabindex', '');
        }
        card.removeAttribute('role');
        card.setAttribute('tabindex', '-1');
        let box = card.querySelector('.work-card__select');
        if (!box) {
            box = document.createElement('label');
            box.className = 'work-card__select';
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.className = 'work-card__checkbox';
            input.setAttribute('aria-label', T('bulk.selectCard', { title: card.querySelector('.card-title').textContent.trim() }));
            const mark = document.createElement('span');
            mark.className = 'work-card__select-mark';
            mark.setAttribute('aria-hidden', 'true');
            box.appendChild(input);
            box.appendChild(mark);
            if (card.firstChild) card.insertBefore(box, card.firstChild);
            else card.appendChild(box);
        }
        const input = box.querySelector('input');
        if (input) {
            input.checked = selected;
            const facts = link && link.getAttribute('aria-describedby');
            if (facts) input.setAttribute('aria-describedby', facts);
            else input.removeAttribute('aria-describedby');
        }
    }

    function undecorateCard(card) {
        if (!card) return;
        card.classList.remove('is-selected');
        card.removeAttribute('aria-selected');
        if (card.hasAttribute('data-prks-bulk-nav-role')) {
            const prevRole = card.getAttribute('data-prks-bulk-nav-role');
            if (prevRole) card.setAttribute('role', prevRole);
            else card.removeAttribute('role');
            card.removeAttribute('data-prks-bulk-nav-role');
        }
        if (card.hasAttribute('data-prks-bulk-nav-tabindex')) {
            const prevTab = card.getAttribute('data-prks-bulk-nav-tabindex');
            if (prevTab !== '') card.setAttribute('tabindex', prevTab);
            else card.removeAttribute('tabindex');
            card.removeAttribute('data-prks-bulk-nav-tabindex');
        }
        const link = card.querySelector && card.querySelector('a.work-card__link');
        if (link && link.hasAttribute('data-prks-bulk-nav-tabindex')) {
            const prevLinkTab = link.getAttribute('data-prks-bulk-nav-tabindex');
            if (prevLinkTab !== '') link.setAttribute('tabindex', prevLinkTab);
            else link.removeAttribute('tabindex');
            link.removeAttribute('data-prks-bulk-nav-tabindex');
        }
        const box = card.querySelector && card.querySelector('.work-card__select');
        if (box) box.remove();
    }

    function decorateAll() {
        workCards().forEach((card) => {
            if (state.active) decorateCard(card);
            else undecorateCard(card);
        });
    }

    function mountSelectButton(contentDiv, route) {
        if (!contentDiv || !contentDiv.querySelector) return;
        const existing = contentDiv.querySelector('.prks-work-select-btn');
        if (!isSupportedRoute(route, contentDiv)) {
            if (existing) existing.remove();
            return;
        }
        if (existing) {
            existing.hidden = !!state.active;
            existing.setAttribute('aria-pressed', state.active ? 'true' : 'false');
            return;
        }
        const header = contentDiv.querySelector('.page-header');
        if (!header) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'prks-btn prks-btn--secondary prks-btn--sm prks-work-select-btn';
        btn.title = T('bulk.select');
        btn.innerHTML = (root.prksIcon?.('square-check', { size: 'nav' }) || '') +
            '<span class="prks-btn__label">' + esc(btn.title) + '</span>';
        btn.setAttribute('aria-pressed', 'false');
        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            enterSelection();
        });
        // Folder detail groups Select with its file controls in both layouts.
        const slot = contentDiv.querySelector('[data-prks-work-selection-host]');
        if (slot) {
            slot.appendChild(btn);
            root.prksRefreshIcons?.();
            btn.hidden = !!state.active;
            return;
        }
        const heading = header.querySelector('h1');
        if (heading && header.classList.contains('page-header--search')) {
            let row = header.querySelector('.page-header__title-row');
            if (!row) {
                row = document.createElement('div');
                row.className = 'page-header__title-row';
                heading.parentNode.insertBefore(row, heading);
                row.appendChild(heading);
            }
            row.appendChild(btn);
            root.prksRefreshIcons?.();
            btn.hidden = !!state.active;
            return;
        }
        let actions = header.querySelector(':scope > .page-header__actions');
        if (!actions) {
            actions = document.createElement('div');
            actions.className = 'page-header__actions';
            const trailing = [];
            Array.prototype.forEach.call(header.children, function (child) {
                if (child === header.querySelector('h1') || (child.classList && child.classList.contains('prks-nav-back'))) return;
                if (child.tagName === 'BUTTON' || (child.classList && child.classList.contains('types-page__detail-type'))) {
                    trailing.push(child);
                }
            });
            trailing.forEach((el) => actions.appendChild(el));
            header.appendChild(actions);
        }
        actions.appendChild(btn);
        root.prksRefreshIcons?.();
        btn.hidden = !!state.active;
    }

    function enterSelection() {
        const route = currentRoute();
        if (!isSupportedRoute(route) || searchRefreshPending()) return;
        state.active = true;
        setToolbarVisible(true);
        const btn = document.querySelector('.prks-work-select-btn');
        if (btn) {
            btn.hidden = true;
            btn.setAttribute('aria-pressed', 'true');
        }
        decorateAll();
        syncCountUi();
    }

    function dismissSheet() {
        const file = state.file;
        if (file) {
            closeSheet();
            file.returnFocus();
            return;
        }
        const opener = document.querySelector(
            '#prks-bulk-toolbar [data-bulk-open="' + cssEscape(state.sheetKind) + '"]'
        );
        closeSheet();
        if (opener?.disabled) document.querySelector('#prks-bulk-toolbar [data-bulk-select-all]')?.focus();
        else if (opener) opener.focus();
    }

    function closeSheet() {
        const sheet = document.getElementById('prks-bulk-sheet');
        if (sheet) {
            sheet.classList.add('hidden');
            sheet.setAttribute('aria-hidden', 'true');
            const cancel = sheet.querySelector('button[data-bulk-cancel]');
            if (cancel) cancel.disabled = false;
            const body = sheet.querySelector('.prks-bulk-sheet__body');
            if (body) {
                body.inert = false;
                body.textContent = '';
            }
        }
        const file = state.file;
        state.file = null;
        state.sheetKind = null;
        state.catalogueReady = false;
        state.catalogueLoadId += 1;
        state.submitting = false;
        if (file?.saved) file.changed();
    }

    function exitSelection(opts) {
        const options = opts || {};
        closeSheet();
        state.active = false;
        state.ids = new Set();
        state.anchor = '';
        state.submitting = false;
        setToolbarVisible(false);
        decorateAll();
        const btn = document.querySelector('.prks-work-select-btn');
        if (btn) {
            btn.hidden = false;
            btn.setAttribute('aria-pressed', 'false');
        }
        syncCountUi();
        if (options.refresh) refreshCurrentRoute(options.captured);
    }

    function setSelected(id, on) {
        if (searchRefreshPending()) return;
        const wid = String(id || '').trim();
        if (!wid) return;
        if (on) state.ids.add(wid);
        else state.ids.delete(wid);
        state.anchor = wid;
        const host = pageContent();
        if (host && host.querySelectorAll) {
            host.querySelectorAll('.project-card--work-card[data-work-id="' + cssEscape(wid) + '"]').forEach(decorateCard);
        }
        syncCountUi();
        updateSheetConfirm();
    }

    function toggleId(id) {
        const wid = String(id || '').trim();
        if (!wid) return;
        setSelected(wid, !state.ids.has(wid));
    }

    /** Selects from the last changed card to `id`, in the order on screen. Without a visible start, `id` alone. */
    function selectRange(id) {
        if (searchRefreshPending()) return;
        const shown = shownIds();
        const to = shown.indexOf(id);
        const from = shown.indexOf(state.anchor);
        if (to < 0) return;
        shown.slice(Math.min(from < 0 ? to : from, to), Math.max(from, to) + 1).forEach(wid => state.ids.add(wid));
        if (from < 0) state.anchor = id;
        decorateAll();
        syncCountUi();
        updateSheetConfirm();
    }

    /** Shift with an arrow key selects the card in focus and the next one, which gets the focus. */
    function extendByKey(e) {
        const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
        const card = e.target && e.target.closest && e.target.closest('.project-card--work-card[data-work-id]');
        if (!step || !card) return false;
        const id = card.getAttribute('data-work-id');
        const shown = shownIds();
        const next = shown[shown.indexOf(id) + step];
        if (next) {
            if (state.keyFrom !== id || !state.anchor) state.anchor = id;
            state.keyFrom = next;
            selectRange(next);
            if (!focusCard(next)) {
                root.prksWorkListsIn(pageContent()).forEach(list => list.drawFile(next));
                void Promise.resolve().then(() => { if (state.keyFrom === next) focusCard(next); });
            }
        }
        return true;
    }

    function focusCard(id) {
        const card = workCards().find(other => other.getAttribute('data-work-id') === id && isCardVisible(other));
        card?.querySelector('.work-card__checkbox')?.focus();
        return !!card;
    }

    function selectAllVisible() {
        if (searchRefreshPending()) return;
        shownIds().forEach(id => state.ids.add(id));
        decorateAll();
        syncCountUi();
        updateSheetConfirm();
    }

    function clearSelected() {
        state.ids = new Set();
        state.anchor = '';
        decorateAll();
        syncCountUi();
        updateSheetConfirm();
    }

    function cssEscape(id) {
        if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(id);
        // Backslash first: escaping quotes alone leaves a trailing `\` able to
        // escape the closing quote of the attribute selector this feeds.
        return String(id).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }

    /** The Work card whose selection a click changes. A click with Ctrl, Cmd or Alt still opens the Work. */
    function clickedCard(e) {
        if (!state.active || !e.target || !e.target.closest) return null;
        if (e.ctrlKey || e.metaKey || e.altKey || (e.button != null && e.button !== 0)) return null;
        const card = e.target.closest('.project-card--work-card[data-work-id]');
        const host = pageContent();
        return card && host && host.contains && !host.contains(card) ? null : card;
    }

    function onCardClickCapture(e) {
        const card = clickedCard(e);
        if (!card) return;
        e.stopPropagation();
        // The browser sets the checkbox itself. Its change event has no Shift key.
        if (e.target.closest('.work-card__checkbox')) {
            state.rangeClick = e.shiftKey;
            return;
        }
        if (!e.shiftKey && e.target.closest('.work-card__select')) return;
        e.preventDefault();
        if (state.submitting) return;
        const id = card.getAttribute('data-work-id');
        if (e.shiftKey) selectRange(id);
        else toggleId(id);
    }

    /** Shift would mark the text between two clicks. */
    function onCardMouseDownCapture(e) {
        if (e.shiftKey && clickedCard(e)) e.preventDefault();
    }

    function onCardChange(e) {
        if (!state.active) return;
        const target = e.target;
        if (!target || target.type !== 'checkbox') return;
        if (!target.classList || !target.classList.contains('work-card__checkbox')) return;
        const card = target.closest && target.closest('.project-card--work-card[data-work-id]');
        if (!card) return;
        const range = state.rangeClick;
        state.rangeClick = false;
        if (range) selectRange(card.getAttribute('data-work-id'));
        else setSelected(card.getAttribute('data-work-id'), !!target.checked);
    }

    function higherModalOpen() {
        return root.prksAnyModalOpen?.() || root.prksIsModalConfirmOpen?.() || root.prksIsModalUnsavedConfirmOpen?.();
    }

    function onKeydownCapture(e) {
        if ((!state.active && !state.file) || higherModalOpen()) return;
        if (state.sheetKind && e.key === 'Tab') {
            const sheet = document.getElementById('prks-bulk-sheet');
            if (!sheet) return;
            const controls = Array.from(sheet.querySelectorAll('input:enabled, button:enabled, a[href]'))
                .filter(el => !el.closest('[inert]') && el.getClientRects().length);
            const first = controls[0];
            const last = controls[controls.length - 1];
            if (!first || !controls.includes(e.target) || e.target === (e.shiftKey ? first : last)) {
                e.preventDefault();
                const next = (e.shiftKey ? last : first) || sheet.querySelector('.prks-bulk-sheet__title');
                if (next) next.focus();
            }
            return;
        }
        if (e.key === 'Escape') {
            // Let the focused filter clear its query before leaving selection mode.
            if (!state.sheetKind && e.target?.matches?.('.prks-name-filter input') &&
                (e.target.value || e.isComposing)) return;
            e.preventDefault();
            e.stopPropagation();
            if (state.sheetKind) {
                if (state.submitting) return;
                dismissSheet();
                syncCountUi();
                return;
            }
            exitSelection();
            return;
        }
        if (state.submitting || state.file) return;
        if (e.shiftKey && !state.sheetKind && extendByKey(e)) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const target = e.target;
        if (!target || !target.closest) return;
        const blocking = target.closest('input, button, a, textarea, select, [contenteditable="true"]');
        if (blocking) {
            const workLink = blocking.classList && blocking.classList.contains('work-card__link')
                ? blocking
                : target.closest('a.work-card__link');
            if (!workLink) return;
        }
        const card = target.closest('.project-card--work-card[data-work-id]');
        if (!card) return;
        const host = pageContent();
        if (host && host.contains && !host.contains(card)) return;
        e.preventDefault();
        e.stopPropagation();
        toggleId(card.getAttribute('data-work-id'));
    }

    function onToolbarClick(e) {
        const btn = e.target && e.target.closest ? e.target.closest('button') : null;
        if (!btn) return;
        if (btn.hasAttribute('data-bulk-exit')) {
            exitSelection();
            return;
        }
        if (btn.hasAttribute('data-bulk-clear')) {
            clearSelected();
            return;
        }
        if (btn.hasAttribute('data-bulk-select-all')) {
            selectAllVisible();
            return;
        }
        const kind = btn.getAttribute('data-bulk-open');
        if (kind) openSheet(kind);
    }

    function sheetParts() {
        const sheet = ensureSheet();
        if (!sheet) return {};
        return {
            sheet: sheet,
            title: sheet.querySelector('.prks-bulk-sheet__title'),
            body: sheet.querySelector('.prks-bulk-sheet__body'),
            confirm: sheet.querySelector('.prks-bulk-sheet__confirm'),
            error: sheet.querySelector('.prks-bulk-sheet__error'),
            apply: sheet.querySelector('[data-bulk-apply]'),
            cancel: sheet.querySelector('button[data-bulk-cancel]'),
        };
    }

    function setSheetError(msg) {
        const parts = sheetParts();
        if (parts.error) parts.error.textContent = msg || '';
    }

    function statusLabel(value) {
        return typeof root.prksWorkStatusLabel === 'function' ? root.prksWorkStatusLabel(value) : value;
    }

    function statusValues() {
        if (root.PRKS_PROGRESS_STATUS_VALUES && root.PRKS_PROGRESS_STATUS_VALUES.length) {
            return root.PRKS_PROGRESS_STATUS_VALUES.slice();
        }
        return ['Not Started', 'Planned', 'In Progress', 'Completed', 'Paused'];
    }

    function selectedStatus() {
        const sheet = document.getElementById('prks-bulk-sheet');
        const active = sheet && sheet.querySelector('.prks-segmented__btn--active[data-value]');
        return active ? String(active.getAttribute('data-value') || '') : '';
    }

    function selectedFolderId() {
        const sheet = document.getElementById('prks-bulk-sheet');
        const radio = sheet && sheet.querySelector('input[name="prks-bulk-folder"]:checked');
        if (!radio) return undefined;
        const v = radio.value;
        return v === '' ? null : v;
    }

    function selectedFolderName() {
        const sheet = document.getElementById('prks-bulk-sheet');
        const radio = sheet && sheet.querySelector('input[name="prks-bulk-folder"]:checked');
        if (!radio) return '';
        return radio.getAttribute('data-folder-path') || '';
    }

    function selectedTagIds() {
        const sheet = document.getElementById('prks-bulk-sheet');
        if (!sheet) return [];
        const boxes = sheet.querySelectorAll('input[name="prks-bulk-tag"]:checked');
        return Array.prototype.map.call(boxes, (el) => String(el.value || '').trim()).filter(Boolean);
    }

    /** The name of the one Tag of a change; '' for several. */
    function selectedTagName(payload) {
        if (!payload.tag_ids || payload.tag_ids.length !== 1) return '';
        const box = document.querySelector('#prks-bulk-sheet input[name="prks-bulk-tag"]:checked');
        return box?.closest('label')?.querySelector('.prks-bulk-tag-label')?.textContent || '';
    }

    function showBulkChange(payload, answer, names, tags) {
        const changes = answer && Array.isArray(answer.changes) ? answer.changes : [];
        if (!changes.length || typeof root.prksShowChange !== 'function') return;
        const count = new Set(changes.map(change => change.work_id)).size;
        let kind = 'tag';
        let key = payload.action === 'add_tags' ? 'undo.change.tagsAdded' : 'undo.change.tagsRemoved';
        let target = names.tag;
        let after = payload.action === 'add_tags';
        if (payload.action === 'set_status') {
            kind = 'status';
            key = 'undo.change.status';
            target = statusLabel(payload.status);
            after = payload.status;
        } else if (payload.action === 'move_folder') {
            kind = 'folder';
            after = payload.folder_id || '';
            target = after ? names.folder : '';
            key = !after ? 'undo.change.folderNone' : (target ? 'undo.change.folder' : 'undo.change.folderUnnamed');
        } else if (target) key = after ? 'undo.change.tagAdded' : 'undo.change.tagRemoved';
        root.prksShowChange({
            text: T(key, { count: count, target: target }),
            target: target,
            steps: changes.map(change => ({
                kind: kind, id: change.work_id, part: change.tag_id, after: after,
                before: kind === 'tag' ? !after : change.previous, revision: change.revision,
                context: tags.get(change.tag_id),
            })),
        });
    }

    function selectedTagOp() {
        const sheet = document.getElementById('prks-bulk-sheet');
        const active = sheet && sheet.querySelector('[data-tag-op].prks-segmented__btn--active');
        return active ? String(active.getAttribute('data-tag-op') || 'add') : 'add';
    }

    /** The tags of the one file that the marks in the sheet add or remove. */
    function changedTags() {
        const held = state.file?.held;
        if (!held) return [];
        const chosen = new Set(selectedTagIds());
        return Array.from(state.tagsById.values())
            .filter(tag => held.has(String(tag.id)) !== chosen.has(String(tag.id)))
            .map(tag => ({ tag, present: chosen.has(String(tag.id)) }));
    }

    function canApplySheet() {
        if (selectedIds().length === 0 || searchRefreshPending()) return false;
        if (state.sheetKind === 'review') return true;
        if (state.sheetKind === 'status') return !!selectedStatus();
        if (state.sheetKind === 'folder') {
            return state.catalogueReady && selectedFolderId() !== undefined;
        }
        if (state.sheetKind === 'tags') {
            if (state.file) return state.catalogueReady && changedTags().length > 0;
            return state.catalogueReady && selectedTagIds().length > 0 && !!selectedTagOp();
        }
        return false;
    }

    function updateSheetConfirm() {
        const parts = sheetParts();
        if (!parts.confirm) return;
        const n = selectedIds().length;
        let text = '';
        if (state.sheetKind === 'status') {
            const st = selectedStatus();
            text = st
                ? T('bulk.confirm.status', { files: filesText(n), status: statusLabel(st) })
                : T('bulk.confirm.chooseStatus');
        } else if (state.sheetKind === 'folder') {
            const fid = selectedFolderId();
            if (!state.catalogueReady) text = T('bulk.confirm.foldersUnavailable');
            else if (fid === undefined) text = T('bulk.confirm.chooseFolder');
            else if (fid === null) text = T('bulk.confirm.removeFolder', { files: filesText(n) });
            else if (selectedFolderName()) text = T('bulk.confirm.move', { files: filesText(n), folder: selectedFolderName() });
            else text = T('bulk.confirm.moveSelected', { files: filesText(n) });
        } else if (state.sheetKind === 'tags') {
            const tags = selectedTagIds();
            const op = selectedTagOp();
            if (!state.catalogueReady) text = T('bulk.confirm.tagsUnavailable');
            else if (state.file) {
                const changed = changedTags().length;
                text = changed ? T('bulk.confirm.fileTags', { count: changed }) : T('bulk.confirm.chooseFileTags');
            }
            else if (!tags.length) text = T('bulk.confirm.chooseTags');
            else {
                const params = { tags: T('bulk.tagCount', { count: tags.length }), files: filesText(n) };
                text = T(op === 'remove' ? 'bulk.confirm.removeTags' : 'bulk.confirm.addTags', params);
            }
        }
        parts.confirm.textContent = text;
        if (parts.apply) {
            if (!state.submitting) parts.apply.textContent = applyIdleLabel();
            parts.apply.disabled = !canApplySheet() || state.submitting;
        }
    }

    function renderStatusBody() {
        const values = statusValues();
        let html =
            '<div class="prks-segmented-wrap prks-segmented-wrap--status-row"><div class="prks-segmented prks-segmented--status prks-segmented--single-row" role="group" aria-label="' + esc(T('bulk.fileStatus')) + '">';
        values.forEach((v) => {
            const icon =
                typeof root.prksProgressStatusIconHtml === 'function'
                    ? root.prksProgressStatusIconHtml(v, { className: 'prks-segmented__btn-icon', size: 'sm' })
                    : '';
            html +=
                '<button type="button" class="prks-segmented__btn" data-value="' +
                esc(v) +
                '" aria-pressed="false">' +
                (icon ? '<span class="prks-segmented__btn-icon">' + icon + '</span>' : '') +
                '<span class="prks-segmented__btn-label">' +
                esc(statusLabel(v)) +
                '</span></button>';
        });
        html += '</div></div>';
        return html;
    }

    function flattenFolders(list) {
        const rows = Array.isArray(list) ? list.slice() : [];
        const byId = new Map(rows.map((f) => [f.id, f]));
        const labelFn =
            typeof root.prksFolderPathLabel === 'function'
                ? function (f) {
                      return root.prksFolderPathLabel(f.id, byId) || f.title || T('bulk.folder');
                  }
                : function (f) {
                      return f.title || T('bulk.folder');
                  };
        return rows
            .map(f => ({
                id: f.id, label: labelFn(f), title: f.title || T('bulk.folder'),
                parent: byId.has(f.parent_id) ? labelFn(byId.get(f.parent_id)) : '',
            }))
            .sort((a, b) => root.prksCompareNames(a.label, b.label));
    }

    function choiceKey(text) {
        return root.prksNameFilterKey(text);
    }

    function nameRank(name, query) {
        if (root.prksKeyIs(name, query)) return 0;
        if (root.prksKeyStarts(name, query)) return 1;
        return root.prksNameMatches(name, query) ? 2 : 3;
    }

    function choiceSearch(folders) {
        return choiceSearchField(T(folders ? 'folders.library.searchFolders' : 'tags.searchTags'), !folders);
    }

    function choiceSearchField(placeholder, reviewTags = false) {
        const label = esc(placeholder);
        const icon = typeof root.prksTagSearchIconHtml === 'function' ? root.prksTagSearchIconHtml() : '';
        return '<div class="tag-add-shell tag-add-shell--flush prks-bulk-search">' +
            '<div class="tag-add-shell__field">' + icon +
            '<input type="search" class="tag-add-shell__input" data-bulk-search maxlength="300" autocomplete="off" ' +
            'aria-label="' + label + '" placeholder="' + label + '">' +
            '<button type="button" class="tag-add-shell__clear" aria-label="' + esc(T('common.clearSearch')) +
            '" data-bulk-reset hidden>&times;</button></div></div>' +
            '<div class="prks-bulk-results"><span role="status" data-bulk-results></span>' +
            (!reviewTags ? '' : '<button type="button" class="prks-btn prks-btn--secondary prks-btn--sm" data-bulk-review></button>') +
            '</div>';
    }

    // The catalog belongs to this opening only. Keep the original inputs so
    // selected tags survive a new query and the existing payload stays authoritative.
    function bindChoiceSearch(parts, folders, rows) {
        const body = parts.body;
        const search = body.querySelector('[data-bulk-search]');
        if (!search) return;
        const reset = body.querySelector('[data-bulk-reset]');
        const review = body.querySelector('[data-bulk-review]');
        const results = body.querySelector('[data-bulk-results]');
        const list = body.querySelector('.prks-bulk-choice-list');
        const aliasesByTag = new Map();
        if (!folders) {
            for (const tag of rows) {
                const names = Array.isArray(tag.aliases) ? tag.aliases : [];
                aliasesByTag.set(String(tag.id), names.map(text => ({ text, key: choiceKey(text) })));
            }
        }
        const choices = Array.from(list.querySelectorAll('label'), label => {
            const input = label.querySelector('input');
            const title = label.querySelector('.prks-bulk-folder-label, .prks-bulk-tag-label')?.textContent || label.textContent;
            const name = choiceKey(title);
            const path = choiceKey(input.getAttribute('data-folder-path') || '');
            const aliases = aliasesByTag.get(input.value) || [];
            const detail = label.querySelector('[data-tag-alias]');
            return { label, input, title, name, path, aliases, detail };
        });
        let selectedOnly = false;

        function filter() {
            const query = choiceKey(search.value);
            const hasTags = review && choices.some(choice => choice.input.checked);
            if (!hasTags) selectedOnly = false;
            const visible = [];
            let matches = 0;
            for (const choice of choices) {
                const { label, input, title, name, path } = choice;
                const unfile = folders && input.value === '';
                let rank = query ? nameRank(name, query) : 0;
                let hint = '';
                for (const alias of choice.aliases) {
                    if (!rank) break;
                    const aliasRank = nameRank(alias.key, query);
                    if (aliasRank < rank) {
                        rank = aliasRank;
                        hint = alias.text;
                    }
                }
                if (choice.detail && choice.detail.textContent !== hint) choice.detail.textContent = hint;
                const shown = selectedOnly ? input.checked : !query || (!unfile && (rank < 3 || root.prksNameMatches(path, query)));
                label.hidden = !shown;
                // A hidden destination must never remain actionable.
                if (folders && !shown) input.checked = false;
                if (shown && !unfile) matches++;
                const spelled = !!query && !rank &&
                    [title, ...choice.aliases.map(alias => alias.text)].some(text => root.prksSameSpelling(text, search.value));
                if (shown) visible.push({ label, rank: spelled ? -1 : rank });
            }
            // Move only out-of-order rows so checking a tag keeps focus.
            visible.sort((a, b) => a.rank - b.rank);
            let cursor = list.firstElementChild;
            for (const { label } of visible) {
                while (cursor?.hidden) cursor = cursor.nextElementSibling;
                if (label === cursor) cursor = cursor.nextElementSibling;
                else list.insertBefore(label, cursor);
            }
            reset.hidden = !search.value;
            if (review) {
                review.disabled = !hasTags;
                review.textContent = T(selectedOnly ? 'bulk.showAll' : 'bulk.showSelected');
            }
            results.textContent = matches
                ? T(folders ? 'bulk.folderCount' : 'bulk.tagCount', { count: matches })
                : T(folders ? 'folders.tree.noMatch' : 'bulk.noTagMatches');
            updateSheetConfirm();
        }

        function showMatches() {
            selectedOnly = false;
            list.scrollTop = 0;
            filter();
        }
        search.addEventListener('input', showMatches);
        search.addEventListener('keydown', event => {
            if (event.key !== 'ArrowDown' || event.isComposing || !search.value.trim()) return;
            const first = list.querySelector('label:not([hidden]) input');
            if (!first) return;
            event.preventDefault();
            first.focus();
        });
        reset.addEventListener('click', () => {
            search.value = '';
            showMatches();
            search.focus();
        });
        if (review) {
            review.addEventListener('click', () => {
                selectedOnly = !selectedOnly;
                search.value = '';
                list.scrollTop = 0;
                filter();
            });
            list.addEventListener('change', event => {
                const focused = event.target === document.activeElement;
                filter();
                // Unchecking a reviewed tag hides its row. Keep keyboard focus in the list.
                if (selectedOnly && focused) list.querySelector('input:checked').focus();
            });
        }
        filter();
        if (document.activeElement === parts.title && root.matchMedia?.('(pointer: fine)').matches) search.focus();
    }

    function renderFolderBody(folders) {
        const rows = flattenFolders(folders);
        let html =
            '<label class="prks-bulk-choice"><input type="radio" name="prks-bulk-folder" value="">' +
            '<span class="prks-bulk-folder-label">' + esc(T('bulk.noFolder')) + '</span></label>';
        rows.forEach((f) => {
            html +=
                '<label class="prks-bulk-choice"><input type="radio" name="prks-bulk-folder" value="' +
                esc(f.id) + '" data-folder-path="' + esc(f.label) +
                '"><span><span class="prks-bulk-folder-label">' + esc(f.title) + '</span>' +
                (f.parent ? '<span class="prks-bulk-choice-detail">' + esc(f.parent) + '</span>' : '') +
                '</span></label>';
        });
        return (rows.length ? choiceSearch(true) : '') + '<div class="prks-bulk-choice-list">' + html + '</div>';
    }

    /** `held`: the tags of the one file, marked from the start. */
    function renderTagsBody(tags, held) {
        const list = Array.isArray(tags) ? tags.slice() : [];
        list.sort((a, b) =>
            root.prksCompareNames(a.name, b.name)
        );
        let html = held ? '' :
            '<div class="prks-segmented prks-segmented--normal prks-bulk-tag-op" role="group" aria-label="' + esc(T('bulk.tagOperation')) + '">' +
            '<button type="button" class="prks-segmented__btn prks-segmented__btn--active" data-tag-op="add" aria-pressed="true">' + esc(T('bulk.addTags')) + '</button>' +
            '<button type="button" class="prks-segmented__btn" data-tag-op="remove" aria-pressed="false">' + esc(T('bulk.removeTags')) + '</button>' +
            '</div>';
        if (!list.length) {
            return '<p class="meta-row">' + esc(T('bulk.emptyTags')) + '</p>';
        }
        html += choiceSearch(false) + '<div class="prks-bulk-choice-list">';
        list.forEach((t) => {
            html +=
                '<label class="prks-bulk-choice"><input type="checkbox" name="prks-bulk-tag" value="' +
                esc(t.id) + '"' + (held?.has(String(t.id)) ? ' checked' : '') +
                '><span><span class="prks-bulk-tag-label">' + esc(t.name || T('bulk.tag')) + '</span>' +
                '<span class="prks-bulk-choice-detail" data-tag-alias></span></span></label>';
        });
        html += '</div>';
        return html;
    }

    /* Citation export (#41). The Vue citations module owns the request, the
     * formatting and the clipboard or download (`window.prksCitations`); this
     * sheet only offers the four actions for the current selection. */
    const CITE_ACTIONS = [
        ['formatted', 'bulk.cite.formatted'],
        ['bibtex', 'bulk.cite.bibtex'],
        ['bib-file', 'bulk.cite.bibFile'],
        ['csl-json-file', 'bulk.cite.cslJsonFile'],
    ];

    const CITE_WITHOUT = {
        author: 'bulk.cite.without.author',
        year: 'bulk.cite.without.year',
        title: 'bulk.cite.without.title',
    };

    function renderCiteBody() {
        const style = citeStyleText();
        return (
            '<div class="prks-bulk-cite-actions">' +
            CITE_ACTIONS.map(function (pair) {
                return '<button type="button" class="prks-btn prks-btn--secondary" data-bulk-cite="' +
                    pair[0] + '">' + esc(T(pair[1])) + '</button>';
            }).join('') +
            '<button type="button" class="prks-btn prks-btn--secondary" data-bulk-annotated>' +
            esc(T('citations.annotated.open')) + '</button>' +
            '</div>' +
            (style ? '<p class="meta-row" data-bulk-cite-style>' + esc(style) + '</p>' : '') +
            '<div data-bulk-cite-incomplete role="status"></div>'
        );
    }

    /* The check needs the server, as every citation does. When it fails, the
     * sheet says nothing: the export itself reports the connection. */
    async function showIncompleteCitations(parts, loadId) {
        const ids = selectedIds();
        const read = root.prksCitations?.incompleteSelection;
        if (typeof read !== 'function') return;
        const rows = await read(ids).catch(() => []);
        if (state.sheetKind !== 'cite' || state.catalogueLoadId !== loadId || !rows.length) return;
        const host = parts.body.querySelector('[data-bulk-cite-incomplete]');
        if (!host) return;
        const make = (tag, text, className) => {
            const el = document.createElement(tag);
            if (text) el.textContent = text;
            if (className) el.className = className;
            return el;
        };
        host.appendChild(make('p',
            T('bulk.cite.incomplete', { count: rows.length, files: filesText(ids.length) }), 'prks-bulk-cite-note'));
        const list = host.appendChild(make('ul', '', 'prks-bulk-cite-incomplete'));
        for (const row of rows) {
            const item = list.appendChild(make('li'));
            const link = item.appendChild(make('a', row.title || T('common.untitled')));
            link.setAttribute('href', '#/works/' + encodeURIComponent(row.id));
            item.appendChild(make('span', row.missing.map(field => T(CITE_WITHOUT[field])).join(' · '), 'meta-row'));
        }
    }

    function citeStyleText() {
        const api = root.prksCitations;
        const style = api && typeof api.libraryStyleLabel === 'function' ? api.libraryStyleLabel() : '';
        return style ? T('bulk.cite.style', { style: style }) : '';
    }

    function citeDoneText(kind, result) {
        const n = result.cited;
        const what = filesText(n);
        let text = kind === 'bib-file' || kind === 'csl-json-file'
            ? T('bulk.cite.downloaded', { files: what })
            : T(kind === 'bibtex' ? 'bulk.cite.copiedBibtex' : 'bulk.cite.copiedBibliography', { files: what });
        if (result.missing) {
            text += ' ' + T('bulk.cite.missing', { count: result.missing });
        }
        return text;
    }

    async function runCite(button) {
        if (searchRefreshPending()) return;
        const kind = button.getAttribute('data-bulk-cite');
        const api = root.prksCitations;
        const parts = sheetParts();
        if (!kind || state.submitting || !parts.confirm) return;
        setSheetError('');
        parts.confirm.textContent = '';
        if (!api || typeof api.exportSelection !== 'function') {
            setSheetError(T('bulk.cite.unavailable'));
            return;
        }
        state.submitting = true;
        if (typeof root.prksSetButtonBusy === 'function') root.prksSetButtonBusy(button, true, { busyLabel: T('common.status.working') });
        try {
            const result = await api.exportSelection(selectedIds(), kind);
            if (state.sheetKind === 'cite') {
                parts.confirm.textContent = citeDoneText(kind, result);
                // The export may have found that the shown style is gone.
                const shown = parts.body && parts.body.querySelector('[data-bulk-cite-style]');
                if (shown) shown.textContent = citeStyleText();
            }
        } catch (e) {
            if (state.sheetKind === 'cite') {
                setSheetError(e && e.name === 'CitationExportError' && e.message
                    ? e.message
                    : T('bulk.cite.failed'));
            }
        } finally {
            state.submitting = false;
            if (typeof root.prksSetButtonBusy === 'function') root.prksSetButtonBusy(button, false);
        }
    }

    // Review a snapshot without mutating the live selection until the user confirms.
    // The lists on the page name the files, so this works offline and across all browse routes.
    function renderSelectionReview(parts) {
        const files = listedWorks();
        const rows = selectedIds().map(id => {
            const file = files.get(id);
            const title = file ? file.title : id;
            const meta = file?.meta;
            const note = !file ? T('bulk.unavailableFile') : !file.shown ? T('bulk.hiddenFile') : '';
            return '<label class="prks-bulk-choice prks-bulk-file">' +
                '<input type="checkbox" name="prks-bulk-file" value="' + esc(id) + '" checked>' +
                '<span><span class="prks-bulk-file__name">' + esc(title) + '</span>' +
                (meta ? '<span class="prks-bulk-file__meta">' + esc(meta) + '</span>' : '') +
                (note ? '<span class="prks-bulk-file__note">' + esc(note) + '</span>' : '') +
                '</span></label>';
        });
        parts.title.textContent = T('bulk.selectedFiles');
        parts.body.innerHTML = (rows.length > 5 ? choiceSearchField(T('bulk.findFiles')) : '') +
            '<div class="prks-bulk-choice-list prks-bulk-files">' + rows.join('') + '</div>';
        const search = parts.body.querySelector('[data-bulk-search]');
        if (!search) return;
        const reset = parts.body.querySelector('[data-bulk-reset]');
        const results = parts.body.querySelector('[data-bulk-results]');
        const list = parts.body.querySelector('.prks-bulk-files');
        const key = text => root.prksNameFilterKey(text);
        const choices = Array.from(list.children, label => ({
            label, text: key(Array.from(label.querySelectorAll('.prks-bulk-file__name, .prks-bulk-file__meta'),
                el => el.textContent).join(' ')),
        }));
        function filter() {
            const query = key(search.value);
            let matches = 0;
            for (const { label, text } of choices) {
                label.hidden = !root.prksNameMatches(text, query);
                if (!label.hidden) matches++;
            }
            list.scrollTop = 0;
            results.textContent = matches ? filesText(matches) : T('folders.recent.noMatch');
            reset.hidden = !search.value;
        }
        search.addEventListener('input', filter);
        reset.addEventListener('click', () => {
            search.value = '';
            filter();
            search.focus();
        });
        filter();
    }

    function reviewExclusions() {
        return document.querySelectorAll('#prks-bulk-sheet input[name="prks-bulk-file"]:not(:checked)');
    }

    async function openSheet(kind) {
        if (searchRefreshPending()) return;
        if (!state.active && !state.file) return;
        if (selectedIds().length === 0) return;
        const file = state.file;
        const parts = sheetParts();
        if (!parts.body) return;
        const loadId = ++state.catalogueLoadId;
        state.sheetKind = kind;
        state.catalogueReady = kind === 'status';
        setSheetError('');
        parts.sheet.classList.remove('hidden');
        parts.sheet.setAttribute('aria-hidden', 'false');
        if (kind === 'cite') {
            parts.title.textContent = T('bulk.cite.title', { files: filesText(state.ids.size) });
            parts.body.innerHTML = renderCiteBody();
            if (parts.apply) parts.apply.hidden = true;
            if (parts.cancel) parts.cancel.textContent = T('common.action.close');
            parts.confirm.textContent = '';
            if (parts.title.focus) parts.title.focus();
            await showIncompleteCitations(parts, loadId);
            return;
        }
        if (parts.apply) parts.apply.hidden = false;
        if (parts.cancel) parts.cancel.textContent = T('common.action.cancel');
        if (kind === 'review') {
            renderSelectionReview(parts);
            if (parts.title.focus) parts.title.focus();
        } else if (kind === 'status') {
            parts.title.textContent = T('bulk.setProgress');
            parts.body.innerHTML = renderStatusBody();
            if (parts.title.focus) parts.title.focus();
        } else if (kind === 'folder' || kind === 'tags') {
            const folders = kind === 'folder';
            parts.title.textContent = T(folders ? 'bulk.moveToFolder' : 'bulk.tags');
            parts.body.innerHTML = '<p class="meta-row">' + esc(T(folders ? 'bulk.load.folders' : 'bulk.load.tags')) + '</p>';
            updateSheetConfirm();
            if (parts.title.focus) parts.title.focus();
            let result;
            try {
                const fn = kind === 'folder' ? root.fetchFolders : root.fetchTags;
                if (typeof fn !== 'function') throw new Error('Catalogue reader unavailable.');
                result = await fn({ requireAvailable: true, withSource: true });
                if (!result || !Array.isArray(result.rows)) {
                    throw new Error('Catalogue reader returned no valid rows.');
                }
                if (file && !folders) file.held = await file.readTags();
            } catch (_e) {
                if (state.sheetKind !== kind || state.catalogueLoadId !== loadId) return;
                state.catalogueReady = false;
                setSheetError(T(folders ? 'bulk.load.foldersFailed' : 'bulk.load.tagsFailed'));
                parts.body.innerHTML =
                    '<button type="button" class="prks-btn prks-btn--secondary" data-bulk-retry="' +
                    kind + '">' + esc(T(folders ? 'bulk.load.retryFolders' : 'bulk.load.retryTags')) + '</button>';
                updateSheetConfirm();
                return;
            }
            if (state.sheetKind !== kind || state.catalogueLoadId !== loadId) return;
            state.catalogueReady = true;
            if (!folders) state.tagsById = new Map(result.rows.map(({ id, name, color }) => [String(id), { id, name, color }]));
            const cached = result.source === 'cache' || result.source === 'stale-cache';
            const note = cached
                ? '<p class="meta-row">' + esc(T(folders ? 'bulk.load.cachedFolders' : 'bulk.load.cachedTags')) + '</p>'
                : '';
            parts.body.innerHTML = note +
                (folders ? renderFolderBody(result.rows) : renderTagsBody(result.rows, file?.held));
            bindChoiceSearch(parts, folders, result.rows);
        }
        if (typeof root.prksRefreshIcons === 'function') root.prksRefreshIcons(parts.sheet);
        updateSheetConfirm();
    }

    function onSheetClick(e) {
        const t = e.target;
        if (!t || !t.closest) return;
        if (t.closest('[data-bulk-cancel]')) {
            if (state.submitting) return;
            dismissSheet();
            return;
        }
        const retry = t.closest('[data-bulk-retry]');
        if (retry) {
            if (!state.submitting) void openSheet(retry.getAttribute('data-bulk-retry'));
            return;
        }
        if (t.closest('[data-bulk-annotated]')) {
            const ids = selectedIds();
            closeSheet();
            root.prksCitations?.openAnnotated?.(ids);
            return;
        }
        const cite = t.closest('[data-bulk-cite]');
        if (cite && state.sheetKind === 'cite') {
            void runCite(cite);
            return;
        }
        const openKind = t.closest('[data-bulk-open]');
        if (openKind) {
            openSheet(openKind.getAttribute('data-bulk-open'));
            return;
        }
        const statusBtn = t.closest('.prks-segmented__btn[data-value]');
        if (statusBtn && state.sheetKind === 'status') {
            const wrap = statusBtn.closest('.prks-segmented');
            if (wrap) {
                wrap.querySelectorAll('.prks-segmented__btn').forEach((b) => {
                    const on = b === statusBtn;
                    b.classList.toggle('prks-segmented__btn--active', on);
                    b.setAttribute('aria-pressed', on ? 'true' : 'false');
                });
            }
            updateSheetConfirm();
            return;
        }
        const tagOp = t.closest('[data-tag-op]');
        if (tagOp && state.sheetKind === 'tags') {
            const wrap = tagOp.closest('.prks-segmented');
            if (wrap) {
                wrap.querySelectorAll('[data-tag-op]').forEach((b) => {
                    const on = b === tagOp;
                    b.classList.toggle('prks-segmented__btn--active', on);
                    b.setAttribute('aria-pressed', on ? 'true' : 'false');
                });
            }
            updateSheetConfirm();
            return;
        }
        if (t.closest('[data-bulk-apply]')) {
            void submitSheet();
        }
    }

    function onSheetChange(e) {
        if (!state.sheetKind) return;
        const t = e.target;
        if (!t) return;
        if (t.name === 'prks-bulk-folder' || t.name === 'prks-bulk-file') updateSheetConfirm();
    }

    function buildPayload() {
        const ids = selectedIds();
        if (state.sheetKind === 'status') {
            return { work_ids: ids, action: 'set_status', status: selectedStatus() };
        }
        if (state.sheetKind === 'folder') {
            return { work_ids: ids, action: 'move_folder', folder_id: selectedFolderId() };
        }
        if (state.sheetKind === 'tags') {
            const op = selectedTagOp() === 'remove' ? 'remove_tags' : 'add_tags';
            return { work_ids: ids, action: op, tag_ids: selectedTagIds() };
        }
        return null;
    }

    function applyIdleLabel() {
        if (state.sheetKind === 'review') {
            const kept = state.ids.size - reviewExclusions().length;
            return kept > 0 ? T('bulk.keepFiles', { files: filesText(kept) }) : T('bulk.clearSelection');
        }
        if (state.sheetKind === 'status') {
            const n = state.ids.size;
            const status = selectedStatus();
            return status
                ? T('bulk.markStatus', { files: filesText(n), status: statusLabel(status) })
                : T('bulk.setStatusFor', { files: filesText(n) });
        }
        return T('bulk.apply');
    }

    function setSubmitting(on) {
        state.submitting = !!on;
        const parts = sheetParts();
        // Keep a focus target while every control is disabled. An offline
        // alert can then restore focus to the heading when it closes.
        if (on && state.sheetKind && !higherModalOpen()) parts.title?.focus?.();
        if (parts.body) parts.body.inert = !!on;
        if (parts.apply) {
            parts.apply.disabled = on || !canApplySheet();
            parts.apply.textContent = on ? T('common.status.working') : applyIdleLabel();
        }
        const cancel = parts.sheet && parts.sheet.querySelector('button[data-bulk-cancel]');
        if (cancel) cancel.disabled = !!on;
        if (!on && state.sheetKind && !higherModalOpen()) parts.apply?.focus?.();
        syncCountUi();
    }

    function refreshCurrentRoute(captured) {
        const route = captured && captured.route ? captured.route : currentRoute();
        if (typeof root.prksCaptureCurrentRouteState === 'function') {
            root.prksCaptureCurrentRouteState(route, root.prksGetMainTabContext?.());
        }
        if (typeof root.prksNavigate === 'function') {
            root.prksNavigate(route.canonicalHash || route.hash, {
                replace: true,
                internalRefresh: route.name === 'search',
            });
        } else if (typeof root.handleRoute === 'function') {
            void root.handleRoute();
        }
    }

    function stillOnCaptured(captured) {
        if (!captured) return false;
        if (captured.gen != null && typeof root.prksFocusedRouteGeneration === 'function' && captured.gen !== root.prksFocusedRouteGeneration()) return false;
        const now = currentRoute();
        if (captured.hash && now.canonicalHash !== captured.hash) return false;
        return true;
    }

    async function runBulkPayload(payload) {
        if (searchRefreshPending()) return;
        if (!payload || state.submitting) return;
        const captured = {
            gen: typeof root.prksFocusedRouteGeneration === 'function' ? root.prksFocusedRouteGeneration() : 0,
            hash: currentRoute().canonicalHash,
            route: currentRoute(),
        };
        state.inFlightGen = captured.gen;
        state.inFlightHash = captured.hash;
        setSubmitting(true);
        setSheetError('');
        try {
            const fn = typeof root.bulkUpdateWorks === 'function' ? root.bulkUpdateWorks : null;
            if (!fn) throw new Error(T('bulk.updateFailed'));
            const names = { folder: selectedFolderName(), tag: selectedTagName(payload) };
            const tags = state.tagsById;
            const answer = await fn(payload);
            showBulkChange(payload, answer, names, tags);
            if (!stillOnCaptured(captured)) return { stale: true, ok: true };
            closeSheet();
            exitSelection();
            if (stillOnCaptured(captured)) refreshCurrentRoute(captured);
            return { stale: false, ok: true };
        } catch (err) {
            if (!stillOnCaptured(captured)) return { stale: true, ok: false };
            setSubmitting(false);
            const msg =
                err && err.message ? String(err.message) : T('bulk.updateFailed');
            setSheetError(msg);
            updateSheetConfirm();
            return { stale: false, ok: false, error: msg };
        } finally {
            state.inFlightGen = null;
            state.inFlightHash = '';
        }
    }

    /** Opens the Folder or Tags sheet for one file. `file` saves the choice, also offline. */
    function openFileSheet(file, kind) {
        if (state.active || state.submitting) return;
        closeSheet();
        state.file = file;
        void openSheet(kind);
    }

    async function submitFile(file) {
        const folders = state.sheetKind === 'folder';
        setSubmitting(true);
        setSheetError('');
        try {
            if (folders) await file.move(selectedFolderId() || '', selectedFolderName());
            else await file.saveTags(changedTags(), (tag, present) => {
                if (present) file.held.add(String(tag.id));
                else file.held.delete(String(tag.id));
                // A later tag can fail, and the lists show what is saved once the sheet closes.
                file.saved = true;
            });
        } catch (err) {
            if (state.file !== file) {
                if (file.saved) file.changed();
                return;
            }
            setSubmitting(false);
            setSheetError((err && err.message) || T('bulk.updateFailed'));
            updateSheetConfirm();
            return;
        }
        file.saved = true;
        if (state.file === file) dismissSheet();
        else file.changed();
    }

    async function submitSheet() {
        if (state.submitting || !canApplySheet()) return;
        if (state.file) return submitFile(state.file);
        if (state.sheetKind === 'review') {
            // Only subtract. A route refresh can prune IDs while the dialog is open.
            reviewExclusions().forEach(input => state.ids.delete(input.value));
            decorateAll();
            syncCountUi();
            dismissSheet();
            return;
        }
        const payload = buildPayload();
        if (!payload) return;
        return runBulkPayload(payload);
    }

    function onRouteWillChange(prevHash, nextHash) {
        const prev =
            typeof root.prksParseRoute === 'function' ? root.prksParseRoute(prevHash || '') : { canonicalHash: prevHash };
        const next =
            typeof root.prksParseRoute === 'function' ? root.prksParseRoute(nextHash || '') : { canonicalHash: nextHash };
        if ((prev.canonicalHash || '') !== (next.canonicalHash || '')) {
            if (state.active || state.ids.size) exitSelection();
            else if (state.file) closeSheet();
        }
    }

    function onRouteFinished(route, contentDiv) {
        mountSelectButton(contentDiv, route);
        if (state.active && isSupportedRoute(route, contentDiv)) {
            // A background refresh can also finish while selection was already
            // active. Never keep an absent Work in the next bulk operation.
            if (route.name === 'search' && contentDiv === (root.prksGetMainTabContext?.()?.root || pageContent())) {
                const current = new Set(root.prksWorkListsIn(contentDiv).flatMap(list => list.works().map(work => work.id)));
                const previousSize = state.ids.size;
                for (const id of state.ids) {
                    if (!current.has(id)) state.ids.delete(id);
                }
                if (state.sheetKind === 'review' && previousSize !== state.ids.size) {
                    syncCountUi();
                    dismissSheet();
                } else updateSheetConfirm();
            }
            decorateAll();
            setToolbarVisible(true);
            syncCountUi();
        } else if (!isSupportedRoute(route, contentDiv) && state.active) {
            exitSelection();
        }
        state.lastResolvedHash = route && (route.canonicalHash || route.hash) ? route.canonicalHash || route.hash : '';
    }

    function wrapFinish() {
        const orig = root.prksFinishRouteRender;
        if (typeof orig === 'function' && orig._prksBulkWrapped) return;
        function wrapped(ctx, route, generation, contentDiv, options) {
            const ok = typeof orig === 'function' ? orig(ctx, route, generation, contentDiv, options) : true;
            if (ok !== false) onRouteFinished(route, contentDiv);
            return ok;
        }
        wrapped._prksBulkWrapped = true;
        root.prksFinishRouteRender = wrapped;
    }

    function wrapHandleRoute() {
        const orig = root.handleRoute;
        if (typeof orig !== 'function' || orig._prksBulkWrapped) return typeof orig === 'function';
        function wrapped() {
            const prev = state.lastResolvedHash || '';
            const next = root.location ? root.location.hash : '';
            onRouteWillChange(prev, next);
            return orig.apply(this, arguments);
        }
        wrapped._prksBulkWrapped = true;
        root.handleRoute = wrapped;
        return true;
    }

    function init() {
        if (state.inited) return;
        state.inited = true;
        if (typeof document === 'undefined') return;
        ensureToolbar();
        ensureSheet();
        document.addEventListener('click', onCardClickCapture, true);
        document.addEventListener('mousedown', onCardMouseDownCapture, true);
        document.addEventListener('change', onCardChange);
        document.addEventListener('keydown', onKeydownCapture, true);
        wrapFinish();
        wrapHandleRoute();
    }

    function resetForTests() {
        state.active = false;
        state.ids = new Set();
        state.submitting = false;
        state.sheetKind = null;
        state.lastResolvedHash = '';
        closeSheet();
        setToolbarVisible(false);
        decorateAll();
    }

    const api = {
        PRKS_BULK_SUPPORTED_ROUTES: PRKS_BULK_SUPPORTED_ROUTES,
        prksWorkSelectionIsSupportedRoute: (route) => isSupportedRoute(route) && !searchRefreshPending(),
        prksWorkSelectionIsActive: function () {
            return !!state.active;
        },
        prksWorkSelectionTakesClick: function (e) {
            return !!clickedCard(e);
        },
        prksWorkSelectionGetIds: selectedIds,
        prksWorkSelectionCountText: function () {
            return countLabel(state.ids.size);
        },
        prksWorkSelectionEnter: enterSelection,
        prksWorkSelectionExit: exitSelection,
        prksWorkSelectionToggle: toggleId,
        prksWorkSelectionSelectAllVisible: selectAllVisible,
        prksWorkSelectionClear: clearSelected,
        prksWorkSelectionDecorate: decorateAll,
        prksWorkSelectionOpenSheet: openSheet,
        prksWorkSelectionOpenFileSheet: openFileSheet,
        prksWorkSelectionSubmit: submitSheet,
        prksWorkSelectionSubmitPayload: runBulkPayload,
        prksWorkSelectionInit: init,
        prksWorkSelectionResetForTests: resetForTests,
        prksWorkSelectionOnRouteFinished: onRouteFinished,
        prksWorkSelectionOnRouteWillChange: onRouteWillChange,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function () {
                init();
                wrapHandleRoute();
            });
        } else {
            init();
            wrapHandleRoute();
        }
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
