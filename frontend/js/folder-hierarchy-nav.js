/**
 * Library Navigation V1 — compact hierarchical Folder switcher on Folder detail.
 *
 * Reuses the complete folders:index hierarchy (one set-based fetch). Selection
 * goes through prksNavigate with the owning TabContext id so Main / parked /
 * Secondary panes navigate their own route, not another workspace context.
 *
 * Ownership is instance-local: each Folder detail mounts its own trigger with
 * per-tab IDs and data attributes. Open/select derive tabId + folderId from
 * the clicked trigger — never from a module-level "last mount wins" slot.
 */
(function (root) {
    'use strict';

    const T = (key, params) => root.prksI18n.t(key, params);

    const PANEL_ID = 'prks-folder-nav-panel';
    const LISTBOX_ID = 'prks-folder-nav-listbox';
    const FILTER_ID = 'prks-folder-nav-filter';
    const FILTER_LIMIT = 40;
    const LEVEL_LIMIT = 3;
    const NEARBY_CHILD_LIMIT = 60;
    const NEARBY_SIBLING_LIMIT = 80;

    let panelEl = null;
    let listboxEl = null;
    let optionEls = [];
    let activeIndex = 0;
    let panelRequest = 0;
    let restoreTarget = null;
    /** Session state for the currently open panel only (derived from trigger). */
    let openOwnerTabId = null;
    let openFolderId = null;
    let hierarchyRows = null; // raw folders:index base (before pending overlay)
    let hierarchyLoadError = false;
    /** Path labels memoized for the current hierarchyRows snapshot (cleared on reload). */
    let hierarchyPathCache = null;
    /** Fingerprint of unsettled folder-structure durable ops; changes invalidate the base. */
    let hierarchyOpsFingerprint = undefined;
    /**
     * Bumped by invalidateHierarchyBase so an in-flight loadHierarchy cannot
     * re-cache a pre-invalidation catalogue after the await returns.
     */
    let hierarchyBaseGeneration = 0;
    let hierarchySyncBound = false;
    let boundGlobal = false;
    let boundViewport = false;
    let filterQuery = '';

    const FOLDER_STRUCTURE_OPS = {
        CREATE_FOLDER: true,
        SET_FOLDER_FIELD: true,
        DELETE_FOLDER: true,
    };

    function folderStructureOpsFingerprint(ops) {
        // A pending filing can keep an empty Uncategorized listed, so its destination is structure too.
        const destinations = typeof root.prksPendingWorkFolders === 'function'
            ? Array.from(new Set(root.prksPendingWorkFolders(ops).values())).filter(Boolean).sort()
            : [];
        const structure = (Array.isArray(ops) ? ops : [])
            .filter(function (op) {
                return (
                    op &&
                    op.entity_type === 'folder' &&
                    FOLDER_STRUCTURE_OPS[op.operation] &&
                    op.status !== 'acknowledged'
                );
            })
            .map(function (op) {
                return String(op.op_id || '') + ':' + String(op.status || '') + ':' + String(op.sequence || 0);
            })
            .sort()
            .join('|');
        return destinations.length ? structure + '#' + destinations.join(',') : structure;
    }

    function invalidateHierarchyBase() {
        hierarchyBaseGeneration += 1;
        hierarchyRows = null;
        hierarchyLoadError = false;
        clearHierarchyPathCache();
    }

    async function projectHierarchyRows(base) {
        if (!Array.isArray(base)) return base;
        if (typeof root.prksEffectiveFolderRows === 'function') {
            try {
                return await root.prksEffectiveFolderRows(base);
            } catch (_e) {
                return base;
            }
        }
        return base;
    }

    function ensureHierarchySyncBound() {
        if (hierarchySyncBound) return;
        hierarchySyncBound = true;
        if (!root.prksSync || typeof root.prksSync.subscribe !== 'function') return;
        root.prksSync.subscribe(function () {
            void (async function () {
                let ops = [];
                try {
                    if (root.prksSync.store && typeof root.prksSync.store.listOperations === 'function') {
                        ops = (await root.prksSync.store.listOperations()) || [];
                    }
                } catch (_e) {
                    return;
                }
                const fp = folderStructureOpsFingerprint(ops);
                if (hierarchyOpsFingerprint === undefined) {
                    hierarchyOpsFingerprint = fp;
                    // No baseline yet: an in-flight first load may predate this
                    // structure change (or an ACK that landed mid-fetch), so do
                    // not let it cache its base under the post-event fingerprint.
                    invalidateHierarchyBase();
                    if (typeof root.prksRefreshLiveFolderDetailTrees === 'function') {
                        root.prksRefreshLiveFolderDetailTrees();
                    }
                    return;
                }
                if (fp === hierarchyOpsFingerprint) return;
                hierarchyOpsFingerprint = fp;
                invalidateHierarchyBase();
                // Wide Folder-detail trees are filled once at mount / selection-only
                // in-place commits — refresh them fully so CREATE/rename/reparent/
                // DELETE do not leave a stale side tree until remount.
                if (typeof root.prksRefreshLiveFolderDetailTrees === 'function') {
                    root.prksRefreshLiveFolderDetailTrees();
                }
                // Open panel: reload so crumbs/list match the new structure.
                if (panelEl && !panelEl.hidden && restoreTarget) {
                    await refreshPanel(true);
                }
            })();
        });
    }

    function doc() {
        return typeof document !== 'undefined' ? document : null;
    }

    function esc(s) {
        if (typeof root.prksEscapeHtml === 'function') return root.prksEscapeHtml(s);
        if (s == null || s === '') return '';
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function safeDomId(value) {
        return String(value == null ? '' : value).replace(/[^A-Za-z0-9_-]/g, '_');
    }

    function triggerIdForTab(tabId) {
        const safe = safeDomId(tabId);
        return safe ? 'prks-folder-nav-trigger-' + safe : 'prks-folder-nav-trigger';
    }

    function titleSort(a, b) {
        return root.prksCompareNames(a && a.title, b && b.title);
    }

    function buildById(rows) {
        const byId = new Map();
        const list = Array.isArray(rows) ? rows : [];
        for (let i = 0; i < list.length; i++) {
            const row = list[i];
            if (row && row.id != null) byId.set(String(row.id), row);
        }
        return byId;
    }

    function hiddenInLibrary(row, rows) {
        return typeof root.prksFolderHiddenInLibrary === 'function' && root.prksFolderHiddenInLibrary(row, rows);
    }

    /** Pure: ancestors (root→parent), parent, siblings, children, path parts. */
    function prksFolderHierarchyContext(folderId, rows) {
        const id = folderId == null || folderId === '' ? null : String(folderId);
        const list = Array.isArray(rows) ? rows.slice() : [];
        const byId = buildById(list);
        const current = id ? byId.get(id) || null : null;
        const ancestors = [];
        if (current) {
            const guard = new Set();
            let cur = current;
            while (cur && cur.parent_id && !guard.has(String(cur.parent_id))) {
                guard.add(String(cur.parent_id));
                const parent = byId.get(String(cur.parent_id));
                if (!parent) break;
                ancestors.unshift(parent);
                cur = parent;
            }
        }
        const parent = ancestors.length ? ancestors[ancestors.length - 1] : null;
        const parentKey = current && current.parent_id != null ? String(current.parent_id) : null;
        const siblings = list
            .filter(function (row) {
                if (!row || row.id == null) return false;
                if (String(row.id) !== id && hiddenInLibrary(row, list)) return false;
                const pid = row.parent_id == null || row.parent_id === '' ? null : String(row.parent_id);
                return pid === parentKey;
            })
            .sort(titleSort);
        const children = id
            ? list
                  .filter(function (row) {
                      return row && row.parent_id != null && String(row.parent_id) === id;
                  })
                  .sort(titleSort)
            : [];
        const pathParts = ancestors
            .map(function (a) {
                return String(a.title || T('folders.nav.untitled'));
            })
            .concat(current ? [String(current.title || T('folders.nav.untitled'))] : []);
        return {
            current: current,
            ancestors: ancestors,
            parent: parent,
            siblings: siblings,
            children: children,
            pathParts: pathParts,
            byId: byId,
            found: !!current,
        };
    }

    function pathLabelFor(folderId, byId, pathCache) {
        const key = String(folderId);
        const cache = pathCache || hierarchyPathCache;
        if (cache && cache.has(key)) return cache.get(key);
        let label;
        if (typeof root.prksFolderPathLabel === 'function') {
            label = root.prksFolderPathLabel(folderId, byId);
        } else {
            const parts = [];
            const guard = new Set();
            let cur = byId.get(folderId);
            while (cur && !guard.has(String(cur.id))) {
                guard.add(String(cur.id));
                parts.unshift(String(cur.title || T('folders.nav.untitled')));
                cur = cur.parent_id ? byId.get(String(cur.parent_id)) : null;
            }
            label = parts.join(' → ');
        }
        if (cache) cache.set(key, label);
        return label;
    }

    function ensureHierarchyPathCache() {
        if (!hierarchyPathCache) hierarchyPathCache = new Map();
        return hierarchyPathCache;
    }

    function clearHierarchyPathCache() {
        hierarchyPathCache = null;
    }

    function filterMatchRank(titleLower, pathLower, q) {
        if (root.prksKeyIs(titleLower, q)) return 0;
        if (root.prksKeyStarts(titleLower, q)) return 1;
        if (root.prksNameMatches(titleLower, q)) return 2;
        if (root.prksNameMatches(pathLower, q)) return 3;
        return 4;
    }

    /** Pure: filter the complete hierarchy; rank then bound (exact titles win). */
    function prksFolderHierarchyFilter(rows, query, limit) {
        const list = Array.isArray(rows) ? rows : [];
        const byId = buildById(list);
        // Prefer the hierarchy-load memo when filtering the live catalogue;
        // fall back to a call-local map for pure selftests / alternate row sets.
        const pathCache =
            Array.isArray(hierarchyRows) && list === hierarchyRows
                ? ensureHierarchyPathCache()
                : new Map();
        const q = root.prksNameFilterKey(query);
        const max = typeof limit === 'number' && limit > 0 ? limit : FILTER_LIMIT;
        if (!q) return [];
        const scored = [];
        for (let i = 0; i < list.length; i++) {
            const row = list[i];
            if (!row || row.id == null || hiddenInLibrary(row, list)) continue;
            const title = String(row.title || T('folders.nav.untitled'));
            const path = pathLabelFor(String(row.id), byId, pathCache);
            const rank = filterMatchRank(root.prksNameFilterKey(title), root.prksNameFilterKey(path), q);
            if (rank > 3) continue;
            scored.push({
                id: String(row.id),
                title: title,
                path: path,
                color: row.color,
                symbol: row.symbol,
                parent_id: row.parent_id == null || row.parent_id === '' ? null : String(row.parent_id),
                // The spelling typed comes before the same title with other accents.
                _rank: root.prksSameSpelling(title, query) ? -1 : rank,
            });
        }
        scored.sort(function (a, b) {
            if (a._rank !== b._rank) return a._rank - b._rank;
            return titleSort(a, b);
        });
        return scored.slice(0, max).map(function (row) {
            return {
                id: row.id,
                title: row.title,
                path: row.path,
                color: row.color,
                symbol: row.symbol,
                parent_id: row.parent_id,
            };
        });
    }

    function crumbSep() {
        return '<span class="prks-folder-nav__sep" aria-hidden="true">›</span>';
    }

    /** `shorten`: an ancestor above the parent, whose long name may end in an ellipsis. */
    function crumbButton(id, title, shorten) {
        const name = esc(String(title || T('folders.nav.untitled')));
        return (
            '<button type="button" class="prks-folder-nav__crumb' +
            (shorten ? ' prks-folder-nav__crumb--shorten" title="' + name : '') +
            '" data-prks-folder-nav-goto="' +
            esc(String(id)) +
            '">' +
            name +
            '</button>'
        );
    }

    function crumbCurrent(title) {
        return (
            '<span class="prks-folder-nav__crumb is-current" aria-current="page">' +
            esc(String(title || T('folders.nav.untitled'))) +
            '</span>'
        );
    }

    function libraryCrumb() {
        return (
            '<button type="button" class="prks-folder-nav__crumb prks-folder-nav__crumb--library" ' +
            'data-prks-folder-nav-library="1">' + esc(T('folders.nav.library')) + '</button>'
        );
    }

    function initialCrumbsHtml(folder) {
        const title = String((folder && folder.title) || T('folders.nav.untitled'));
        const parentTitle =
            folder && folder.parent && folder.parent.title ? String(folder.parent.title) : '';
        const parentId =
            folder && folder.parent && folder.parent.id != null ? String(folder.parent.id) : '';
        const parts = [libraryCrumb()];
        if (parentTitle && parentId) parts.push(crumbButton(parentId, parentTitle));
        parts.push(crumbCurrent(title));
        return parts.join(crumbSep());
    }

    function crumbHtml(folder, rows, options) {
        const id = folder && folder.id != null ? String(folder.id) : '';
        if (!id) return '';
        const opts = options || {};
        const tabId = opts.tabId != null ? String(opts.tabId) : '';
        const triggerId = triggerIdForTab(tabId);
        // Initial paint uses known parent/title; mount hydrates full path + nearby.
        return (
            '<div class="prks-folder-nav__band" data-prks-folder-nav-current="' +
            esc(id) +
            '"' +
            (tabId ? ' data-prks-folder-nav-tab-id="' + esc(tabId) + '"' : '') +
            '>' +
            '<div class="prks-folder-nav__location">' +
            '<div class="prks-folder-nav__location-head">' +
            '<span class="prks-folder-nav__eyebrow">' + esc(T('folders.nav.location')) + '</span>' +
            '<button type="button" class="prks-folder-nav__trigger" id="' +
            esc(triggerId) +
            '" ' +
            'aria-haspopup="dialog" aria-expanded="false" aria-controls="' +
            PANEL_ID +
            '" ' +
            'data-prks-folder-nav-current="' +
            esc(id) +
            '"' +
            (tabId ? ' data-prks-folder-nav-tab-id="' + esc(tabId) + '"' : '') +
            '>' +
            '<span class="prks-folder-nav__trigger-label">' + esc(T('folders.nav.browse')) + '</span>' +
            '<span class="prks-sr-only">' + esc(T('folders.nav.open')) + '</span>' +
            '<span class="prks-folder-nav__chevron" aria-hidden="true">' +
            (typeof root.prksIcon === 'function' ? root.prksIcon('chevronDown', { size: 14 }) : '▾') +
            '</span>' +
            '</button>' +
            '</div>' +
            '<div class="prks-folder-nav__crumbs" data-prks-role="folder-nav-crumbs">' +
            initialCrumbsHtml(folder) +
            '</div>' +
            '</div>' +
            '<div class="prks-folder-nav__nearby" data-prks-role="folder-nav-nearby" hidden>' +
            '<span class="prks-folder-nav__nearby-empty">' + esc(T('folders.nav.loadingNearby')) + '</span>' +
            '</div>' +
            '</div>'
        );
    }

    function findNavRoot(container) {
        if (!container || typeof container.querySelector !== 'function') return null;
        return container.querySelector('[data-prks-role="folder-hierarchy-nav"], .prks-folder-nav');
    }

    function navRootFrom(el) {
        if (!el || typeof el.closest !== 'function') return null;
        return el.closest('[data-prks-role="folder-hierarchy-nav"], .prks-folder-nav');
    }

    function ownerTabIdFrom(el) {
        const band =
            el && typeof el.closest === 'function'
                ? el.closest('[data-prks-folder-nav-tab-id], .prks-folder-nav__band, .prks-folder-nav')
                : null;
        return (
            (band && band.getAttribute('data-prks-folder-nav-tab-id')) ||
            (el && el.getAttribute && el.getAttribute('data-prks-folder-nav-tab-id')) ||
            openOwnerTabId ||
            null
        );
    }

    function paintBand(navRoot, folder, rows) {
        if (!navRoot) return;
        const band = navRoot.querySelector('.prks-folder-nav__band') || navRoot;
        const id =
            (folder && folder.id != null ? String(folder.id) : null) ||
            band.getAttribute('data-prks-folder-nav-current') ||
            (navRoot.querySelector('[data-prks-folder-nav-current]') &&
                navRoot
                    .querySelector('[data-prks-folder-nav-current]')
                    .getAttribute('data-prks-folder-nav-current'));
        if (!id) return;
        band.setAttribute('data-prks-folder-nav-current', id);
        const ctx = prksFolderHierarchyContext(id, rows);
        const crumbsHost = navRoot.querySelector('[data-prks-role="folder-nav-crumbs"]');
        const nearbyHost = navRoot.querySelector('[data-prks-role="folder-nav-nearby"]');
        const trigger = navRoot.querySelector('.prks-folder-nav__trigger');

        if (crumbsHost) {
            const parts = [libraryCrumb()];
            if (ctx.found && ctx.ancestors.length) {
                ctx.ancestors.forEach(function (row, at) {
                    parts.push(crumbButton(row.id, row.title, at < ctx.ancestors.length - 1));
                });
            } else if (!ctx.found && folder && folder.parent && folder.parent.id != null) {
                parts.push(crumbButton(folder.parent.id, folder.parent.title));
            }
            const currentTitle = ctx.current
                ? String(ctx.current.title || T('folders.nav.untitled'))
                : String((folder && folder.title) || T('folders.nav.untitled'));
            parts.push(crumbCurrent(currentTitle));
            crumbsHost.innerHTML = parts.join(crumbSep());
            const full = (ctx.pathParts.length ? ctx.pathParts : [currentTitle]).join(' › ');
            if (trigger) trigger.setAttribute('title', T('folders.nav.browsePath', { path: full }));
            band.setAttribute('aria-label', T('folders.nav.locationLabel', { path: full }));
        }

        if (nearbyHost) paintLevel(nearbyHost, navRoot, ctx, rows);
    }

    function levelRow(row) {
        const d = doc();
        const item = d.createElement('div');
        item.className = 'prks-folder-tree__row';
        item.setAttribute('role', 'listitem');
        const link = d.createElement('a');
        link.className = 'prks-folder-tree__link';
        link.href = '#/folders/' + encodeURIComponent(String(row.id));
        link.setAttribute('data-prks-folder-nav-goto', String(row.id));
        const icon = d.createElement('span');
        icon.className = 'prks-folder-tree__icon';
        icon.setAttribute('aria-hidden', 'true');
        const glyph = d.createElement('i');
        glyph.className = 'prks-icon';
        glyph.dataset.lucide = row.symbol || 'folder';
        if (row.color) item.dataset.prksColor = row.color;
        icon.appendChild(glyph);
        const title = d.createElement('span');
        title.className = 'prks-folder-tree__title';
        title.textContent = String(row.title || T('folders.nav.untitled'));
        link.append(icon, title);
        const files = Number(row.work_count || 0);
        const subfolders = Number(row.child_count || 0);
        const counts = [];
        if (files) counts.push(T('folders.tree.files', { count: files }));
        if (subfolders) counts.push(T('folders.tree.subfolders', { count: subfolders }));
        if (counts.length) {
            const meta = d.createElement('span');
            meta.className = 'prks-folder-tree__meta';
            meta.textContent = counts.join(' · ');
            link.appendChild(meta);
        }
        item.appendChild(link);
        return item;
    }

    /** The other folders at this level. The page itself lists the subfolders below. */
    function paintLevel(host, navRoot, ctx, rows) {
        const d = doc();
        host.replaceChildren();
        host.hidden = false;
        if (!ctx.found) {
            const state = d.createElement('span');
            state.className = 'prks-folder-nav__nearby-empty';
            state.textContent = T(Array.isArray(rows) ? 'folders.nav.levelNotCached'
                : hierarchyLoadError ? 'folders.nav.levelFailed' : 'folders.nav.loadingNearby');
            host.appendChild(state);
            return;
        }
        const others = ctx.siblings.filter(function (row) { return String(row.id) !== String(ctx.current.id); });
        if (!others.length) {
            host.hidden = true;
            return;
        }
        const label = d.createElement('span');
        label.className = 'prks-folder-nav__nearby-label';
        label.textContent = T('folders.nav.atThisLevel');
        const list = d.createElement('div');
        list.className = 'prks-folder-tree prks-folder-nav__level';
        list.setAttribute('role', 'list');
        list.setAttribute('aria-label', label.textContent);
        /* One hidden folder would cost the same row as the button that leads to it. */
        const shown = others.length > LEVEL_LIMIT + 1 ? others.slice(0, LEVEL_LIMIT) : others;
        shown.forEach(function (row) { list.appendChild(levelRow(row)); });
        host.append(label, list);
        if (typeof root.prksRefreshIcons === 'function') root.prksRefreshIcons(list);
        if (others.length > shown.length) {
            const more = d.createElement('button');
            more.type = 'button';
            more.className = 'prks-folder-nav__more';
            more.textContent = T('folders.nav.moreAtLevel', { count: others.length - shown.length });
            more.addEventListener('click', function (ev) {
                ev.stopPropagation();
                const trigger = findTrigger(navRoot);
                if (trigger) void openPanel(trigger);
            });
            host.appendChild(more);
        }
    }

    function navigateOwned(folderId, ownerEl) {
        const tabId = ownerTabIdFrom(ownerEl);
        const hash = '#/folders/' + encodeURIComponent(String(folderId || ''));
        closePanel({ skipFocus: true });
        if (typeof root.prksNavigate !== 'function') return;
        const opts = {};
        if (tabId) opts.tabId = tabId;
        root.prksNavigate(hash, opts);
    }

    function navigateLibrary(ownerEl) {
        const tabId = ownerTabIdFrom(ownerEl);
        closePanel({ skipFocus: true });
        if (typeof root.prksNavigate !== 'function') return;
        root.prksNavigate('#/folders', tabId ? { tabId: tabId } : {});
    }

    function ensurePanel() {
        const d = doc();
        if (!d || !d.body) return null;
        if (panelEl && d.body.contains(panelEl)) return panelEl;
        panelEl = d.createElement('div');
        panelEl.id = PANEL_ID;
        panelEl.className = 'prks-folder-nav__panel';
        panelEl.setAttribute('role', 'dialog');
        panelEl.setAttribute('aria-label', T('folders.nav.hierarchy'));
        panelEl.hidden = true;
        d.body.appendChild(panelEl);
        return panelEl;
    }

    function setTriggerExpanded(trigger, expanded) {
        if (trigger) {
            trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            return;
        }
        if (restoreTarget) {
            restoreTarget.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        }
    }

    function closePanel(opts) {
        panelRequest += 1;
        const options = opts || {};
        const panel = ensurePanel();
        if (!panel || panel.hidden) {
            if (!options.keepRestore) restoreTarget = null;
            openOwnerTabId = null;
            openFolderId = null;
            return;
        }
        panel.hidden = true;
        panel.replaceChildren();
        listboxEl = null;
        optionEls = [];
        activeIndex = 0;
        filterQuery = '';
        openOwnerTabId = null;
        openFolderId = null;
        setTriggerExpanded(restoreTarget, false);
        const target = restoreTarget;
        restoreTarget = null;
        const d = doc();
        if (
            !options.skipFocus &&
            target &&
            typeof target.focus === 'function' &&
            d &&
            d.contains(target)
        ) {
            target.focus({ preventScroll: true });
        }
    }

    function setActiveOption(index, moveFocus = true) {
        if (!optionEls.length) return;
        let i = index;
        if (i < 0) i = optionEls.length - 1;
        if (i >= optionEls.length) i = 0;
        activeIndex = i;
        optionEls.forEach(function (el, n) {
            const on = n === i;
            el.classList.toggle('is-active', on);
            el.setAttribute('aria-selected', on ? 'true' : 'false');
            el.tabIndex = on ? 0 : -1;
            if (on && moveFocus) {
                el.focus({ preventScroll: true });
                el.scrollIntoView({ block: 'nearest' });
            }
        });
        if (listboxEl) {
            const active = optionEls[i];
            if (active && typeof active.id === 'string' && active.id) {
                listboxEl.setAttribute('aria-activedescendant', active.id);
            }
        }
    }

    function navigateToFolder(folderId) {
        const hash = '#/folders/' + encodeURIComponent(String(folderId || ''));
        const tabId = openOwnerTabId;
        closePanel({ skipFocus: true });
        if (typeof root.prksNavigate !== 'function') return;
        const opts = {};
        if (tabId) opts.tabId = tabId;
        root.prksNavigate(hash, opts);
    }

    function addSectionLabel(host, text) {
        const d = doc();
        const lab = d.createElement('div');
        lab.className = 'prks-folder-nav__section';
        lab.setAttribute('role', 'presentation');
        lab.textContent = text;
        host.appendChild(lab);
    }

    function addOption(host, spec) {
        const d = doc();
        const btn = d.createElement('button');
        btn.type = 'button';
        btn.className =
            'prks-folder-nav__option' +
            (spec.current ? ' is-current' : '') +
            (spec.depth ? ' prks-folder-nav__option--depth-' + Math.min(3, spec.depth) : '');
        btn.setAttribute('role', 'option');
        btn.id = 'prks-folder-nav-opt-' + optionEls.length;
        btn.setAttribute('aria-selected', 'false');
        if (spec.current) btn.setAttribute('aria-current', 'true');
        btn.tabIndex = -1;
        btn.dataset.folderId = String(spec.id || '');

        const title = d.createElement('span');
        title.className = 'prks-folder-nav__option-title';
        const icon = d.createElement('span');
        icon.className = 'prks-folder-nav__option-icon';
        icon.setAttribute('aria-hidden', 'true');
        if (spec.color) icon.dataset.prksColor = spec.color;
        const glyph = d.createElement('i');
        glyph.className = 'prks-icon prks-icon--sm';
        glyph.dataset.lucide = spec.symbol || 'folder';
        icon.appendChild(glyph);
        title.append(icon, spec.title || T('folders.nav.untitled'));
        btn.appendChild(title);

        if (spec.meta) {
            const meta = d.createElement('span');
            meta.className = 'prks-folder-nav__option-meta';
            meta.textContent = spec.meta;
            btn.appendChild(meta);
        }

        if (spec.current) {
            const mark = d.createElement('span');
            mark.className = 'prks-folder-nav__option-mark';
            mark.textContent = T('folders.nav.current');
            btn.appendChild(mark);
        }

        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            if (spec.current) {
                closePanel();
                return;
            }
            navigateToFolder(spec.id);
        });
        host.appendChild(btn);
        optionEls.push(btn);
        return btn;
    }

    function addEmpty(host, text) {
        const d = doc();
        const p = d.createElement('p');
        p.className = 'prks-folder-nav__empty meta-row';
        p.textContent = text;
        host.appendChild(p);
    }

    function truncateList(list, limit) {
        if (!Array.isArray(list)) return [];
        if (list.length <= limit) return list;
        return list.slice(0, limit);
    }

    function fillNearby(host, ctx) {
        if (!ctx.found) {
            addEmpty(host, T('folders.nav.notCached'));
            const d = doc();
            const btn = d.createElement('button');
            btn.type = 'button';
            btn.className = 'prks-folder-nav__option';
            btn.setAttribute('role', 'option');
            btn.id = 'prks-folder-nav-opt-library';
            btn.setAttribute('aria-selected', 'false');
            btn.tabIndex = -1;
            const title = d.createElement('span');
            title.className = 'prks-folder-nav__option-title';
            title.textContent = T('folders.nav.openLibrary');
            btn.appendChild(title);
            btn.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                const tabId = openOwnerTabId;
                closePanel({ skipFocus: true });
                if (typeof root.prksNavigate === 'function') {
                    root.prksNavigate('#/folders', tabId ? { tabId: tabId } : {});
                }
            });
            host.appendChild(btn);
            optionEls.push(btn);
            return;
        }

        if (ctx.ancestors.length) {
            addSectionLabel(host, T('folders.nav.path'));
            ctx.ancestors.forEach(function (row, i) {
                addOption(host, {
                    id: String(row.id),
                    title: String(row.title || T('folders.nav.untitled')),
                    color: row.color,
                    symbol: row.symbol,
                    meta: T(i === ctx.ancestors.length - 1 ? 'folders.nav.parent' : 'folders.nav.ancestor'),
                    depth: i,
                    current: false,
                });
            });
        } else {
            addSectionLabel(host, T('folders.nav.path'));
            addEmpty(host, T('folders.nav.topLevel'));
        }

        addSectionLabel(host, T('folders.nav.thisLevel'));
        const siblings = truncateList(ctx.siblings, NEARBY_SIBLING_LIMIT);
        if (!siblings.length) {
            addEmpty(host, T('folders.nav.emptyLevel'));
        } else {
            siblings.forEach(function (row) {
                const isCurrent = String(row.id) === String(ctx.current.id);
                addOption(host, {
                    id: String(row.id),
                    title: String(row.title || T('folders.nav.untitled')),
                    color: row.color,
                    symbol: row.symbol,
                    meta: isCurrent ? null : T('folders.nav.sibling'),
                    current: isCurrent,
                });
            });
            if (ctx.siblings.length > siblings.length) {
                addEmpty(host, T('folders.nav.moreFilter', { count: ctx.siblings.length - siblings.length }));
            }
        }

        addSectionLabel(host, T('folders.nav.inside'));
        const children = truncateList(ctx.children, NEARBY_CHILD_LIMIT);
        if (!children.length) {
            addEmpty(host, T('folders.nav.noSubfolders'));
        } else {
            children.forEach(function (row) {
                const childCount = Number(row.child_count || 0);
                addOption(host, {
                    id: String(row.id),
                    title: String(row.title || T('folders.nav.untitled')),
                    color: row.color,
                    symbol: row.symbol,
                    meta: childCount > 0 ? T('folders.nav.subfolders', { count: childCount }) : T('folders.nav.child'),
                    current: false,
                });
            });
            if (ctx.children.length > children.length) {
                addEmpty(host, T('folders.nav.moreFilter', { count: ctx.children.length - children.length }));
            }
        }
    }

    function fillFilter(host, rows, query) {
        const matches = prksFolderHierarchyFilter(rows, query, FILTER_LIMIT);
        addSectionLabel(host, T('folders.nav.matching'));
        if (!matches.length) {
            addEmpty(host, T('folders.nav.noMatch'));
            return;
        }
        matches.forEach(function (row) {
            const isCurrent = openFolderId && String(row.id) === String(openFolderId);
            addOption(host, {
                id: row.id,
                title: row.title,
                color: row.color,
                symbol: row.symbol,
                meta: row.path.endsWith(' → ' + row.title)
                    ? row.path.slice(0, -(' → ' + row.title).length)
                    : (row.path === row.title ? null : row.path),
                current: isCurrent,
            });
        });
    }

    function positionPanel(anchor, keepTop = false) {
        const d = doc();
        const panel = ensurePanel();
        if (!panel || !anchor) return;
        panel.hidden = false;
        const rect = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null;
        const viewport = root.visualViewport;
        const vw = viewport ? viewport.width : d.documentElement.clientWidth;
        const vh = viewport ? viewport.height : d.documentElement.clientHeight;
        const left = (viewport ? viewport.offsetLeft : 0) + 8;
        const top = (viewport ? viewport.offsetTop : 0) + 8;
        const right = left + vw - 16;
        const bottom = top + vh - 16;
        const width = Math.min(400, vw - 16);
        panel.style.width = width + 'px';
        panel.style.maxHeight = 'min(28rem, ' + Math.max(0, vh - 16) + 'px)';
        const height = panel.offsetHeight;
        const x = Math.max(left, Math.min(rect ? rect.left : left, right - width));
        const below = rect ? rect.bottom + 4 : top;
        const above = rect ? rect.top - height - 4 : top;
        const y = keepTop ? panel.getBoundingClientRect().top
            : (below + height <= bottom ? below : Math.max(top, above));
        panel.style.left = Math.round(x) + 'px';
        panel.style.top = Math.round(Math.max(top, Math.min(y, bottom - height))) + 'px';
    }

    function renderPanelBody(rows) {
        const d = doc();
        const panel = ensurePanel();
        if (!panel || !d) return;
        panel.replaceChildren();
        optionEls = [];
        activeIndex = 0;
        listboxEl = null;

        const filterWrap = d.createElement('div');
        filterWrap.className = 'prks-folder-nav__filter';
        const filterInput = d.createElement('input');
        filterInput.type = 'search';
        filterInput.id = FILTER_ID;
        filterInput.className = 'prks-input prks-folder-nav__filter-input';
        filterInput.setAttribute('aria-label', T('folders.nav.filter'));
        filterInput.setAttribute('aria-controls', LISTBOX_ID);
        filterInput.placeholder = T('folders.nav.filterPlaceholder');
        filterInput.autocomplete = 'off';
        filterInput.value = filterQuery;
        filterInput.addEventListener('input', function () {
            filterQuery = filterInput.value;
            void refreshPanel(false);
        });
        filterInput.addEventListener('keydown', function (ev) {
            if (ev.isComposing) return;
            if (ev.key === 'ArrowDown') {
                ev.preventDefault();
                if (optionEls.length) setActiveOption(0);
                return;
            }
            if (ev.key === 'ArrowUp') {
                ev.preventDefault();
                if (optionEls.length) setActiveOption(optionEls.length - 1);
                return;
            }
            if (ev.key === 'Escape') {
                ev.preventDefault();
                closePanel();
            }
        });
        filterWrap.appendChild(filterInput);
        const close = d.createElement('button');
        close.type = 'button';
        close.className = 'prks-btn prks-btn--secondary prks-folder-nav__close';
        close.textContent = T('common.action.close');
        close.addEventListener('click', function () { closePanel(); });
        filterWrap.appendChild(close);
        panel.appendChild(filterWrap);

        // Filter stays outside the listbox (valid dialog + listbox structure).
        const listHost = d.createElement('div');
        listHost.id = LISTBOX_ID;
        listHost.className = 'prks-folder-nav__list';
        listHost.setAttribute('role', 'listbox');
        listHost.setAttribute('aria-label', T('folders.nav.folders'));
        listHost.tabIndex = -1;
        panel.appendChild(listHost);
        listboxEl = listHost;
        renderOptions(listHost, rows, false);
    }

    function renderOptions(listHost, rows, keepFocus) {
        const d = doc();
        optionEls = [];
        activeIndex = 0;
        listHost.replaceChildren();
        listHost.removeAttribute('aria-activedescendant');
        listHost.scrollTop = 0;
        const q = String(filterQuery || '').trim();
        if (hierarchyLoadError && !Array.isArray(rows)) {
            addEmpty(listHost, T('folders.nav.loadFailed'));
            const retry = d.createElement('button');
            retry.type = 'button';
            retry.className = 'prks-folder-nav__option';
            retry.setAttribute('role', 'option');
            retry.id = 'prks-folder-nav-opt-retry';
            retry.setAttribute('aria-selected', 'false');
            retry.tabIndex = -1;
            const title = d.createElement('span');
            title.className = 'prks-folder-nav__option-title';
            title.textContent = T('folders.nav.retry');
            retry.appendChild(title);
            retry.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                hierarchyRows = null;
                hierarchyLoadError = false;
                clearHierarchyPathCache();
                void refreshPanel(true);
            });
            listHost.appendChild(retry);
            optionEls.push(retry);
        } else if (q) {
            fillFilter(listHost, rows || [], q);
        } else {
            fillNearby(listHost, prksFolderHierarchyContext(openFolderId, rows || []));
        }

        if (typeof root.prksRefreshIcons === 'function') root.prksRefreshIcons(listHost);

        const currentOpt = optionEls.find(function (el) {
            return el.classList.contains('is-current');
        });
        if (optionEls.length) {
            setActiveOption(!q && currentOpt ? optionEls.indexOf(currentOpt) : 0, !keepFocus);
        }
    }

    function isAbortError(err) {
        if (typeof root.prksIsAbortError === 'function') return root.prksIsAbortError(err);
        return !!(err && err.name === 'AbortError');
    }

    function signalForOwner(owner) {
        if (!owner) return null;
        if (owner.abortController && owner.abortController.signal) {
            return owner.abortController.signal;
        }
        const tabId =
            typeof owner.getAttribute === 'function'
                ? owner.getAttribute('data-prks-folder-nav-tab-id')
                : owner.tabId != null
                  ? String(owner.tabId)
                  : null;
        if (!tabId || typeof root.prksGetTabContext !== 'function') return null;
        const ctx = root.prksGetTabContext(tabId);
        return ctx && ctx.abortController && ctx.abortController.signal
            ? ctx.abortController.signal
            : null;
    }

    /**
     * Load folders:index for the switcher. Pass the owning TabContext route
     * AbortSignal so cold-park / beginRoute aborts the request. Concurrent
     * panes each pass their own signal; prksRequest dedupes the underlying GET
     * and only cancels the network flight when every subscriber has aborted.
     *
     * The module caches the raw catalogue base. Pending CREATE/SET/DELETE
     * folder ops are projected on every read via prksEffectiveFolderRows, and
     * the base is invalidated when that unsettled structure fingerprint moves
     * (enqueue or ACK) so renamed/deleted folders cannot stick after sync.
     *
     * An in-flight fetch that started before invalidateHierarchyBase must not
     * re-populate hierarchyRows: capture hierarchyBaseGeneration (and the
     * ops fingerprint) before awaiting, and only cache when the generation
     * is still current. A superseded flight still returns its projected rows
     * to the caller without writing the module cache.
     */
    async function loadHierarchy(force, signal, stillOwned) {
        ensureHierarchySyncBound();
        if (!force && Array.isArray(hierarchyRows)) {
            return await projectHierarchyRows(hierarchyRows);
        }
        if (!force && hierarchyLoadError && hierarchyRows === null) {
            return null;
        }
        if (signal && signal.aborted) return null;

        const genAtStart = hierarchyBaseGeneration;
        let rows = null;
        let offlineUnavailable = false;
        try {
            if (typeof root.prksOfflineListFetch === 'function') {
                const result = await root.prksOfflineListFetch(
                    'folders:index',
                    '/api/folders',
                    signal || null,
                    {
                        domain: 'folders',
                        validate:
                            typeof root.prksIsFoldersIndexShape === 'function'
                                ? root.prksIsFoldersIndexShape
                                : undefined,
                    }
                );
                if (signal && signal.aborted) return null;
                if (result && result.source === 'unavailable') {
                    // Do NOT fall through to fetchFolders(): that path collapses
                    // unavailable into [] via prksEffectiveFolderCatalogue and
                    // would clear hierarchyLoadError with a fake empty tree.
                    offlineUnavailable = true;
                    rows = null;
                } else if (typeof root.prksResolveOfflineFoldersIndex === 'function') {
                    rows = root.prksResolveOfflineFoldersIndex(result);
                } else if (result && Array.isArray(result.value)) {
                    rows = result.value;
                }
            }
        } catch (e) {
            if (isAbortError(e) || (signal && signal.aborted)) return null;
            offlineUnavailable = true;
            rows = null;
        }
        // Legacy/test path only when the source-aware offline reader is absent.
        if (
            !Array.isArray(rows) &&
            !offlineUnavailable &&
            typeof root.prksOfflineListFetch !== 'function' &&
            typeof root.fetchFolders === 'function'
        ) {
            try {
                rows = await root.fetchFolders(signal ? { signal: signal } : {});
                if (signal && signal.aborted) return null;
            } catch (e2) {
                if (isAbortError(e2) || (signal && signal.aborted)) return null;
                rows = null;
            }
        }
        if (signal && signal.aborted) return null;
        if (stillOwned && !stillOwned()) return null;
        const stillCurrent = genAtStart === hierarchyBaseGeneration;
        if (!Array.isArray(rows)) {
            if (stillCurrent) {
                hierarchyRows = null;
                hierarchyLoadError = true;
                clearHierarchyPathCache();
            }
            return null;
        }
        if (signal && signal.aborted) return null;
        if (!stillCurrent) {
            // Superseded by invalidateHierarchyBase during the await — hand the
            // caller this response without poisoning the module cache.
            return await projectHierarchyRows(rows);
        }
        hierarchyRows = rows;
        hierarchyLoadError = false;
        clearHierarchyPathCache();
        try {
            if (root.prksSync && root.prksSync.store && typeof root.prksSync.store.listOperations === 'function') {
                hierarchyOpsFingerprint = folderStructureOpsFingerprint(
                    (await root.prksSync.store.listOperations()) || []
                );
                // A concurrent invalidate during the fingerprint read must not
                // leave the pre-invalidation rows cached under a newer fp.
                if (genAtStart !== hierarchyBaseGeneration) {
                    hierarchyRows = null;
                    clearHierarchyPathCache();
                    return await projectHierarchyRows(rows);
                }
            }
        } catch (_fp) {
            /* fingerprint stays; next sync subscribe will set it */
        }
        return await projectHierarchyRows(hierarchyRows || rows);
    }

    function updateTriggerPath(trigger, folder, rows) {
        const navRoot = navRootFrom(trigger) || (trigger && trigger.parentElement);
        if (navRoot) {
            paintBand(navRoot, folder, rows);
            return;
        }
        if (!trigger) return;
        const id =
            (folder && folder.id != null ? String(folder.id) : null) ||
            trigger.getAttribute('data-prks-folder-nav-current') ||
            openFolderId;
        const ctx = prksFolderHierarchyContext(id, rows);
        const parts = ctx.pathParts.length
            ? ctx.pathParts
            : folder && folder.parent && folder.parent.title
              ? [String(folder.parent.title), String(folder.title || T('folders.nav.untitled'))]
              : [String((folder && folder.title) || T('folders.nav.untitled'))];
        trigger.setAttribute('title', T('folders.nav.browsePath', { path: parts.join(' › ') }));
    }

    function triggerStillLive(trigger) {
        const d = doc();
        return !!(trigger && d && d.contains(trigger));
    }

    async function openPanel(trigger) {
        const panel = ensurePanel();
        if (!panel || !trigger) return;
        if (!panel.hidden && restoreTarget === trigger) {
            closePanel();
            return;
        }
        // Close any other open session before adopting this trigger's context.
        if (!panel.hidden && restoreTarget && restoreTarget !== trigger) {
            closePanel({ skipFocus: true });
        }
        restoreTarget = trigger;
        openFolderId = trigger.getAttribute('data-prks-folder-nav-current') || null;
        openOwnerTabId = trigger.getAttribute('data-prks-folder-nav-tab-id') || null;
        setTriggerExpanded(trigger, true);
        filterQuery = '';
        panel.replaceChildren();
        listboxEl = null;
        const loading = doc().createElement('p');
        loading.className = 'prks-folder-nav__empty meta-row';
        loading.textContent = T('folders.nav.loading');
        panel.appendChild(loading);
        positionPanel(trigger);

        await refreshPanel(false);
    }

    // Opening, retrying, filtering and sync all paint the same shared picker.
    // Only its latest read may update it, even if the same trigger was reopened.
    async function refreshPanel(force) {
        const trigger = restoreTarget;
        if (!trigger || !panelEl || panelEl.hidden) return;
        const request = ++panelRequest;
        const current = () => request === panelRequest && restoreTarget === trigger;
        const rows = await loadHierarchy(force, signalForOwner(trigger), current);
        if (!current() || !panelEl || panelEl.hidden) return;
        if (!triggerStillLive(trigger)) {
            closePanel({ skipFocus: true });
            return;
        }
        const opening = !listboxEl;
        const d = doc();
        if (opening || force) {
            openFolderId = trigger.getAttribute('data-prks-folder-nav-current') || openFolderId;
            openOwnerTabId = trigger.getAttribute('data-prks-folder-nav-tab-id') || openOwnerTabId;
            if (Array.isArray(rows)) updateTriggerPath(trigger, { id: openFolderId }, rows);
        }
        // Never replace a live filter. Keep the focused option and the list scroll.
        const focused = d.activeElement;
        const picked = !opening && optionEls.indexOf(focused) >= 0 ? focused.dataset.folderId || '' : null;
        const scrolled = listboxEl ? listboxEl.scrollTop : 0;
        if (opening) renderPanelBody(rows);
        else renderOptions(listboxEl, rows, true);
        positionPanel(trigger, !opening);
        const kept = picked ? optionEls.findIndex(el => el.dataset.folderId === picked) : -1;
        if (kept >= 0) {
            listboxEl.scrollTop = scrolled;
            setActiveOption(kept);
        } else if (opening || picked !== null) {
            // Enter must not open a folder the user never chose.
            const input = d.getElementById(FILTER_ID);
            if (input) input.focus({ preventScroll: true });
        }
    }

    function onDocPointer(ev) {
        if (!panelEl || panelEl.hidden) return;
        const t = ev.target;
        if (panelEl.contains(t)) return;
        if (restoreTarget && (restoreTarget === t || (restoreTarget.contains && restoreTarget.contains(t)))) {
            return;
        }
        closePanel({ skipFocus: true });
    }

    function onViewportChange() {
        if (!panelEl || panelEl.hidden) return;
        if (!triggerStillLive(restoreTarget) || !restoreTarget.getClientRects().length) {
            closePanel({ skipFocus: true });
            return;
        }
        positionPanel(restoreTarget);
    }

    function onScroll(ev) {
        if (!panelEl || panelEl.hidden) return;
        // Scrolling the options list must not dismiss the dialog.
        if (ev && ev.target && panelEl.contains(ev.target)) return;
        if (ev.target === doc() && doc().activeElement?.id === FILTER_ID) onViewportChange();
        else closePanel({ skipFocus: true });
    }

    function onDocKey(ev) {
        if (!panelEl || panelEl.hidden || ev.isComposing) return;
        const t = ev.target;
        const filterFocused = t && t.id === FILTER_ID;
        if (ev.key === 'Escape') {
            ev.preventDefault();
            closePanel();
            return;
        }
        if (filterFocused || (t && t.classList && t.classList.contains('prks-folder-nav__close'))) return;
        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            setActiveOption(activeIndex + 1);
            return;
        }
        if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            setActiveOption(activeIndex - 1);
            return;
        }
        if (ev.key === 'Home') {
            ev.preventDefault();
            setActiveOption(0);
            return;
        }
        if (ev.key === 'End') {
            ev.preventDefault();
            setActiveOption(optionEls.length - 1);
            return;
        }
        if (ev.key === 'Enter' || ev.key === ' ') {
            if (t && optionEls.indexOf(t) >= 0) {
                ev.preventDefault();
                t.click();
            }
        }
    }

    function findTrigger(container) {
        if (!container || typeof container.querySelector !== 'function') return null;
        return container.querySelector('.prks-folder-nav__trigger');
    }

    function bindTrigger(container) {
        const trigger = findTrigger(container);
        if (!trigger || trigger.dataset.prksFolderNavBound === '1') return;
        trigger.dataset.prksFolderNavBound = '1';
        trigger.addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            void openPanel(trigger);
        });
        // Enter/Space on a <button> also synthesize a click. Open only from click
        // for those keys so we do not open-then-immediately-close. ArrowDown alone
        // does not click, so it still opens from keydown.
        trigger.addEventListener('keydown', function (ev) {
            if (ev.key === 'ArrowDown') {
                if (panelEl && !panelEl.hidden && restoreTarget === trigger) return;
                ev.preventDefault();
                void openPanel(trigger);
            }
        });
    }

    function bindBandNav(container) {
        const navRoot = findNavRoot(container);
        if (!navRoot || navRoot.dataset.prksFolderNavBandBound === '1') return;
        navRoot.dataset.prksFolderNavBandBound = '1';
        navRoot.addEventListener('click', function (ev) {
            const t = ev.target;
            if (!t || typeof t.closest !== 'function') return;
            if (t.closest('.prks-folder-nav__trigger')) return;
            const libraryBtn = t.closest('[data-prks-folder-nav-library]');
            if (libraryBtn) {
                ev.preventDefault();
                ev.stopPropagation();
                navigateLibrary(libraryBtn);
                return;
            }
            const gotoBtn = t.closest('[data-prks-folder-nav-goto]');
            if (!gotoBtn) return;
            const dest = gotoBtn.getAttribute('data-prks-folder-nav-goto');
            if (!dest || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
            ev.preventDefault();
            ev.stopPropagation();
            navigateOwned(dest, gotoBtn);
        });
    }

    function ensureGlobalListeners() {
        if (boundGlobal) return;
        const d = doc();
        if (!d) return;
        boundGlobal = true;
        ensurePanel();
        d.addEventListener('pointerdown', onDocPointer, true);
        d.addEventListener('keydown', onDocKey, true);
        if (!boundViewport && typeof root.addEventListener === 'function') {
            boundViewport = true;
            root.addEventListener('resize', onViewportChange);
            if (root.visualViewport) {
                root.visualViewport.addEventListener('resize', onViewportChange);
                root.visualViewport.addEventListener('scroll', onViewportChange);
            }
            // Capture so nested scroll containers (tiles, page) dismiss the panel.
            root.addEventListener('scroll', onScroll, true);
        }
    }

    /**
     * Mount the Location + Nearby band on a Folder detail root. Loads the
     * hierarchy once to paint full path crumbs and nearby chips (one catalog
     * request, not per-row). Does not overwrite another pane's open session.
     */
    function prksMountFolderHierarchyNav(ctx, folder, container) {
        if (!container || !folder || folder.id == null) return;
        ensureGlobalListeners();
        const navRoot = findNavRoot(container);
        const band = navRoot && navRoot.querySelector('.prks-folder-nav__band');
        const trigger = findTrigger(container);
        if (band) {
            band.setAttribute('data-prks-folder-nav-current', String(folder.id));
            if (ctx && ctx.tabId != null) {
                band.setAttribute('data-prks-folder-nav-tab-id', String(ctx.tabId));
            }
        }
        if (trigger) {
            trigger.setAttribute('data-prks-folder-nav-current', String(folder.id));
            if (ctx && ctx.tabId != null) {
                trigger.setAttribute('data-prks-folder-nav-tab-id', String(ctx.tabId));
            }
        }
        bindTrigger(container);
        bindBandNav(container);
        if (navRoot) paintBand(navRoot, folder, hierarchyRows);

        if (ctx && typeof ctx.registerCleanup === 'function') {
            const ownerTabId = ctx.tabId != null ? String(ctx.tabId) : null;
            ctx.registerCleanup(function () {
                // Body-level popover survives Folder root teardown (Back /
                // beginRoute / cold-park). Close it whenever this TabContext
                // owns the open session — by trigger identity or tab id.
                const ownsTrigger = !!(restoreTarget && trigger && restoreTarget === trigger);
                const ownsTab =
                    !!(ownerTabId && openOwnerTabId && String(openOwnerTabId) === ownerTabId);
                if (ownsTrigger || ownsTab) {
                    closePanel({ skipFocus: true });
                }
            });
        }

        void (async function () {
            const signal = signalForOwner(ctx) || signalForOwner(trigger);
            const rows = await loadHierarchy(false, signal);
            const liveNav = findNavRoot(container);
            const live = findTrigger(container);
            // Aborted / torn-down mounts leave the initial Loading state; a
            // sticky hierarchyLoadError must paint an actionable failure so the
            // band does not stay on "Loading nearby folders…" forever.
            if (!liveNav || !live) return;
            if (signal && signal.aborted) return;
            if (String(live.getAttribute('data-prks-folder-nav-current') || '') !== String(folder.id)) {
                return;
            }
            if (!Array.isArray(rows)) {
                if (hierarchyLoadError) paintBand(liveNav, folder, null);
                return;
            }
            paintBand(liveNav, folder, rows);
        })();
    }

    /** Paint one Folder detail's band from rows another reader already loaded. */
    function prksPaintFolderHierarchyNav(container, folder, rows) {
        const navRoot = findNavRoot(container);
        if (!navRoot || !folder || folder.id == null || !Array.isArray(rows)) return;
        const band = navRoot.querySelector('.prks-folder-nav__band') || navRoot;
        if (String(band.getAttribute('data-prks-folder-nav-current') || '') !== String(folder.id)) return;
        paintBand(navRoot, folder, rows);
    }

    function prksFolderNavTriggerHtml(folder, rows, options) {
        return crumbHtml(folder, rows, options);
    }

    function resetForTests() {
        closePanel({ skipFocus: true });
        hierarchyRows = null;
        hierarchyLoadError = false;
        hierarchyOpsFingerprint = undefined;
        hierarchyBaseGeneration = 0;
        clearHierarchyPathCache();
        openOwnerTabId = null;
        openFolderId = null;
        filterQuery = '';
        if (panelEl && panelEl.parentNode) panelEl.parentNode.removeChild(panelEl);
        panelEl = null;
        listboxEl = null;
        optionEls = [];
        boundGlobal = false;
        boundViewport = false;
        hierarchySyncBound = false;
    }

    const api = {
        prksFolderHierarchyContext: prksFolderHierarchyContext,
        prksFolderHierarchyFilter: prksFolderHierarchyFilter,
        prksFolderNavTriggerHtml: prksFolderNavTriggerHtml,
        prksMountFolderHierarchyNav: prksMountFolderHierarchyNav,
        prksPaintFolderHierarchyNav: prksPaintFolderHierarchyNav,
        prksCloseFolderHierarchyNav: closePanel,
        prksFolderHierarchyNavResetForTests: resetForTests,
        /** Load/project folders:index (shared by compact nav + detail tree pane). */
        prksLoadFolderHierarchyCatalogue: loadHierarchy,
        /** Another number: the catalogue changed since. */
        prksFolderHierarchyBase: () => hierarchyBaseGeneration,
        /** Test-only aliases. */
        prksFolderHierarchyNavLoadForTests: loadHierarchy,
        prksFolderHierarchyOpsFingerprintForTests: folderStructureOpsFingerprint,
    };
    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
