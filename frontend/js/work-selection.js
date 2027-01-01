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
        /* Counts the times Select mode opened. */
        session: 0,
        /* The one file a sheet is open for, without Select mode. */
        file: null,
        sheetKind: null,
        error: '',
        inited: false,
        lastResolvedHash: '',
    };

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
                if (shown || !files.has(work.id)) files.set(work.id, { title: work.title, meta: work.meta, video: work.video, shown });
            }
        }
        return files;
    }

    function shownIds() {
        return Array.from(listedWorks()).filter(([, file]) => file.shown).map(([id]) => id);
    }

    /** Vue draws the bar and the window from this copy (features/work-selection). */
    function publish() {
        document.body?.classList.toggle('prks-bulk-selection-active', state.active);
        root.prksShowWorkSelection?.({
            active: state.active, session: state.session, ids: Array.from(state.ids), submitting: state.submitting,
            sheet: state.sheetKind, file: state.file, error: state.error,
        });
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
        btn.innerHTML = root.prksIcon?.('square-check', { size: 'nav' }) || '';
        const label = document.createElement('span');
        label.className = 'prks-btn__label';
        label.textContent = btn.title;
        btn.appendChild(label);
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
        state.session += 1;
        const btn = document.querySelector('.prks-work-select-btn');
        if (btn) {
            btn.hidden = true;
            btn.setAttribute('aria-pressed', 'true');
        }
        decorateAll();
        publish();
    }

    /** The window closes. The bar takes the focus back; a card does it itself. */
    function dismissSheet() {
        closeSheet({ returnFocus: true });
    }

    function closeSheet({ returnFocus = false } = {}) {
        const file = state.file;
        state.file = null;
        state.sheetKind = null;
        state.submitting = false;
        state.error = '';
        publish();
        if (returnFocus) file?.returnFocus();
        if (file?.saved) file.changed();
    }

    function exitSelection(opts) {
        const options = opts || {};
        closeSheet();
        state.active = false;
        state.ids = new Set();
        state.anchor = '';
        state.submitting = false;
        decorateAll();
        const btn = document.querySelector('.prks-work-select-btn');
        if (btn) {
            btn.hidden = false;
            btn.setAttribute('aria-pressed', 'false');
        }
        publish();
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
        publish();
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
        publish();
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
        publish();
    }

    function clearSelected() {
        state.ids = new Set();
        state.anchor = '';
        decorateAll();
        publish();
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
        return root.prksAnyModalOpen?.() || root.prksIsModalConfirmOpen?.() || root.prksIsModalUnsavedConfirmOpen?.() ||
            !!document.getElementById('prks-research-picker');
    }

    function onKeydownCapture(e) {
        // The window and the menus of the bar have their own keys.
        if (!state.active || state.sheetKind || higherModalOpen() || e.target?.closest?.('[role="menu"]')) return;
        if (e.key === 'Escape') {
            // Let the focused filter clear its query before leaving selection mode.
            if (e.target?.matches?.('.prks-name-filter input') &&
                (e.target.value || e.isComposing)) return;
            e.preventDefault();
            e.stopPropagation();
            exitSelection();
            return;
        }
        if (state.submitting) return;
        if (e.shiftKey && extendByKey(e)) {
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

    function statusLabel(value) {
        return typeof root.prksWorkStatusLabel === 'function' ? root.prksWorkStatusLabel(value) : value;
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

    function openSheet(kind) {
        if (searchRefreshPending()) return;
        if (!state.active && !state.file) return;
        if (selectedIds().length === 0) return;
        state.sheetKind = kind;
        state.error = '';
        publish();
    }

    function refreshCurrentRoute(captured) {
        const route = captured && captured.route ? captured.route : currentRoute();
        const main = root.prksGetMainTabContext?.();
        if (typeof root.prksCaptureCurrentRouteState === 'function') {
            root.prksCaptureCurrentRouteState(route, main);
        }
        if (typeof root.prksNavigate === 'function') {
            root.prksNavigate(route.canonicalHash || route.hash, {
                replace: true,
                internalRefresh: route.name === 'search',
                tabId: main?.tabId,
            });
            // Files can be moved from a page in another pane, which keeps its own route.
            if (main) root.prksRepaintAfterUndo?.(main.tabId);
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

    /** `names`: the Folder or the one Tag of the change, and the Tags by id, for the message. */
    async function runBulkPayload(payload, names = {}) {
        if (searchRefreshPending()) return;
        if (!payload || state.submitting) return;
        const captured = {
            gen: typeof root.prksFocusedRouteGeneration === 'function' ? root.prksFocusedRouteGeneration() : 0,
            hash: currentRoute().canonicalHash,
            route: currentRoute(),
        };
        setSubmitting(true);
        try {
            const fn = typeof root.bulkUpdateWorks === 'function' ? root.bulkUpdateWorks : null;
            if (!fn) throw new Error(T('bulk.updateFailed'));
            const answer = await fn(payload);
            showBulkChange(payload, answer, names, names.tags || new Map());
            if (!stillOnCaptured(captured)) {
                void root.prksRepaintAfterUndo?.();
                return { stale: true, ok: true };
            }
            exitSelection();
            if (stillOnCaptured(captured)) refreshCurrentRoute(captured);
            return { stale: false, ok: true };
        } catch (err) {
            if (!stillOnCaptured(captured)) return { stale: true, ok: false };
            const msg = err && err.message ? String(err.message) : T('bulk.updateFailed');
            setSubmitting(false, msg);
            return { stale: false, ok: false, error: msg };
        }
    }

    function setSubmitting(on, error = '') {
        state.submitting = on;
        state.error = error;
        publish();
    }

    /** Saves the choice for the one file of the window with `save`, which reports each part that is saved. */
    async function runForFile(save) {
        const file = state.file;
        if (!file || state.submitting) return;
        setSubmitting(true);
        try {
            await save(file, () => { file.saved = true; });
        } catch (err) {
            if (state.file === file) setSubmitting(false, (err && err.message) || T('bulk.updateFailed'));
            else if (file.saved) file.changed();
            return;
        }
        file.saved = true;
        if (state.file === file) dismissSheet();
        else file.changed();
    }

    /** Only takes files out: a refresh of the page can drop files while the window is open. */
    function dropSelected(ids) {
        ids.forEach(id => state.ids.delete(id));
        decorateAll();
        publish();
    }

    /** Opens the Folder or Tags sheet for one file. `file` saves the choice, also offline. */
    function openFileSheet(file, kind) {
        if (state.active || state.submitting) return;
        closeSheet();
        state.file = file;
        openSheet(kind);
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
                if (state.sheetKind === 'review' && previousSize !== state.ids.size) dismissSheet();
            }
            decorateAll();
            publish();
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
        prksWorkSelectionEnter: enterSelection,
        prksWorkSelectionExit: exitSelection,
        prksWorkSelectionToggle: toggleId,
        prksWorkSelectionSelectAllVisible: selectAllVisible,
        prksWorkSelectionClear: clearSelected,
        prksWorkSelectionDecorate: decorateAll,
        prksWorkSelectionOpenSheet: openSheet,
        prksWorkSelectionOpenFileSheet: openFileSheet,
        prksWorkSelectionCloseSheet: dismissSheet,
        prksWorkSelectionFiles: listedWorks,
        prksWorkSelectionDrop: dropSelected,
        prksWorkSelectionCovered: higherModalOpen,
        prksWorkSelectionSubmitFile: runForFile,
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
