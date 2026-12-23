/**
 * Shared keyboard model for PRKS comboboxes (New File, Work Tags, Folder Tags,
 * and the Processing card). ArrowUp/ArrowDown move the highlighted row, the
 * first ArrowDown lands on a real match rather than a create row, Enter picks
 * the highlighted row (or, for a typed query, the first real match, then a
 * create row when enterCreates is set), and Escape closes the list. Picking
 * dispatches the row's mousedown, so pointer and keyboard share one commit.
 * Typing marks the open rows stale until the list re-renders, so Enter cannot
 * pick a row from the previous query. A render that reuses the same row
 * elements reports itself with prksComboboxRendered(input, epoch).
 *
 * An open New File list is still closed by the modal Escape stack, which runs
 * before this handler. Other pickers pass onEscape.
 *
 * prksBindComboboxKeys returns an unbind function. An owner that replaces the
 * input on each render must call it on teardown.
 */
(function (root) {
    'use strict';

    let comboboxSeq = 0;
    const sessions = new WeakMap();

    function prksComboboxRenderEpoch(input) {
        const session = input && sessions.get(input);
        return session ? session.epoch : 0;
    }

    function prksComboboxRendered(input, seen) {
        const session = input && sessions.get(input);
        if (!session || session.epoch !== seen) return;
        session.clearStale();
    }

    function prksComboboxPanelIsOpen(results) {
        if (!results || results.classList.contains('hidden')) return false;
        if (results.classList.contains('combobox-results--tag-panel')) {
            return results.classList.contains('is-open');
        }
        return true;
    }

    function ensureId(el) {
        if (el.id) return el.id;
        comboboxSeq += 1;
        el.id = 'prks-combobox-' + comboboxSeq;
        return el.id;
    }

    function noop() {}

    function prksBindComboboxKeys(input, results, options) {
        if (!input || !results || input.dataset.prksKeysBound === '1') return noop;
        input.dataset.prksKeysBound = '1';
        const enterCreates = !!(options && options.enterCreates);
        const onOpen = options && options.onOpen;
        const onEscape = options && options.onEscape;
        const resultsId = ensureId(results);
        input.setAttribute('role', 'combobox');
        input.setAttribute('aria-autocomplete', 'list');
        input.setAttribute('aria-controls', resultsId);
        input.setAttribute('aria-expanded', prksComboboxPanelIsOpen(results) ? 'true' : 'false');
        results.setAttribute('role', 'listbox');
        let active = -1;
        // Set when ArrowDown reopens a closed list or meets a list still loading:
        // highlight once fresh rows exist, so one press still lands on a match.
        let highlightOnRender = false;
        // Typing invalidates the open rows until the list re-renders (the tag and
        // playlist lists render after a fetch): Enter must not pick a stale row.
        let stale = false;
        const session = {
            epoch: 0,
            clearStale: function () {
                stale = false;
                // A re-render can keep the same row nodes, so no row mutation
                // delivers a pending ArrowDown.
                const list = items();
                if (!highlightOnRender || !list.length) return;
                active = firstRealIndex(list);
                highlightOnRender = false;
                paint();
            },
        };
        sessions.set(input, session);
        const optionRows = () => Array.from(results.querySelectorAll('.result-item:not(.no-results)'));
        const items = () => optionRows().filter((el) => el.getAttribute('aria-disabled') !== 'true');
        const firstRealIndex = (list) => {
            const i = list.findIndex((el) => !el.classList.contains('result-item--create'));
            return i >= 0 ? i : 0;
        };
        // Generated IDs follow position on every paint: a keyed render can keep
        // a row and insert a new one ahead of it at the retained row's old index.
        const generatedIds = new WeakSet();
        const paint = () => {
            const nav = items();
            optionRows().forEach((el, i) => {
                if (!el.id || generatedIds.has(el)) {
                    el.id = resultsId + '-opt-' + i;
                    generatedIds.add(el);
                }
                el.setAttribute('role', 'option');
                const on = nav[active] === el;
                el.classList.toggle('result-item--active', on);
                el.setAttribute('aria-selected', on ? 'true' : 'false');
                if (on) {
                    input.setAttribute('aria-activedescendant', el.id);
                    if (typeof el.scrollIntoView === 'function') {
                        el.scrollIntoView({ block: 'nearest' });
                    }
                }
            });
            if (active < 0 || !nav[active]) input.removeAttribute('aria-activedescendant');
        };
        let pointer = '';
        const hideList = () => {
            highlightOnRender = false;
            active = -1;
            if (typeof onEscape === 'function') onEscape();
            else if (typeof root.prksHideInlineComboboxResults === 'function') {
                root.prksHideInlineComboboxResults(results);
            } else {
                results.classList.remove('is-open');
                results.classList.add('hidden');
            }
            input.setAttribute('aria-expanded', prksComboboxPanelIsOpen(results) ? 'true' : 'false');
            paint();
        };
        // Child changes are delivered before class changes so a render that
        // both paints rows and opens the panel keeps the highlight the child
        // observer just applied. A class-only open (rows already painted)
        // still highlights below.
        const rowsObserver = new MutationObserver(() => {
            stale = false;
            const list = items();
            active = highlightOnRender && list.length ? firstRealIndex(list) : -1;
            if (list.length) highlightOnRender = false;
            paint();
        });
        rowsObserver.observe(results, { childList: true });
        let wasOpen = prksComboboxPanelIsOpen(results);
        const openObserver = new MutationObserver(() => {
            const open = prksComboboxPanelIsOpen(results);
            const closed = wasOpen && !open;
            wasOpen = open;
            input.setAttribute('aria-expanded', open ? 'true' : 'false');
            if (!open) {
                // A tag panel's collapse ends after it closed: an ArrowDown pressed meanwhile stays pending.
                if (closed) highlightOnRender = false;
                pointer = '';
                if (active !== -1) {
                    active = -1;
                    paint();
                }
                return;
            }
            if (highlightOnRender) {
                const list = items();
                if (list.length) {
                    active = firstRealIndex(list);
                    highlightOnRender = false;
                    stale = false;
                }
            }
            // Rows can already be in the list when it opens. Give them option
            // semantics without selecting one until a key or pointer moves.
            paint();
        });
        openObserver.observe(results, { attributes: true, attributeFilter: ['class'] });
        // Capture phase: runs before the list's own input handler, whose render
        // (synchronous or not) is what marks the rows fresh again.
        const onTyped = () => {
            highlightOnRender = false;
            stale = true;
            session.epoch += 1;
        };
        input.addEventListener('input', onTyped, true);
        const onHover = (event) => {
            if (!prksComboboxPanelIsOpen(results)) return;
            const at = event.clientX + ',' + event.clientY;
            const moved = pointer !== '' && pointer !== at;
            pointer = at;
            if (!moved) return;
            const target = event.target;
            const el = target && target.closest ? target.closest('.result-item') : null;
            if (!el || !results.contains(el)) return;
            const list = items();
            const index = list.indexOf(el);
            if (index < 0 || index === active) return;
            active = index;
            paint();
        };
        // A reflow or scroll can fire mouseover, and in WebKit mousemove, under a
        // stationary pointer. Only actual pointer travel replaces the keyboard selection.
        results.addEventListener('mousemove', onHover);
        const onKeydown = (e) => {
            if (e.isComposing) return;
            if (e.key === 'Escape') {
                if (!prksComboboxPanelIsOpen(results)) {
                    highlightOnRender = false;
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                hideList();
                return;
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (!prksComboboxPanelIsOpen(results)) {
                    highlightOnRender = e.key === 'ArrowDown';
                    if (typeof onOpen === 'function') onOpen();
                    else if (typeof input.onfocus === 'function') input.onfocus();
                    return;
                }
                const list = items();
                if (!list.length) {
                    highlightOnRender = e.key === 'ArrowDown';
                    return;
                }
                if (e.key === 'ArrowDown' && active < 0) {
                    // A "Quick-create …" / "Create …" row is listed first; land on a real match.
                    active = firstRealIndex(list);
                } else if (e.key === 'ArrowDown') active = (active + 1) % list.length;
                else active = active <= 0 ? list.length - 1 : active - 1;
                paint();
                return;
            }
            if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
            if (!prksComboboxPanelIsOpen(results)) return;
            if (stale) {
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            const list = items();
            let pick = active >= 0 ? list[active] : null;
            if (!pick && String(input.value || '').trim()) {
                if (options && options.allowDefault && !options.allowDefault()) {
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                }
                pick =
                    list.find((el) => !el.classList.contains('result-item--create')) ||
                    (enterCreates ? list.find((el) => el.classList.contains('result-item--create')) : null) ||
                    null;
            }
            if (!pick) return;
            e.preventDefault();
            e.stopPropagation();
            pick.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        };
        input.addEventListener('keydown', onKeydown);
        // An ArrowDown waiting for rows belongs to this focus; a later focus starts without it.
        const onBlur = () => {
            highlightOnRender = false;
        };
        input.addEventListener('blur', onBlur);
        paint();
        let bound = true;
        return function unbind() {
            if (!bound) return;
            bound = false;
            rowsObserver.disconnect();
            openObserver.disconnect();
            input.removeEventListener('input', onTyped, true);
            results.removeEventListener('mousemove', onHover);
            input.removeEventListener('keydown', onKeydown);
            input.removeEventListener('blur', onBlur);
            if (sessions.get(input) === session) sessions.delete(input);
            delete input.dataset.prksKeysBound;
        };
    }

    root.prksBindComboboxKeys = prksBindComboboxKeys;
    root.prksComboboxPanelIsOpen = prksComboboxPanelIsOpen;
    root.prksComboboxRenderEpoch = prksComboboxRenderEpoch;
    root.prksComboboxRendered = prksComboboxRendered;
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module === 'object' && module != null && module.exports) {
    module.exports = {
        prksBindComboboxKeys: globalThis.prksBindComboboxKeys,
        prksComboboxPanelIsOpen: globalThis.prksComboboxPanelIsOpen,
        prksComboboxRenderEpoch: globalThis.prksComboboxRenderEpoch,
        prksComboboxRendered: globalThis.prksComboboxRendered,
    };
}
