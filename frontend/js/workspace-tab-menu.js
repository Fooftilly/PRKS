/**
 * Workspace tab context menu and overflow menu. Reads workspace snapshot; does not own tab state.
 */
(function (root) {
    'use strict';

    const T = (key, params) => root.prksI18n.t(key, params);

    let bound = false;
    let menuEl = null;
    let menuItems = [];
    let menuIndex = 0;
    let restoreTarget = null;
    let expandedTrigger = null;

    function doc() {
        return typeof document !== 'undefined' ? document : null;
    }

    function iconHtml(name) {
        if (typeof root.prksIcon === 'function') {
            return root.prksIcon(name, { size: 'sm', className: 'prks-workspace-menu__icon-svg' });
        }
        return '';
    }

    function snapshot() {
        return typeof root.prksWorkspaceSnapshot === 'function' ? root.prksWorkspaceSnapshot() : null;
    }

    function visualTiled(snap) {
        if (typeof root.prksWorkspaceVisualTiled === 'function') return !!root.prksWorkspaceVisualTiled();
        return !!(snap && snap.mode === 'tiled');
    }

    function visibleSecondaryIds(snap) {
        if (!snap) return [];
        return typeof root.collectLeafTabIds === 'function' ? root.collectLeafTabIds(snap.secondaryTree) : [];
    }

    function findTab(snap, tabId) {
        if (!snap || !Array.isArray(snap.tabs)) return null;
        for (let i = 0; i < snap.tabs.length; i++) {
            if (snap.tabs[i].id === tabId) return snap.tabs[i];
        }
        return null;
    }

    function tabIndexOf(snap, tabId) {
        if (!snap || !Array.isArray(snap.tabs)) return -1;
        for (let i = 0; i < snap.tabs.length; i++) {
            if (snap.tabs[i].id === tabId) return i;
        }
        return -1;
    }

    function roleOf(snap, tab) {
        if (!snap || !tab) return 'parked';
        if (tab.id === snap.mainTabId) return 'main';
        if (visualTiled(snap) && visibleSecondaryIds(snap).indexOf(tab.id) !== -1) return 'secondary';
        return 'parked';
    }

    function canSplitRoute(tab) {
        if (!tab) return false;
        return typeof root.prksRouteSupportsTile === 'function' && root.prksRouteSupportsTile(tab.route) &&
            root.prksWorkspaceSplitFits();
    }

    function ensureMenu() {
        const d = doc();
        if (!d) return null;
        if (menuEl && d.body.contains(menuEl)) return menuEl;
        menuEl = d.createElement('div');
        menuEl.id = 'prks-workspace-menu';
        menuEl.className = 'prks-workspace-menu';
        menuEl.setAttribute('role', 'menu');
        menuEl.hidden = true;
        d.body.appendChild(menuEl);
        return menuEl;
    }

    function closeMenu() {
        if (!menuEl || menuEl.hidden) {
            restoreTarget = null;
            clearExpandedTrigger();
            return;
        }
        menuEl.hidden = true;
        menuEl.replaceChildren();
        menuEl.removeAttribute('data-kind');
        menuItems = [];
        const overflow = doc() && doc().getElementById('prks-workspace-tab-overflow');
        if (overflow) overflow.setAttribute('aria-expanded', 'false');
        clearExpandedTrigger();
        const target = restoreTarget;
        restoreTarget = null;
        if (target && typeof target.focus === 'function' && doc().contains(target)) {
            target.focus({ preventScroll: true });
        }
    }

    function clearExpandedTrigger() {
        if (expandedTrigger && expandedTrigger.setAttribute) {
            expandedTrigger.setAttribute('aria-expanded', 'false');
        }
        expandedTrigger = null;
    }

    function setActiveItem(index) {
        if (menuEl && typeof menuEl.querySelectorAll === 'function') {
            const all = Array.prototype.slice.call(menuEl.querySelectorAll('[role^="menuitem"]'));
            menuItems = all.filter(function (btn) {
                const enabled = !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
                if (!enabled) {
                    btn.tabIndex = -1;
                    btn.classList.remove('is-active');
                }
                return enabled;
            });
        }
        if (!menuItems.length) return;
        let i = index;
        if (i < 0) i = menuItems.length - 1;
        if (i >= menuItems.length) i = 0;
        menuIndex = i;
        menuItems.forEach(function (btn, n) {
            btn.classList.toggle('is-active', n === i);
            btn.tabIndex = n === i ? 0 : -1;
            if (n === i) btn.focus();
        });
    }

    function runAction(action) {
        const opener = restoreTarget;
        closeMenu();
        if (!action) return;
        if (action.kind === 'reopen') {
            void root.prksWorkspaceReopenTab();
            return;
        }
        if (action.kind === 'overview') {
            root.prksWorkspaceOverviewOpen(opener);
            return;
        }
        if (action.kind === 'workspaces') {
            root.prksOpenWorkspacesDialog();
            return;
        }
        if (action.kind === 'activate' && typeof root.prksWorkspaceActivateTab === 'function') {
            void root.prksWorkspaceActivateTab(action.tabId);
            return;
        }
        if (action.kind === 'focus' && typeof root.prksWorkspaceFocusTab === 'function') {
            root.prksWorkspaceFocusTab(action.tabId);
            if (typeof root.prksWorkspaceRestoreFocus === 'function') {
                root.prksWorkspaceRestoreFocus(action.tabId);
            }
            return;
        }
        if (action.kind === 'make-main' && typeof root.prksWorkspaceMakeMain === 'function') {
            void root.prksWorkspaceMakeMain(action.tabId);
            return;
        }
        if (action.kind === 'tile' && typeof root.prksWorkspaceTileTab === 'function') {
            void root.prksWorkspaceTileTab(action.tabId);
            return;
        }
        if (action.kind === 'hide-leaf' && typeof root.prksWorkspaceHideLeaf === 'function') {
            void root.prksWorkspaceHideLeaf(action.tabId);
            return;
        }
        if (action.kind === 'move-left' && typeof root.prksWorkspaceMoveTabStep === 'function') {
            root.prksWorkspaceMoveTabStep(action.tabId, 'left');
            return;
        }
        if (action.kind === 'move-right' && typeof root.prksWorkspaceMoveTabStep === 'function') {
            root.prksWorkspaceMoveTabStep(action.tabId, 'right');
            return;
        }
        if (
            (action.kind === 'split-right' || action.kind === 'split-down') &&
            typeof root.prksOpenCommandPalette === 'function'
        ) {
            root.prksOpenCommandPalette({
                scope: 'all',
                navigationTarget: 'tile',
                splitPlacement: {
                    targetLeafTabId: action.tabId,
                    axis: action.kind === 'split-down' ? 'top-bottom' : 'left-right',
                    placement: 'second',
                },
            });
            return;
        }
        if (action.kind === 'close' && typeof root.prksWorkspaceCloseTab === 'function') {
            void root.prksWorkspaceCloseTab(action.tabId);
            return;
        }
        if (action.kind === 'close-others' && typeof root.prksWorkspaceCloseOtherTabs === 'function') {
            void root.prksWorkspaceCloseOtherTabs(action.tabId);
            return;
        }
        if (action.kind === 'close-right' && typeof root.prksWorkspaceCloseTabsToTheRight === 'function') {
            void root.prksWorkspaceCloseTabsToTheRight(action.tabId);
            return;
        }
        if (action.kind === 'layout') {
            root.prksSetWorkLayout(action.layout);
            return;
        }
        if (action.kind === 'split-picker' && typeof root.prksOpenCommandPalette === 'function') {
            root.prksOpenCommandPalette({ scope: 'all', navigationTarget: 'tile' });
        }
    }

    function addItem(host, spec) {
        const btn = doc().createElement('button');
        btn.type = 'button';
        btn.className = 'prks-workspace-menu__item';
        btn.setAttribute('role', 'menuitem');
        if (spec.disabled) {
            btn.disabled = true;
            btn.setAttribute('aria-disabled', 'true');
            if (spec.disabledTitle) btn.title = spec.disabledTitle;
        }
        if (spec.icon) {
            const ic = doc().createElement('span');
            ic.className = 'prks-workspace-menu__icon';
            ic.setAttribute('aria-hidden', 'true');
            ic.innerHTML = iconHtml(spec.icon);
            btn.appendChild(ic);
        }
        const label = doc().createElement('span');
        label.className = 'prks-workspace-menu__label';
        label.textContent = spec.label;
        btn.appendChild(label);
        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            runAction(spec.action);
        });
        host.appendChild(btn);
        if (!btn.disabled) menuItems.push(btn);
        return btn;
    }

    function addLayoutItems(menu) {
        const current = typeof root.prksWorkLayout === 'function' ? root.prksWorkLayout() : null;
        if (!current) return;
        [
            { layout: 'read', label: T('shell.layout.read'), icon: 'file-text' },
            { layout: 'notes', label: T('shell.layout.notes'), icon: 'panel-right' },
            { layout: 'all', label: T('shell.layout.all'), icon: 'columns-3' },
        ].forEach(function (choice) {
            const item = addItem(menu, {
                label: choice.label,
                icon: choice.icon,
                action: { kind: 'layout', layout: choice.layout },
            });
            item.setAttribute('role', 'menuitemradio');
            item.setAttribute('aria-checked', current === choice.layout ? 'true' : 'false');
        });
    }

    /** Keyboard/non-drag alternative to tab-strip drag reordering (spec #43): same canonical
     * `prksWorkspaceMoveTabStep` ordering API drag-drop uses. Any tab -- Main, Secondary, or
     * parked -- can be reordered; role/mounted state never changes. Disabled at either end of
     * the strip, where the move is meaningless. */
    function moveSpecs(snap, tabId, idx) {
        return [
            {
                label: T('workspaces.tabMenu.moveLeft'),
                action: { kind: 'move-left', tabId: tabId },
                disabled: idx <= 0,
            },
            {
                label: T('workspaces.tabMenu.moveRight'),
                action: { kind: 'move-right', tabId: tabId },
                disabled: idx < 0 || idx >= snap.tabs.length - 1,
            },
        ];
    }

    function contextSpecs(tabId) {
        const snap = snapshot();
        const tab = findTab(snap, tabId);
        if (!tab) return [];
        const role = roleOf(snap, tab);
        const idx = tabIndexOf(snap, tabId);
        const specs = [];
        const reopen = {
            label: T('workspaces.closed.reopen'),
            icon: 'rotate-ccw',
            action: { kind: 'reopen' },
            disabled: !root.prksWorkspaceCanReopenTab(),
        };
        if (role === 'parked') {
            specs.push({ label: T('workspaces.tabMenu.makeMain'), icon: 'arrow-left', action: { kind: 'activate', tabId: tabId } });
            if (canSplitRoute(tab)) {
                specs.push({
                    label: T('workspaces.tabMenu.openInSplit'),
                    icon: 'columns-2',
                    action: { kind: 'tile', tabId: tabId },
                });
            }
            specs.push({ label: T('workspaces.tabMenu.close'), icon: 'x', action: { kind: 'close', tabId: tabId } });
            if (snap.tabs.length > 1) {
                specs.push({
                    label: T('workspaces.tabMenu.closeOthers'),
                    action: { kind: 'close-others', tabId: tabId },
                });
            }
            if (idx >= 0 && idx < snap.tabs.length - 1) {
                specs.push({
                    label: T('workspaces.tabMenu.closeRight'),
                    action: { kind: 'close-right', tabId: tabId },
                });
            }
            specs.push.apply(specs, moveSpecs(snap, tabId, idx));
            specs.push(reopen);
            return specs;
        }
        if (role === 'secondary') {
            const canSplit = typeof root.prksWorkspaceCanAddSecondaryLeaf !== 'function' || root.prksWorkspaceCanAddSecondaryLeaf();
            const capTitle = T('workspaces.tabMenu.paneCap');
            if (snap.focusedTabId !== tabId) {
                specs.push({ label: T('workspaces.tabMenu.focus'), action: { kind: 'focus', tabId: tabId } });
            }
            specs.push({ label: T('workspaces.tabMenu.makeMain'), icon: 'arrow-left', action: { kind: 'make-main', tabId: tabId } });
            specs.push({
                label: T('workspaces.tabMenu.splitRight'),
                icon: 'columns-2',
                action: { kind: 'split-right', tabId: tabId },
                disabled: !canSplit,
                disabledTitle: capTitle,
            });
            specs.push({
                label: T('workspaces.tabMenu.splitDown'),
                icon: 'rows-2',
                action: { kind: 'split-down', tabId: tabId },
                disabled: !canSplit,
                disabledTitle: capTitle,
            });
            specs.push({ label: T('workspaces.tabMenu.hideFromSplit'), icon: 'eye-off', action: { kind: 'hide-leaf', tabId: tabId } });
            specs.push({ label: T('workspaces.tabMenu.close'), action: { kind: 'close', tabId: tabId } });
            specs.push.apply(specs, moveSpecs(snap, tabId, idx));
            specs.push(reopen);
            return specs;
        }
        if (root.prksWorkspaceSplitFits()) {
            specs.push({
                label: T('workspaces.tabMenu.splitPicker'),
                icon: 'columns-2',
                action: { kind: 'split-picker', tabId: tabId },
            });
        }
        specs.push({ label: T('workspaces.tabMenu.close'), icon: 'x', action: { kind: 'close', tabId: tabId } });
        if (snap.tabs.length > 1) {
            specs.push({
                label: T('workspaces.tabMenu.closeOthers'),
                action: { kind: 'close-others', tabId: tabId },
            });
        }
        if (idx >= 0 && idx < snap.tabs.length - 1) {
            specs.push({
                label: T('workspaces.tabMenu.closeRight'),
                action: { kind: 'close-right', tabId: tabId },
            });
        }
        specs.push.apply(specs, moveSpecs(snap, tabId, idx));
        specs.push(reopen);
        return specs;
    }

    function positionMenu(anchorRect, clientX, clientY) {
        const d = doc();
        const menu = ensureMenu();
        if (!menu) return;
        menu.hidden = false;
        const vw = d.documentElement.clientWidth || root.innerWidth || 800;
        const vh = d.documentElement.clientHeight || root.innerHeight || 600;
        const mw = menu.offsetWidth || 200;
        const mh = menu.offsetHeight || 160;
        let x = clientX;
        let y = clientY;
        if (anchorRect && (clientX == null || clientY == null)) {
            x = anchorRect.left;
            y = anchorRect.bottom;
        }
        if (x + mw > vw - 8) x = Math.max(8, vw - mw - 8);
        if (y + mh > vh - 8) y = Math.max(8, vh - mh - 8);
        if (x < 8) x = 8;
        menu.style.left = Math.round(x) + 'px';
        menu.style.top = Math.round(y) + 'px';
    }

    function fillAndShow(specs, anchorRect, clientX, clientY, label) {
        const menu = ensureMenu();
        if (!menu) return;
        menu.replaceChildren();
        menuItems = [];
        menu.setAttribute('aria-label', label || T('workspaces.tabMenu.tab'));
        for (let i = 0; i < specs.length; i++) addItem(menu, specs[i]);
        if (typeof root.prksRefreshIcons === 'function') root.prksRefreshIcons(menu);
        positionMenu(anchorRect, clientX, clientY);
        setActiveItem(0);
    }

    function prksWorkspaceOpenTabMenu(tabId, ev, anchorElement) {
        const d = doc();
        if (!d || !tabId) return;
        const wrap = d.querySelector('.prks-workspace-tab[data-tab-id="' + String(tabId).replace(/"/g, '') + '"]');
        const specs = contextSpecs(tabId);
        if (!specs.length) return;
        const trigger = anchorElement || null;
        const menu = ensureMenu();
        if (trigger && menu && !menu.hidden && expandedTrigger === trigger) {
            closeMenu();
            return;
        }
        restoreTarget = trigger || (ev && ev.currentTarget) || (wrap && wrap.querySelector('.prks-workspace-tab__activate'));
        if (menu) menu.removeAttribute('data-kind');
        if (trigger) {
            if (expandedTrigger && expandedTrigger !== trigger) clearExpandedTrigger();
            trigger.setAttribute('aria-expanded', 'true');
            expandedTrigger = trigger;
            const rect = typeof trigger.getBoundingClientRect === 'function' ? trigger.getBoundingClientRect() : null;
            fillAndShow(specs, rect, null, null, T('workspaces.tabMenu.paneActions'));
            return;
        }
        clearExpandedTrigger();
        const rect = wrap ? wrap.getBoundingClientRect() : null;
        const x = ev && typeof ev.clientX === 'number' && ev.clientX ? ev.clientX : null;
        const y = ev && typeof ev.clientY === 'number' && ev.clientY ? ev.clientY : null;
        fillAndShow(specs, rect, x, y, T('workspaces.tabMenu.tabActions'));
    }

    function overflowSpecs() {
        const snap = snapshot();
        if (!snap || !Array.isArray(snap.tabs)) return [];
        const out = [];
        for (let i = 0; i < snap.tabs.length; i++) {
            const tab = snap.tabs[i];
            const role = roleOf(snap, tab);
            out.push({
                tab: tab,
                role: role,
                mark: role === 'main' ? T('workspaces.tabMenu.markMain') : role === 'secondary' ? T('workspaces.tabMenu.markSplit') : '',
            });
        }
        return out;
    }

    function openOverflow(ev) {
        const d = doc();
        const btn = d && d.getElementById('prks-workspace-tab-overflow');
        const menu = ensureMenu();
        if (!btn || !menu) return;
        if (!menu.hidden && menu.getAttribute('data-kind') === 'overflow') {
            closeMenu();
            return;
        }
        clearExpandedTrigger();
        const rows = overflowSpecs();
        menu.replaceChildren();
        menuItems = [];
        menu.setAttribute('aria-label', T('palette.section.openTabs'));
        menu.setAttribute('data-kind', 'overflow');
        restoreTarget = btn;
        btn.setAttribute('aria-expanded', 'true');
        rows.forEach(function (row) {
            const host = d.createElement('div');
            host.className = 'prks-workspace-menu__overflow-row';
            const item = d.createElement('button');
            item.type = 'button';
            item.className = 'prks-workspace-menu__item';
            item.setAttribute('role', 'menuitem');
            const ic = d.createElement('span');
            ic.className = 'prks-workspace-menu__icon';
            ic.setAttribute('aria-hidden', 'true');
            ic.innerHTML = iconHtml(row.tab.icon || 'file-text');
            if (row.tab.color) ic.dataset.prksColor = row.tab.color;
            const label = d.createElement('span');
            label.className = 'prks-workspace-menu__label';
            label.textContent = row.tab.title || T('palette.untitledPage');
            item.appendChild(ic);
            item.appendChild(label);
            if (row.mark) {
                const mark = d.createElement('span');
                mark.className = 'prks-workspace-menu__mark';
                mark.textContent = row.mark;
                item.appendChild(mark);
            }
            item.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                if (row.role === 'secondary') runAction({ kind: 'focus', tabId: row.tab.id });
                else runAction({ kind: 'activate', tabId: row.tab.id });
            });
            host.appendChild(item);
            menuItems.push(item);
            if (row.role === 'parked' && canSplitRoute(row.tab)) {
                const split = d.createElement('button');
                split.type = 'button';
                split.className = 'prks-workspace-menu__overflow-close';
                split.setAttribute('role', 'menuitem');
                split.setAttribute('aria-label', row.tab.title
                    ? T('workspaces.tabMenu.openNamedInSplit', { title: row.tab.title })
                    : T('workspaces.tabMenu.openPageInSplit'));
                split.title = T('workspaces.tabMenu.openInSplit');
                split.innerHTML = iconHtml('columns-2');
                split.addEventListener('click', function (e) {
                    e.preventDefault();
                    e.stopPropagation();
                    runAction({ kind: 'tile', tabId: row.tab.id });
                });
                host.appendChild(split);
                menuItems.push(split);
            }
            const close = d.createElement('button');
            close.type = 'button';
            close.className = 'prks-workspace-menu__overflow-close';
            close.setAttribute('role', 'menuitem');
            close.setAttribute('aria-label', row.tab.title
                ? T('workspaces.tabMenu.closeNamed', { title: row.tab.title })
                : T('workspaces.tabMenu.closeTab'));
            close.title = T('workspaces.tabMenu.close');
            close.innerHTML = iconHtml('x');
            close.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                runAction({ kind: 'close', tabId: row.tab.id });
            });
            host.appendChild(close);
            menuItems.push(close);
            menu.appendChild(host);
        });
        if (root.prksWorkspaceCanReopenTab()) {
            addItem(menu, { label: T('workspaces.closed.reopen'), icon: 'rotate-ccw', action: { kind: 'reopen' } });
        }
        if (!root.prksWorkspaceSplitFits()) {
            // The strip of a narrow window has no room for these buttons.
            addLayoutItems(menu);
            addItem(menu, { label: T('shell.tabs.overview'), icon: 'layout-dashboard', action: { kind: 'overview' } });
            addItem(menu, { label: T('shell.tabs.savedWorkspaces'), icon: 'layout-template', action: { kind: 'workspaces' } });
        }
        if (typeof root.prksRefreshIcons === 'function') root.prksRefreshIcons(menu);
        const rect = btn.getBoundingClientRect();
        const x = ev && ev.clientX ? ev.clientX : rect.left;
        const y = ev && ev.clientY ? ev.clientY : rect.bottom;
        positionMenu(rect, x, y);
        setActiveItem(0);
    }

    function onDocPointer(ev) {
        if (!menuEl || menuEl.hidden) return;
        if (menuEl.contains(ev.target)) return;
        const overflow = doc().getElementById('prks-workspace-tab-overflow');
        if (overflow && overflow.contains(ev.target)) return;
        if (restoreTarget && restoreTarget.contains && restoreTarget.contains(ev.target)) return;
        if (restoreTarget === ev.target) return;
        if (expandedTrigger && expandedTrigger.contains && expandedTrigger.contains(ev.target)) return;
        if (expandedTrigger === ev.target) return;
        closeMenu();
    }

    function onDocKey(ev) {
        if (!menuEl || menuEl.hidden) return;
        if (ev.key === 'Escape') {
            ev.preventDefault();
            closeMenu();
            return;
        }
        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            setActiveItem(menuIndex + 1);
            return;
        }
        if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            setActiveItem(menuIndex - 1);
            return;
        }
        if (ev.key === 'Home') {
            ev.preventDefault();
            setActiveItem(0);
            return;
        }
        if (ev.key === 'End') {
            ev.preventDefault();
            setActiveItem(menuItems.length - 1);
            return;
        }
        if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            const focused = ev.target && menuItems.indexOf(ev.target) >= 0 ? ev.target : menuItems[menuIndex];
            if (focused) focused.click();
        }
    }

    function prksWorkspaceInitTabMenus() {
        const d = doc();
        if (!d || bound) return;
        bound = true;
        ensureMenu();
        d.addEventListener('pointerdown', onDocPointer, true);
        d.addEventListener('keydown', onDocKey, true);
        const overflow = d.getElementById('prks-workspace-tab-overflow');
        if (overflow && overflow.getAttribute('data-workspace-bound') !== '1') {
            overflow.setAttribute('data-workspace-bound', '1');
            overflow.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                openOverflow(e);
            });
        }
    }

    const api = {
        prksWorkspaceInitTabMenus: prksWorkspaceInitTabMenus,
        prksWorkspaceOpenTabMenu: prksWorkspaceOpenTabMenu,
        prksWorkspaceCloseTabMenu: closeMenu,
    };
    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
