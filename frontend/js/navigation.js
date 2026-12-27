/**
 * Publishes the typed route model on window, plus session navigation state,
 * sidebar family matching, contextual Back, and document titles. Not a router
 * framework and not a second parser.
 */
(function (root) {
    'use strict';
    const T = (key, params) => root.prksI18n.t(key, params);

    // The hash parser, route registry, and route-owned value lists live in the
    // typed route model (frontend-app/src/routing/route-model.ts), built
    // as frontend/js/route-model.js and loaded before this file. That script
    // also carries the Work status and People role vocabularies, owned by
    // frontend-app/src/domain/. These names are aliases, not copies.
    const prksRouteModel =
        root.prksRouteModel ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./route-model.js')
            : null);
    if (!prksRouteModel) throw new Error('navigation.js requires route-model.js');

    const PRKS_HOME_HASH = prksRouteModel.HOME_HASH;
    const PRKS_ROUTE_STATES_KEY = 'prks.routeStates.v1';
    const PRKS_ROUTE_STATE_LIMIT = 50;
    const PRKS_TITLE_SUFFIX = ' — PRKS';

    const PRKS_PROGRESS_STATUS_VALUES = prksRouteModel.WORK_STATUSES;
    const PRKS_PEOPLE_ROLES = prksRouteModel.PEOPLE_ROLES;
    const PRKS_ROUTE_META = prksRouteModel.ROUTE_META;
    const prksParseRoute = prksRouteModel.parseRoute;
    const prksParseGraphFocus = prksRouteModel.parseGraphFocus;
    const prksGraphFocusHash = prksRouteModel.graphFocusHash;
    const prksIsRecognizedRoute = prksRouteModel.isRecognizedRoute;
    const prksDefaultRouteLabelKind = prksRouteModel.defaultRouteLabelKind;
    const prksEnglishRouteTitle = prksRouteModel.englishRouteTitle;

    function prksIsRouteGenCurrent(a, b) {
        // Transition helper: accept either (ctx, generation) or (generation, ctx).
        let ctx = a;
        let generation = b;
        if (typeof a === 'number') {
            generation = a;
            ctx = b;
        }
        if (typeof generation !== 'number') return true;
        if (!ctx || typeof ctx.isCurrent !== 'function') return true;
        return ctx.isCurrent(generation);
    }

    function prksCurrentLocationHash() {
        if (typeof root.location === 'undefined' || root.location.hash == null) return PRKS_HOME_HASH;
        return root.location.hash || PRKS_HOME_HASH;
    }

    function prksCurrentCanonicalHash() {
        const hash = prksCurrentLocationHash();
        const route = prksParseRoute(hash);
        return route && route.canonicalHash ? route.canonicalHash : hash;
    }

    function prksMeta(route) {
        return (route && PRKS_ROUTE_META[route.name]) || PRKS_ROUTE_META.unknown;
    }

    function prksEscapeNavText(s) {
        if (typeof root.prksEscapeHtml === 'function') return root.prksEscapeHtml(s);
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function prksBackLabelForRoute(route, ctx) {
        if (!route) return T('routes.unknown.back');
        if (route.name === 'progress' && route.params && route.params.status) {
            return String(route.params.status);
        }
        if (route.name === 'people-role' && route.params && route.params.role) {
            return String(route.params.role);
        }
        return prksRecordBackLabel(route, ctx) || prksMeta(route).backLabel || T('routes.unknown.back');
    }

    /** The Library record's name for a Back label, or '' when the label is the route's own. */
    function prksRecordBackLabel(route, ctx) {
        if (!route) return '';
        const owner =
            ctx ||
            (typeof root.prksGetFocusedTabContext === 'function' ? root.prksGetFocusedTabContext() : null);
        function ent(type) {
            return owner && typeof owner.getEntity === 'function' ? owner.getEntity(type) : null;
        }
        if (route.name === 'folder-detail' && route.params) {
            const folder = ent('folder');
            if (folder && folder.id === route.params.folderId) {
                const t = String(folder.title || '').trim();
                if (t) return t;
            }
        }
        if (route.name === 'person' && route.params) {
            const person = ent('person');
            if (person && person.id === route.params.personId && typeof root.personDisplayName === 'function') {
                const n = String(root.personDisplayName(person) || '').trim();
                if (n) return n;
            }
        }
        if (route.name === 'playlist-detail' && route.params) {
            const pl = ent('playlist');
            if (pl && pl.id === route.params.playlistId) {
                const t = String(pl.title || '').trim();
                if (t) return t;
            }
        }
        if (route.name === 'person-group-detail' && route.params) {
            const group = ent('personGroup');
            if (group && group.id === route.params.groupId) {
                const t = String(group.name || '').trim();
                if (t) return t;
            }
        }
        if (route.name === 'work' && route.params) {
            const work = ent('work');
            if (work && work.id === route.params.workId) {
                const t = String(work.title || '').trim();
                if (t) return t;
            }
        }
        return '';
    }

    function prksEmptyStore() {
        return { v: 1, order: [], states: {}, origins: {} };
    }

    function prksReadStore() {
        try {
            if (typeof root.sessionStorage === 'undefined') return prksEmptyStore();
            const raw = root.sessionStorage.getItem(PRKS_ROUTE_STATES_KEY);
            if (!raw) return prksEmptyStore();
            const data = JSON.parse(raw);
            if (!data || data.v !== 1 || typeof data !== 'object') return prksEmptyStore();
            if (!Array.isArray(data.order) || typeof data.states !== 'object' || typeof data.origins !== 'object') {
                return prksEmptyStore();
            }
            return {
                v: 1,
                order: data.order.map(String),
                states: data.states || {},
                origins: data.origins || {},
            };
        } catch (_e) {
            return prksEmptyStore();
        }
    }

    function prksWriteStore(store) {
        try {
            if (typeof root.sessionStorage === 'undefined') return;
            root.sessionStorage.setItem(PRKS_ROUTE_STATES_KEY, JSON.stringify(store));
        } catch (_e) {
            /* quota / private mode */
        }
    }

    function prksTouchOrder(store, key) {
        const next = store.order.filter((k) => k !== key);
        next.push(key);
        while (next.length > PRKS_ROUTE_STATE_LIMIT) {
            const drop = next.shift();
            delete store.states[drop];
            delete store.origins[drop];
        }
        store.order = next;
    }

    function prksPruneOrphans(store) {
        const keep = Object.create(null);
        for (let i = 0; i < store.order.length; i++) keep[store.order[i]] = true;
        Object.keys(store.states).forEach((k) => {
            if (!keep[k]) delete store.states[k];
        });
        Object.keys(store.origins).forEach((k) => {
            if (!keep[k]) delete store.origins[k];
        });
    }

    function prksSidebarHrefForRoute(route, originRoute) {
        if (!route || route.name === 'unknown') return null;
        if (route.name === 'work') {
            return originRoute ? prksSidebarHrefForRoute(prksParseRoute(originRoute.hash), null) : null;
        }
        if (route.name === 'search') return null;
        if (route.name === 'progress') return route.canonicalHash;
        if (route.name === 'people-role') {
            if (route.params && route.params.knownRole) return route.canonicalHash;
            return '#/people';
        }
        return prksMeta(route).navHref || null;
    }

    const PRKS_NAV_PEOPLE_EXPANDED_KEY = 'prks.nav.peopleExpanded';
    const PRKS_NAV_PROGRESS_EXPANDED_KEY = 'prks.nav.progressExpanded';

    const PRKS_NAV_DISCLOSURES = {
        people: {
            listId: 'prks-nav-people-children',
            prefKey: PRKS_NAV_PEOPLE_EXPANDED_KEY,
        },
        progress: {
            listId: 'prks-nav-progress-children',
            prefKey: PRKS_NAV_PROGRESS_EXPANDED_KEY,
        },
    };

    /**
     * Tri-state disclosure preference: 'unset' (no explicit choice yet),
     * 'expanded', or 'collapsed'. Missing localStorage key stays 'unset' so
     * route-family auto-expansion can still apply until the user picks a side.
     */
    function prksReadNavExpandedPref(key) {
        try {
            const raw = root.localStorage.getItem(key);
            if (raw == null) return 'unset';
            const trimmed = String(raw).trim();
            if (trimmed === '1' || trimmed === 'true') return 'expanded';
            if (trimmed === '0' || trimmed === 'false') return 'collapsed';
            return 'unset';
        } catch (_e) {
            return 'unset';
        }
    }

    function prksWriteNavExpandedPref(key, on) {
        try {
            root.localStorage.setItem(key, on ? '1' : '0');
        } catch (_e) {}
    }

    function prksPeopleRouteForcesOpen(route) {
        return !!(
            route &&
            (route.name === 'person' ||
                route.name === 'people-role' ||
                route.name === 'people-groups' ||
                route.name === 'person-group-detail')
        );
    }

    function prksProgressRouteForcesOpen(route) {
        return !!(route && route.name === 'progress');
    }

    function prksNavFamilyForcesOpen(which, route) {
        if (which === 'people') return prksPeopleRouteForcesOpen(route);
        if (which === 'progress') return prksProgressRouteForcesOpen(route);
        return false;
    }

    /**
     * Effective open/closed state for a family: an explicit user preference
     * always wins; only when unset does the active route family decide.
     */
    function prksNavDisclosureExpanded(which, route) {
        const spec = PRKS_NAV_DISCLOSURES[which];
        if (!spec) return false;
        const pref = prksReadNavExpandedPref(spec.prefKey);
        if (pref === 'expanded') return true;
        if (pref === 'collapsed') return false;
        return prksNavFamilyForcesOpen(which, route);
    }

    /**
     * One shell snapshot for Vue app chrome. Merges so a connectivity or
     * drawer update does not drop the Main route's active href.
     */
    function prksNoteShellChrome(patch) {
        const prev = root.__prksShellChrome && typeof root.__prksShellChrome === 'object' ? root.__prksShellChrome : {};
        const next = Object.assign({}, prev, patch || {});
        root.__prksShellChrome = next;
        if (typeof root.prksVueApplyShellChrome === 'function') root.prksVueApplyShellChrome(next);
    }

    /** Ask Vue to re-read disclosure preferences. Does not paint DOM. */
    function prksSyncNavDisclosures() {
        const prev = root.__prksShellChrome && typeof root.__prksShellChrome === 'object' ? root.__prksShellChrome : {};
        prksNoteShellChrome({
            disclosureRevision: (Number(prev.disclosureRevision) || 0) + 1,
        });
    }

    /**
     * Publish the Main route's sidebar destination. Vue owns the active
     * marker. Called only for the Main TabContext.
     */
    function prksSyncSidebarActive(route) {
        const main = typeof root.prksGetMainTabContext === 'function' ? root.prksGetMainTabContext() : null;
        const origin = prksReadOriginForRoute(route, main);
        const href = prksSidebarHrefForRoute(route, origin);
        let progressStatus = null;
        if (route && route.name === 'progress' && route.params && route.params.status) {
            progressStatus = String(route.params.status);
        }
        prksNoteShellChrome({
            route: route || null,
            activeHref: href,
            progressStatus: progressStatus,
        });
    }

    /** The boxes that can scroll a page, from the inside out. The layout decides which of them does. */
    function prksRouteScrollBoxes(ctx) {
        if (typeof document === 'undefined' || !document.querySelector) return [];
        const scope = ctx && ctx.root && typeof ctx.root.querySelector === 'function' ? ctx.root : document;
        return [
            scope.querySelector(
                '.prks-folder-library__pane:not(.is-hidden) .prks-folder-library__scroll, ' +
                    '.prks-folder-detail__main, .prks-people-library__scroll, .prks-group-library__scroll'
            ),
            ctx && ctx.root && typeof ctx.root.closest === 'function' ? ctx.root.closest('.prks-tile__body') : null,
            document.getElementById('main-content'),
        ];
    }

    function prksSetScrollTops(ctx, tops) {
        prksRouteScrollBoxes(ctx).forEach(function (box, index) {
            if (box) box.scrollTop = tops[index];
        });
    }

    /**
     * The user can type while a page loads, and can scroll the page that a refresh keeps. That wins over the
     * saved place. A list that got shorter also scrolls its box, to its end. That is not the place of the user.
     */
    function prksFollowPlace(ctx) {
        const reading = ctx.placeReading = new AbortController();
        ctx.registerCleanup(function () { reading.abort(); });
        const typed = ctx.typedFields = new WeakSet();
        ctx.root.addEventListener('input', function (event) { typed.add(event.target); }, { signal: reading.signal });
        const place = ctx.refreshed && ctx.navigation.routeStates.get(ctx.visit);
        if (!place) return;
        prksRouteScrollBoxes(ctx).forEach(function (box, index) {
            if (box) box.addEventListener('scroll', function () {
                // Tabs share the outer box.
                if (!ctx.mounted) return;
                const end = box.scrollHeight - box.clientHeight;
                if (end < place.tops[index] && box.scrollTop >= end - 1) return;
                place.tops[index] = box.scrollTop;
                place.drawn = prksWorkListsOf(ctx).reduce(function (most, list) { return Math.max(most, list.drawn()); }, place.drawn);
            }, { passive: true, signal: reading.signal });
        });
    }

    /** The filter fields of a page. The fields of the search form belong to its address. */
    function prksPageFilterFields(ctx) {
        const fields = ctx.root && ctx.root.querySelectorAll
            ? Array.from(ctx.root.querySelectorAll('input[type="search"], input[data-prks-page-filter]'))
            : [];
        return fields.filter(function (field) { return !field.closest('[role="search"]'); });
    }

    /** The chosen tab of the Folder Library, whose address does not say which list it shows. */
    function prksPageTab(ctx) {
        const tab = ctx.root && ctx.root.querySelector
            ? ctx.root.querySelector('.prks-folder-library__tabs [aria-selected="true"]')
            : null;
        return tab ? tab.dataset.tab : '';
    }

    function prksWorkListsOf(ctx) {
        const lists = typeof root.prksWorkListsIn === 'function' ? root.prksWorkListsIn(ctx.root) : [];
        return lists.filter(function (list) { return !list.el.parentElement.closest('.is-hidden'); });
    }

    /** The visit of a page: its entry in the history of the tab. The same list can have several, each with its place. */
    function prksVisitKey(ctx, hash) {
        const tabs = typeof root.prksWorkspaceSnapshot === 'function' ? root.prksWorkspaceSnapshot().tabs : [];
        const tab = tabs.find(function (item) { return item.id === ctx.tabId; });
        return (tab ? tab.historyIndex : 0) + ' ' + hash;
    }

    /** The place of the last visit before `key` to the same page, for a Back link, which makes a new visit. */
    function prksEarlierPlace(ctx, key, hash) {
        for (let index = parseInt(key, 10) - 1; index >= 0; index--) {
            const place = ctx.navigation.routeStates.get(index + ' ' + hash);
            if (place) return place;
        }
        return null;
    }

    function prksCaptureCurrentRouteState(prevRoute, ctx, options) {
        if (!prevRoute || !prksIsRecognizedRoute(prevRoute)) return;
        // A list that still loads has no place of its own yet.
        if (ctx && ctx.awaitedPlace === prevRoute.canonicalHash) return;
        const tops = prksRouteScrollBoxes(ctx).map(function (box) { return (box && Number(box.scrollTop)) || 0; });
        const key = prevRoute.canonicalHash;
        if (ctx && ctx.navigation && ctx.navigation.routeStates && typeof ctx.navigation.routeStates.set === 'function') {
            const fields = prksPageFilterFields(ctx);
            const lists = prksWorkListsOf(ctx);
            // A page that could not load is refreshed to the place the user left.
            if (options && options.refresh && !fields.length && !lists.length) return;
            ctx.navigation.routeStates.set(ctx.visit || prksVisitKey(ctx, key), {
                tops: tops,
                tab: prksPageTab(ctx),
                filters: fields.map(function (field) { return field.value; }),
                drawn: Math.max.apply(null, [0].concat(lists.map(function (list) { return list.drawn(); }))),
            });
            return;
        }
        const store = prksReadStore();
        store.states[key] = { tops: tops };
        prksTouchOrder(store, key);
        prksPruneOrphans(store);
        prksWriteStore(store);
    }

    function prksRestoreRouteState(ctx, route, generation) {
        if (ctx && typeof ctx.isCurrent === 'function' && typeof generation === 'number' && !ctx.isCurrent(generation)) return null;
        if (!route || !prksIsRecognizedRoute(route)) return null;

        // A saved offset must not override an explicit link or question jump
        // on the next animation frame. Plain project URLs still restore.
        if (route.name === 'project-detail' && route.params.destination) return null;

        const key = route.canonicalHash;
        let saved = null;
        if (ctx && ctx.navigation && ctx.navigation.routeStates && typeof ctx.navigation.routeStates.get === 'function') {
            saved = ctx.navigation.routeStates.get(ctx.visit || prksVisitKey(ctx, key));
        } else {
            const store = prksReadStore();
            saved = store.states[key];
        }
        if (ctx) ctx.awaitedPlace = '';
        if (ctx && ctx.placeReading) ctx.placeReading.abort();
        if (!saved || typeof saved !== 'object') {
            prksStartFreshList(ctx);
            return null;
        }
        const tops = saved.tops;
        if (!Array.isArray(tops) || !tops.every(Number.isFinite)) return null;
        if (!ctx || !ctx.refreshed) prksRestorePageTab(ctx, saved.tab);
        else if (prksPageTab(ctx) !== saved.tab) tops[0] = (prksRouteScrollBoxes(ctx)[0] || { scrollTop: 0 }).scrollTop;
        prksRestorePageFilters(ctx, saved.filters);
        // The opened file can have a new place in the list, after the files drawn before.
        const opened = ctx && ctx.routeArrival && ctx.routeArrival.back ? ctx.routeArrival.work : '';
        const draw = function (list) {
            list.draw(saved.drawn);
            if (opened) list.drawFile(opened);
        };
        // After Vue has applied the filter text, which starts a list at its first files.
        if (saved.drawn) {
            void Promise.resolve().then(function () {
                const lists = prksWorkListsOf(ctx);
                lists.forEach(draw);
                if (!lists.length) prksAwaitListPlace(ctx, key, generation, saved, draw);
            });
        }
        prksSetScrollTops(ctx, tops);
        if (typeof root.requestAnimationFrame === 'function') {
            root.requestAnimationFrame(function () {
                if (ctx && typeof ctx.isCurrent === 'function' && typeof generation === 'number' && !ctx.isCurrent(generation)) return;
                if (ctx && ctx.lastResolvedRoute && ctx.lastResolvedRoute.canonicalHash !== route.canonicalHash) return;
                prksSetScrollTops(ctx, tops);
            });
        }
        return { scrollTop: Math.max.apply(null, tops) };
    }

    /** The files of the page still load. Their list goes to the saved place once it is there. */
    function prksAwaitListPlace(ctx, key, generation, saved, draw) {
        if (typeof root.prksOnWorkList !== 'function' || !ctx.root || !ctx.isCurrent(generation)) return;
        ctx.awaitedPlace = key;
        root.prksOnWorkList(ctx.root, function (list) {
            if (!ctx.isCurrent(generation)) return;
            ctx.awaitedPlace = '';
            draw(list);
            root.requestAnimationFrame(function () {
                if (!ctx.isCurrent(generation)) return;
                prksRouteScrollBoxes(ctx).forEach(function (box, index) {
                    if (box && box.contains(list.el)) box.scrollTop = saved.tops[index];
                });
                prksFocusRouteArrival(ctx, generation);
            });
        });
    }

    /** One folder or person follows another in the same boxes, which keep the scroll place of the first. */
    function prksStartFreshList(ctx) {
        if (!ctx || !ctx.freshArrival) return;
        const boxes = prksRouteScrollBoxes(ctx);
        if (boxes[0] || ctx.sameKind) boxes.forEach(function (box) { if (box) box.scrollTop = 0; });
    }

    function prksRestorePageTab(ctx, tab) {
        if (!tab || prksPageTab(ctx) === tab) return;
        ctx.root.querySelector('.prks-folder-library__tabs [data-tab="' + tab + '"]')?.click();
    }

    function prksRestorePageFilters(ctx, values) {
        if (!values) return;
        prksPageFilterFields(ctx).forEach(function (field, index) {
            // A field that a refresh kept can have newer text.
            if (values[index] == null || field.value === values[index] || (ctx.typedFields && ctx.typedFields.has(field)) ||
                (ctx.keptFilters && ctx.keptFilters.has(field))) return;
            field.value = values[index];
            field.dispatchEvent(new Event('input', { bubbles: true }));
            // A filter that waits for the end of typing applies at once, so that the page has its height again.
            field.dispatchEvent(new Event('prks-filter-restored'));
        });
    }

    /** A page without its search, filter and tab state. Each Progress state is a page of its own. */
    function prksRoutePage(route) {
        const hash = route.canonicalHash || '';
        return route.name === 'progress' ? hash : hash.split('?')[0];
    }

    /**
     * Notes where the user was when a page starts to replace another in a pane,
     * so that the focus can follow once the page is ready.
     */
    function prksNoteRouteArrival(ctx, prevRoute, route, options) {
        ctx.routeArrival = null;
        ctx.freshArrival = false;
        ctx.sameKind = !!prevRoute && prevRoute.name === route.name;
        ctx.visit = prksVisitKey(ctx, route.canonicalHash);
        const opts = options || {};
        // A refresh keeps the page, and the user can choose another tab while it runs.
        ctx.refreshed = !!prevRoute && prevRoute.canonicalHash === route.canonicalHash && !opts.workspaceSwitch;
        ctx.keptFilters = ctx.refreshed ? new WeakSet(prksPageFilterFields(ctx)) : null;
        if (opts.internalRefresh || opts.workspaceSwitch) return;
        const backLink = ctx.backLinkTarget === route.canonicalHash;
        const back = !!opts.fromPopstate || backLink;
        const earlier = backLink && prksEarlierPlace(ctx, ctx.visit, route.canonicalHash);
        if (earlier) ctx.navigation.routeStates.set(ctx.visit, earlier);
        ctx.backLinkTarget = null;
        // Only going back returns to the place in a list. Another way to it starts at the top.
        if (!back && (!prevRoute || prevRoute.canonicalHash !== route.canonicalHash)) {
            ctx.navigation.routeStates.delete(ctx.visit);
            ctx.freshArrival = !prevRoute || prksRoutePage(prevRoute) !== prksRoutePage(route);
        }
        if (!prevRoute) return;
        const from = prksRoutePage(prevRoute);
        const focused = document.activeElement;
        const samePage = from === prksRoutePage(route);
        if (!ctx.openedLinks) ctx.openedLinks = new Map();
        if (!back && focused && ctx.root && ctx.root.contains(focused)) ctx.openedLinks.set(from, prksLinkPlace(focused));
        ctx.routeArrival = {
            from: from,
            work: prevRoute.name === 'work' ? prevRoute.params.workId : '',
            opened: ctx.openedLinks.get(prksRoutePage(route)),
            back: back,
            focused: focused,
            samePage: samePage,
            control: samePage && focused && ctx.root && ctx.root.contains(focused) ? focused.id : '',
        };
    }

    /** Tells the lists of a page apart: the folder tree and the subfolders beside it link to the same folder. */
    function prksLinkPlace(link) {
        const list = link.closest('ul, ol, nav, aside, section, [role="tree"], [role="list"]');
        return (list ? list.className : '') + ' > ' + link.className;
    }

    function prksArrivalLink(el, from, opened) {
        const links = el.querySelectorAll('a[href], button[data-prks-route]');
        let first = null;
        for (let i = 0; i < links.length; i++) {
            const link = links[i];
            const target = link.getAttribute('href') || link.getAttribute('data-prks-route') || '';
            if (target.split('?')[0] !== from.split('?')[0]) continue;
            if (link.classList.contains('prks-nav-back') || !link.getClientRects().length) continue;
            if (prksLinkPlace(link) === opened) return link;
            first = first || link;
        }
        return first;
    }

    /**
     * Moves the focus to the title of a page that just opened, or after going
     * back to the link that had been opened. A page that only changed its search
     * or filter gives the focus back to the control that did it. The focus stays
     * where it is when the user or the page itself moved it in the meantime.
     */
    function prksFocusRouteArrival(ctx, generation) {
        const arrival = ctx.routeArrival;
        ctx.routeArrival = null;
        if (!arrival || !ctx.root || typeof root.requestAnimationFrame !== 'function') return;
        root.requestAnimationFrame(function () {
            if (!ctx.isCurrent(generation) || !ctx.root.isConnected) return;
            if (typeof root.prksGetFocusedTabContext === 'function' && root.prksGetFocusedTabContext() !== ctx) return;
            if (typeof root.prksAnyModalOpen === 'function' && root.prksAnyModalOpen()) return;
            const active = document.activeElement;
            if (active && active !== document.body && active !== arrival.focused) return;
            if (arrival.samePage) {
                const control = arrival.control ? document.getElementById(arrival.control) : null;
                // On a touch screen the focus would open the keyboard over the results.
                const touch = root.matchMedia && root.matchMedia('(pointer: coarse)').matches;
                if (control && ctx.root.contains(control) && !touch) control.focus({ preventScroll: true });
                return;
            }
            const link = arrival.back ? prksArrivalLink(ctx.root, arrival.from, arrival.opened) : null;
            if (link) {
                link.focus({ preventScroll: true });
                // The place is restored, but a list such as Recent can have the link at another place now.
                if (!prksInView(ctx, link)) link.scrollIntoView({ block: 'nearest' });
                return;
            }
            const heading = ctx.root.querySelector('h1');
            if (!heading) return;
            if (!heading.hasAttribute('tabindex')) {
                heading.setAttribute('tabindex', '-1');
                heading.addEventListener('blur', function () { heading.removeAttribute('tabindex'); }, { once: true });
            }
            heading.focus({ preventScroll: true });
            // The link comes with the files of the list. The heading has the focus until then.
            if (arrival.back && ctx.awaitedPlace) {
                arrival.focused = heading;
                ctx.routeArrival = arrival;
            }
        });
    }

    function prksInView(ctx, el) {
        const rect = el.getBoundingClientRect();
        return prksRouteScrollBoxes(ctx).every(function (box) {
            if (!box || !box.contains(el)) return true;
            const view = box.getBoundingClientRect();
            return rect.bottom > view.top && rect.top < view.bottom;
        });
    }

    function prksValidateOriginRecord(raw) {
        if (!raw || typeof raw !== 'object') return null;
        const parsed = prksParseRoute(raw.hash);
        if (!prksIsRecognizedRoute(parsed)) return null;
        if (parsed.canonicalHash.charAt(0) !== '#' || parsed.canonicalHash.charAt(1) !== '/') return null;
        // An empty label is the route's own: it resolves when the Back link renders, in the language then active.
        const label = String(typeof raw.label === 'string' ? raw.label : '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return { hash: parsed.canonicalHash, name: parsed.name, label: label };
    }

    function prksRememberOrigin(destRoute, fromRoute, ctx) {
        if (!destRoute || !destRoute.detail || !fromRoute) return;
        if (!prksIsRecognizedRoute(fromRoute)) return;
        if (fromRoute.canonicalHash === destRoute.canonicalHash) return;
        const rec = prksValidateOriginRecord({
            hash: fromRoute.canonicalHash,
            name: fromRoute.name,
            label: prksRecordBackLabel(fromRoute, ctx),
        });
        if (!rec) return;
        const key = destRoute.canonicalHash;
        if (ctx && ctx.navigation && ctx.navigation.origins && typeof ctx.navigation.origins.set === 'function') {
            ctx.navigation.origins.set(key, rec);
            // Preserve roughly-bounded memory like session fallback.
            if (typeof PRKS_ROUTE_STATE_LIMIT === 'number' && ctx.navigation.origins.size > PRKS_ROUTE_STATE_LIMIT) {
                const over = ctx.navigation.origins.size - PRKS_ROUTE_STATE_LIMIT;
                const keys = Array.from(ctx.navigation.origins.keys());
                for (let i = 0; i < over; i++) ctx.navigation.origins.delete(keys[i]);
            }
            return;
        }
        const store = prksReadStore();
        store.origins[key] = rec;
        prksTouchOrder(store, key);
        prksPruneOrphans(store);
        prksWriteStore(store);
    }

    function prksReadOriginForRoute(route, ctx) {
        if (!route || !route.detail) return null;
        const key = route.canonicalHash;
        if (ctx && ctx.navigation && ctx.navigation.origins && typeof ctx.navigation.origins.get === 'function') {
            const rec = ctx.navigation.origins.get(key);
            return rec && typeof rec === 'object' ? prksValidateOriginRecord(rec) : null;
        }
        const store = prksReadStore();
        return prksValidateOriginRecord(store.origins[key]);
    }

    function prksResolveBackTarget(ctx, route) {
        const fallbackHash = prksMeta(route).fallbackBack || PRKS_HOME_HASH;
        const fallbackRoute = prksParseRoute(fallbackHash);
        const origin = prksReadOriginForRoute(route, ctx);
        if (origin) {
            const parsed = prksParseRoute(origin.hash);
            if (prksIsRecognizedRoute(parsed) && parsed.canonicalHash !== (route && route.canonicalHash)) {
                return {
                    hash: parsed.canonicalHash,
                    label: origin.label || prksBackLabelForRoute(parsed),
                };
            }
        }
        return {
            hash: fallbackRoute.canonicalHash || PRKS_HOME_HASH,
            label: prksBackLabelForRoute(fallbackRoute),
        };
    }

    function prksContextualBackParts(ctx, route) {
        if (!route || !route.detail) return null;
        const dest = prksResolveBackTarget(ctx, route);
        if (!dest || !dest.hash) return null;
        const label = String(dest.label || '').replace(/\s+/g, ' ').trim() || T('common.action.back');
        return { href: dest.hash, label: label, aria: T('routes.backTo', { name: label }) };
    }

    function prksContextualBackHtml(ctx, route) {
        const parts = prksContextualBackParts(ctx, route);
        if (!parts) return '';
        return (
            '<a class="prks-nav-back" href="' +
            prksEscapeNavText(parts.href) +
            '" aria-label="' +
            prksEscapeNavText(parts.aria) +
            '" title="' +
            prksEscapeNavText(parts.aria) +
            '">' +
            '<span class="prks-nav-back__icon" aria-hidden="true">' +
            (typeof root.prksIcon === 'function' ? root.prksIcon('arrow-left', { size: 'nav' }) : '←') +
            '</span>' +
            '<span class="prks-nav-back__label">' +
            prksEscapeNavText(parts.label) +
            '</span></a>'
        );
    }

    const prksBackLinkOwners = new WeakMap();

    /** The next page of this pane is a return when it is the target of its Back link. */
    function prksNoteBackLink(link, hash) {
        const owner = prksBackLinkOwners.get(link);
        if (owner) owner.ctx.backLinkTarget = hash;
    }

    function prksRefreshContextualBackLabels() {
        if (typeof document === 'undefined' || !document.querySelectorAll) return;
        const links = document.querySelectorAll('.prks-nav-back');
        for (let i = 0; i < links.length; i++) {
            const owner = prksBackLinkOwners.get(links[i]);
            if (!owner) continue;
            const parts = prksContextualBackParts(owner.ctx, owner.route);
            if (!parts || parts.href !== links[i].getAttribute('href')) continue;
            links[i].setAttribute('aria-label', parts.aria);
            links[i].setAttribute('title', parts.aria);
            const text = links[i].querySelector('.prks-nav-back__label');
            if (text) text.textContent = parts.label;
        }
    }

    if (root.prksI18n && typeof document !== 'undefined') {
        root.prksI18n.subscribe(prksRefreshContextualBackLabels);
    }

    function prksIsPdfWorkWithoutHeader(container) {
        if (!container || !container.querySelector) return false;
        return !!(container.querySelector('.work-detail') && !container.querySelector('.page-header--work'));
    }

    /** Names the Work beside Back. The stylesheet shows it where the PDF toolbar has no room for it. */
    function prksNameWorkBackRow(el, title) {
        const row = el.querySelector('.prks-nav-back-row--work');
        if (!row) return;
        let name = row.querySelector('.prks-nav-back-row__title');
        if (!name) {
            name = document.createElement('span');
            name.className = 'prks-nav-back-row__title';
            row.appendChild(name);
        }
        name.textContent = title;
        name.title = title;
    }

    function prksMountContextualBack(ctx, route, generation, container) {
        if (ctx && typeof ctx.isCurrent === 'function' && typeof generation === 'number' && !ctx.isCurrent(generation)) return;
        const el = container || (ctx && ctx.root ? ctx.root : null);
        if (!el || !el.querySelector) return;
        if (!route || !route.detail) return;
        if (el.querySelector('.prks-nav-back')) return;
        const html = prksContextualBackHtml(ctx, route);
        if (!html) return;
        const header = el.querySelector('.page-header');
        if (prksIsPdfWorkWithoutHeader(el)) {
            const detail = el.querySelector('.work-detail');
            if (!detail) return;
            detail.insertAdjacentHTML('afterbegin', '<div class="prks-nav-back-row prks-nav-back-row--work">' + html + '</div>');
        } else if (header) {
            header.insertAdjacentHTML('afterbegin', html);
        } else {
            el.insertAdjacentHTML('afterbegin', '<div class="prks-nav-back-row">' + html + '</div>');
        }
        const link = el.querySelector('.prks-nav-back');
        if (link) prksBackLinkOwners.set(link, { ctx: ctx, route: route });
        if (typeof root.prksRefreshIcons === 'function') root.prksRefreshIcons();
    }

    function prksResolvedRouteTitle(route, options) {
        const opts = options || {};
        if (opts.notFound) {
            return String(opts.notFoundTitle || T('routes.unknown.notFound'));
        }
        if (route && route.name === 'unknown') {
            return T('routes.unknown.title');
        }
        if (route && route.name === 'search') {
            return T('routes.search.title');
        }
        const entity = opts.entityTitle != null ? String(opts.entityTitle).trim() : '';
        if (entity) return entity;
        const meta = prksMeta(route);
        return meta.title || 'PRKS';
    }

    function prksDocumentTitleText(route, options) {
        const base = prksResolvedRouteTitle(route, options);
        if (base === 'PRKS') return 'PRKS';
        return base + PRKS_TITLE_SUFFIX;
    }

    let prksMainTitleArgs = null;

    function prksSetResolvedDocumentTitle(ctx, route, options) {
        const isMain =
            typeof root.prksIsMainTabContext === 'function' ? root.prksIsMainTabContext(ctx) : !!ctx;
        if (!isMain) return;
        if (typeof document === 'undefined') return;
        prksMainTitleArgs = [route, options];
        document.title = prksDocumentTitleText(route, options);
    }

    // A language change repaints `<title>` from its catalog key, so the Main route title is set again after it.
    if (root.prksI18n && typeof document !== 'undefined') {
        root.prksI18n.subscribe(function () {
            if (prksMainTitleArgs) document.title = prksDocumentTitleText(prksMainTitleArgs[0], prksMainTitleArgs[1]);
        });
    }

    /**
     * A read gave a record's title while its tabs stay open: every tab on its
     * route and, when Main shows it, the document take `title`. `gone` names
     * a record that is not there: `title` is then the message its page shows.
     */
    function prksRetitleRecordRoute(hash, title, gone) {
        const text = String(title == null ? '' : title).trim();
        const route = prksParseRoute(hash);
        if (!text || !route) return;
        const canonical = route.canonicalHash || route.hash;
        if (typeof root.prksWorkspaceRetitleRecord === 'function') root.prksWorkspaceRetitleRecord(canonical, text);
        if (!prksMainTitleArgs || typeof document === 'undefined') return;
        const shown = prksMainTitleArgs[0];
        if (!shown || (shown.canonicalHash || shown.hash) !== canonical) return;
        const options = Object.assign({}, prksMainTitleArgs[1]);
        delete options.notFound;
        delete options.notFoundTitle;
        delete options.entityTitle;
        if (gone) {
            options.notFound = true;
            options.notFoundTitle = text;
        } else {
            options.entityTitle = text;
        }
        prksMainTitleArgs = [shown, options];
        document.title = prksDocumentTitleText(shown, options);
    }

    const prksProjectTitleReads = Object.create(null);

    /** The route of each tab, parked tabs too, that shows one of `projectIds`: once per hash. */
    function prksProjectTabRoutes(projectIds) {
        if (typeof root.prksWorkspaceSnapshot !== 'function') return [];
        const seen = Object.create(null);
        return ((root.prksWorkspaceSnapshot() || {}).tabs || []).map(function (tab) {
            const route = prksParseRoute(tab.route);
            if (!route || route.name !== 'project-detail' || projectIds.indexOf(route.params.projectId) === -1) return null;
            const hash = route.canonicalHash || route.hash;
            if (seen[hash]) return null;
            seen[hash] = true;
            return { hash: hash, projectId: route.params.projectId };
        }).filter(Boolean);
    }

    /** Names the tabs of one Research Project by a title a read gave; null is a Project that is gone. */
    function prksNameProjectTabs(projectId, title) {
        prksProjectTabRoutes([projectId]).forEach(function (tab) {
            // A title read that is still out is older than this one.
            prksProjectTitleReads[tab.hash] = (prksProjectTitleReads[tab.hash] || 0) + 1;
            if (title === null) prksRetitleRecordRoute(tab.hash, T('projects.detail.notFound'), true);
            else prksRetitleRecordRoute(tab.hash, title, false);
        });
    }

    /**
     * Reads the title of each changed Research Project a tab shows, parked
     * tabs too, and names its tabs by it. A Project no tab shows is not read.
     */
    function prksRefreshProjectTitles(projectIds) {
        if (typeof root.prksReadProjectTitle !== 'function' || !Array.isArray(projectIds)) return;
        prksProjectTabRoutes(projectIds).forEach(function (tab) {
            const hash = tab.hash;
            const read = (prksProjectTitleReads[hash] || 0) + 1;
            prksProjectTitleReads[hash] = read;
            let pending = null;
            try {
                pending = root.prksReadProjectTitle(tab.projectId);
            } catch (_e) {
                return;
            }
            if (!pending || typeof pending.then !== 'function') return;
            pending.then(
                function (title) {
                    if (prksProjectTitleReads[hash] !== read) return;
                    if (title === null) prksRetitleRecordRoute(hash, T('projects.detail.notFound'), true);
                    else prksRetitleRecordRoute(hash, title, false);
                },
                // No answer: the tabs keep the title they have.
                function () {}
            );
        });
    }

    let prksProjectTitlesWatched = false;

    /** Follows Research Project changes for the life of the workspace. A parked tab has no page that could. */
    function prksWatchProjectTitles() {
        const records = root.prksProjectRecords;
        if (prksProjectTitlesWatched || !records || typeof records.onChange !== 'function') return;
        prksProjectTitlesWatched = true;
        records.onChange(prksRefreshProjectTitles);
        if (typeof records.onTitle === 'function') records.onTitle(prksNameProjectTabs);
    }

    /** The route's own title for `hash`, in the active language. */
    function prksRouteTitle(hash) {
        return prksResolvedRouteTitle(prksParseRoute(hash), {});
    }

    function prksRouteLoadingTitle(hash) {
        const route = prksParseRoute(hash);
        return prksMeta(route).loadingTitle || T('routes.unknown.loading');
    }

    function prksRouteTabIcon(hash) {
        const route = prksParseRoute(hash);
        return prksMeta(route).tabIcon || 'file-text';
    }

    const PRKS_TILE_ROUTE_NAMES = {
        work: true,
        person: true,
        'concept-detail': true,
        'position-detail': true,
        'argument-detail': true,
        'playlist-detail': true,
        'folder-detail': true,
    };

    function prksRouteSupportsTile(hashOrRoute) {
        let route = hashOrRoute;
        if (route == null || typeof route === 'string') route = prksParseRoute(route);
        if (!route || !route.name) return false;
        return !!PRKS_TILE_ROUTE_NAMES[route.name];
    }

    function prksPublishMainShell(ctx, options) {
        if (!ctx) return;
        const route = ctx.lastResolvedRoute || ctx.route;
        if (!route) return;
        const opts = options && typeof options === 'object' ? Object.assign({}, options) : {};
        if (!opts.entityTitle && ctx.tabId && typeof root.prksWorkspaceSnapshot === 'function') {
            const snap = root.prksWorkspaceSnapshot();
            if (snap && Array.isArray(snap.tabs)) {
                for (let i = 0; i < snap.tabs.length; i++) {
                    if (snap.tabs[i].id === ctx.tabId && snap.tabs[i].title && !snap.tabs[i].titleBuiltIn) {
                        opts.entityTitle = snap.tabs[i].title;
                        break;
                    }
                }
            }
        }
        prksSetResolvedDocumentTitle(ctx, route, opts);
        if (typeof prksSyncSidebarActive === 'function') prksSyncSidebarActive(route);
        if (typeof prksSyncNavDisclosures === 'function') prksSyncNavDisclosures(route);
    }

    function prksPublishRouteSidebar(ctx, data, generation) {
        if (!ctx || typeof ctx.isCurrent !== 'function') return false;
        if (!ctx.isCurrent(generation)) return false;
        ctx.routeSidebar = data && typeof data === 'object' ? data : {};
        return true;
    }

    function prksNavigate(hash, options) {
        if (typeof root.prksWorkspaceNavigate === 'function' && root.__prksWorkspaceReady) {
            return root.prksWorkspaceNavigate(hash, options);
        }
        const route = prksParseRoute(hash);
        const target = route.canonicalHash || PRKS_HOME_HASH;
        if (!target || target.charAt(0) !== '#' || target.charAt(1) !== '/') return;
        const replace = !!(options && options.replace);
        const current = prksCurrentLocationHash();
        const currentCanon = prksParseRoute(current).canonicalHash;
        if (typeof root.location === 'undefined') return;
        if (replace) {
            try {
                const url = new URL(root.location.href);
                url.hash = target;
                root.history.replaceState(null, '', url.href);
            } catch (_e) {
                root.location.hash = target;
            }
            if (typeof root.handleRoute === 'function') void root.handleRoute();
            return;
        }
        if (current === target || currentCanon === target) {
            if (current !== target) {
                try {
                    const url = new URL(root.location.href);
                    url.hash = target;
                    root.history.replaceState(null, '', url.href);
                } catch (_e) {
                    root.location.hash = target;
                }
            }
            if (typeof root.handleRoute === 'function') void root.handleRoute();
            return;
        }
        root.location.hash = target;
    }

    function prksRenderRouteError(contentDiv, ctx, failedHash, generation) {
        if (!contentDiv) return;
        contentDiv.innerHTML =
            '<div class="prks-page-header page-header"><h1 class="prks-page-title">' +
            prksEscapeNavText(T('routes.unknown.loadFailedTitle')) + '</h1></div>' +
            '<p class="prks-inline-message">' + prksEscapeNavText(T('routes.unknown.loadFailed')) + '</p>' +
            '<p><button type="button" class="prks-btn prks-btn--primary" id="prks-route-retry">' +
            prksEscapeNavText(T('common.action.retry')) + '</button></p>';
        contentDiv.removeAttribute('aria-busy');
        const btn = contentDiv.querySelector('#prks-route-retry');
        if (btn) {
            btn.onclick = function () {
                if (
                    ctx &&
                    typeof ctx.isCurrent === 'function' &&
                    typeof generation === 'number' &&
                    !ctx.isCurrent(generation)
                ) {
                    return;
                }
                const retryHash = failedHash || (ctx && ctx.route && (ctx.route.canonicalHash || ctx.route.hash));
                if (!retryHash) return;
                prksNavigate(retryHash, { replace: true, tabId: ctx && ctx.tabId });
            };
        }
    }

    function prksFinishRouteRender(ctx, route, generation, contentDiv, options) {
        if (!ctx || typeof ctx.isCurrent !== 'function') return false;
        if (!ctx.isCurrent(generation)) return false;

        const opts = options || {};
        ctx.lastResolvedRoute = route || null;
        if (typeof root.prksRefreshFocusedRightPanelVisibility === 'function') {
            root.prksRefreshFocusedRightPanelVisibility();
        }

        const restored = prksRestoreRouteState(ctx, route, generation);
        prksMountContextualBack(ctx, route, generation, contentDiv);
        prksFocusRouteArrival(ctx, generation);

        const cd = contentDiv || (ctx && ctx.root ? ctx.root : null);
        const resolvedTitle = prksResolvedRouteTitle(route, opts);
        if (cd && cd.querySelector) prksNameWorkBackRow(cd, resolvedTitle);
        if (cd && cd.removeAttribute) cd.removeAttribute('aria-busy');
        if (ctx.root && ctx.root.removeAttribute) ctx.root.removeAttribute('aria-busy');
        if (typeof root.prksSetFolderPendingOwnerInert === 'function') {
            root.prksSetFolderPendingOwnerInert(ctx, cd, false);
        }

        const builtInTitle = !opts.notFound && !(opts.entityTitle != null && String(opts.entityTitle).trim());
        const routeHash = route ? route.canonicalHash || route.hash : '';
        if (typeof root.prksWorkspaceSetResolvedTitleForTab === 'function') {
            root.prksWorkspaceSetResolvedTitleForTab(ctx.tabId, routeHash, resolvedTitle, generation, builtInTitle);
        } else if (typeof root.prksWorkspaceSetResolvedTitle === 'function') {
            root.prksWorkspaceSetResolvedTitle(routeHash, resolvedTitle, generation, builtInTitle);
        }

        if (typeof root.prksIsMainTabContext === 'function' && root.prksIsMainTabContext(ctx)) {
            prksSetResolvedDocumentTitle(ctx, route, opts);
            if (typeof prksSyncSidebarActive === 'function') prksSyncSidebarActive(route);
            if (typeof prksSyncNavDisclosures === 'function') prksSyncNavDisclosures(route);
        }

        const skipAnim =
            !!(opts && opts.skipPageEnter) ||
            (restored && Number(restored.scrollTop) > 8);
        if (!skipAnim && typeof root.prksPlayPageEnterAnimation === 'function' && cd) {
            root.prksPlayPageEnterAnimation(cd);
        }
        return true;
    }

    const api = {
        PRKS_HOME_HASH: PRKS_HOME_HASH,
        PRKS_ROUTE_META: PRKS_ROUTE_META,
        PRKS_ROUTE_STATES_KEY: PRKS_ROUTE_STATES_KEY,
        PRKS_PROGRESS_STATUS_VALUES: PRKS_PROGRESS_STATUS_VALUES,
        PRKS_PEOPLE_ROLES: PRKS_PEOPLE_ROLES,
        prksRoleLabel: prksRouteModel.roleLabel,
        prksWorkStatusLabel: prksRouteModel.workStatusLabel,
        prksParseRoute: prksParseRoute,
        prksGraphFocusHash: prksGraphFocusHash,
        prksParseGraphFocus: prksParseGraphFocus,
        prksCurrentCanonicalHash: prksCurrentCanonicalHash,
        prksNavigate: prksNavigate,
        prksSyncSidebarActive: prksSyncSidebarActive,
        prksSyncNavDisclosures: prksSyncNavDisclosures,
        prksNoteShellChrome: prksNoteShellChrome,
        prksReadNavExpandedPref: prksReadNavExpandedPref,
        prksWriteNavExpandedPref: prksWriteNavExpandedPref,
        prksNavDisclosureExpanded: prksNavDisclosureExpanded,
        prksNavFamilyForcesOpen: prksNavFamilyForcesOpen,
        PRKS_NAV_DISCLOSURES: PRKS_NAV_DISCLOSURES,
        prksCaptureCurrentRouteState: prksCaptureCurrentRouteState,
        prksRestoreRouteState: prksRestoreRouteState,
        prksNoteRouteArrival: prksNoteRouteArrival,
        prksFollowPlace: prksFollowPlace,
        prksNoteBackLink: prksNoteBackLink,
        prksRememberOrigin: prksRememberOrigin,
        prksReadOriginForRoute: prksReadOriginForRoute,
        prksResolveBackTarget: prksResolveBackTarget,
        prksContextualBackHtml: prksContextualBackHtml,
        prksMountContextualBack: prksMountContextualBack,
        prksSetResolvedDocumentTitle: prksSetResolvedDocumentTitle,
        prksResolvedRouteTitle: prksResolvedRouteTitle,
        prksDocumentTitleText: prksDocumentTitleText,
        prksRouteLoadingTitle: prksRouteLoadingTitle,
        prksRouteTitle: prksRouteTitle,
        prksDefaultRouteLabelKind: prksDefaultRouteLabelKind,
        prksEnglishRouteTitle: prksEnglishRouteTitle,
        prksRouteTabIcon: prksRouteTabIcon,
        prksRouteSupportsTile: prksRouteSupportsTile,
        prksRetitleRecordRoute: prksRetitleRecordRoute,
        prksNameWorkBackRow: prksNameWorkBackRow,
        prksRefreshProjectTitles: prksRefreshProjectTitles,
        prksWatchProjectTitles: prksWatchProjectTitles,
        prksPublishMainShell: prksPublishMainShell,
        prksPublishRouteSidebar: prksPublishRouteSidebar,
        prksIsRouteGenCurrent: prksIsRouteGenCurrent,
        prksFinishRouteRender: prksFinishRouteRender,
        prksRenderRouteError: prksRenderRouteError,
        prksSidebarHrefForRoute: prksSidebarHrefForRoute,
        prksIsRecognizedRoute: prksIsRecognizedRoute,
        prksValidateOriginRecord: prksValidateOriginRecord,
        /** The tab's names that hold routes it visited (search text included): an account's removal clears them. */
        prksNavigationStoredNames: function () {
            return { keys: [PRKS_ROUTE_STATES_KEY] };
        },
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
