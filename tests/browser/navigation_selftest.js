/**
 * Navigation self-tests. Load after frontend/js/navigation.js.
 * Browser fixture and Node both call prksRunNavigationSelfTests().
 */
(function (root) {
    'use strict';

    function prksRunNavigationSelfTests() {
        const rows = [];
        let passed = 0;
        let failed = 0;

        function record(name, ok, detail) {
            rows.push({ name: name, ok: !!ok, detail: detail || '' });
            if (ok) passed += 1;
            else failed += 1;
        }

        function assertEq(name, got, want) {
            const ok = got === want;
            record(name, ok, ok ? '' : 'got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
        }

        function assert(name, cond, detail) {
            record(name, !!cond, detail);
        }

        const parse = root.prksParseRoute;
        if (typeof parse !== 'function') {
            record('prksParseRoute exists', false, 'missing');
            return { passed: passed, failed: failed + 1, rows: rows };
        }

        assertEq('#/folders name', parse('#/folders').name, 'folders');
        assertEq('#/folders/F-1 name', parse('#/folders/F-1').name, 'folder-detail');
        assertEq('#/folders/F-1 id', parse('#/folders/F-1').params.folderId, 'F-1');
        assertEq('#/works/W-1 name', parse('#/works/W-1').name, 'work');
        assertEq('#/works/W-1 id', parse('#/works/W-1').params.workId, 'W-1');
        assertEq('#/people/P-1 name', parse('#/people/P-1').name, 'person');
        assertEq('#/people/P-1 id', parse('#/people/P-1').params.personId, 'P-1');
        assertEq('#/people/role/Author name', parse('#/people/role/Author').name, 'people-role');
        assertEq('#/people/role/Author role', parse('#/people/role/Author').params.role, 'Author');
        assertEq('#/people/groups name', parse('#/people/groups').name, 'people-groups');
        assertEq('#/people/groups/PG-1 name', parse('#/people/groups/PG-1').name, 'person-group-detail');
        assertEq('#/people/groups/PG-1 id', parse('#/people/groups/PG-1').params.groupId, 'PG-1');
        assertEq('#/progress?status=In%20Progress name', parse('#/progress?status=In%20Progress').name, 'progress');
        assertEq('#/progress?status=In%20Progress status', parse('#/progress?status=In%20Progress').params.status, 'In Progress');
        assertEq('#/search?q=a&tag=b name', parse('#/search?q=a&tag=b').name, 'search');
        assertEq('#/search?q=a&tag=b q', parse('#/search?q=a&tag=b').params.q, 'a');
        assertEq('#/search?q=a&tag=b tag', parse('#/search?q=a&tag=b').params.tag, 'b');
        assertEq('#/recent name', parse('#/recent').name, 'recent');
        assertEq('#/concepts name', parse('#/concepts').name, 'concepts');
        assertEq('#/concepts/C-1 name', parse('#/concepts/C-1').name, 'concept-detail');
        assertEq('#/concepts/C-1 id', parse('#/concepts/C-1').params.conceptId, 'C-1');
        assertEq('#/positions name', parse('#/positions').name, 'positions');
        assertEq('#/positions/P-1 name', parse('#/positions/P-1').name, 'position-detail');
        assertEq('#/arguments name', parse('#/arguments').name, 'arguments');
        assertEq('#/arguments?kind=stance name', parse('#/arguments?kind=stance').name, 'arguments');
        assertEq('#/arguments?kind=stance kind', parse('#/arguments?kind=stance').params.kind, 'stance');
        assertEq('#/arguments/A-1 name', parse('#/arguments/A-1').name, 'argument-detail');
        assert('concept is detail', parse('#/concepts/C-1').detail === true);
        assert('arguments index not detail', parse('#/arguments').detail !== true);
        assertEq('#/views/SV-1 name', parse('#/views/SV-1').name, 'saved-view-detail');
        assertEq('#/views/SV-1 id', parse('#/views/SV-1').params.viewId, 'SV-1');
        assertEq('#/views/ missing id', parse('#/views/').name, 'unknown');
        assert('saved view is detail', parse('#/views/SV-1').detail === true);
        assertEq('#/types name', parse('#/types').name, 'types');
        assertEq('#/types/article name', parse('#/types/article').name, 'type-detail');
        assertEq('#/playlists name', parse('#/playlists').name, 'playlists');
        assertEq('#/playlists/PL-1 name', parse('#/playlists/PL-1').name, 'playlist-detail');
        assertEq('#/graph name', parse('#/graph').name, 'research-graph');
        assertEq('#/graph canonical', parse('#/graph').canonicalHash, '#/graph');
        assertEq('#/graph?focus=concept:C-1 name', parse('#/graph?focus=concept:C-1').name, 'research-graph');
        assertEq('#/graph?focus=concept:C-1 focus', parse('#/graph?focus=concept:C-1').params.focus, 'concept:C-1');
        assertEq('#/graph?focus=person:P-123 name', parse('#/graph?focus=person:P-123').name, 'research-graph');
        assertEq('#/graph?focus=person:P-123 focus', parse('#/graph?focus=person:P-123').params.focus, 'person:P-123');
        assert(
            'graph focus preserved in canonical',
            parse('#/graph?focus=concept:C-1').canonicalHash.indexOf('focus=') >= 0
        );
        assertEq('unknown graph focus ignored', parse('#/graph?focus=nope').params.focus, '');
        assertEq('unknown graph focus canonical', parse('#/graph?focus=nope').canonicalHash, '#/graph');
        assertEq('bare id focus ignored', parse('#/graph?focus=C-1').params.focus, '');
        assertEq('#/future-feature name', parse('#/future-feature').name, 'unknown');
        assertEq('malformed percent encoding', parse('#/works/%').name, 'unknown');
        assertEq('javascript hash', parse('javascript:alert(1)').name, 'unknown');
        assertEq('missing work id', parse('#/works/').name, 'unknown');
        assertEq('people/groups not person', parse('#/people/groups/PG-1').name, 'person-group-detail');
        assert('work is detail', parse('#/works/W-1').detail === true);
        assert('folders not detail', parse('#/folders').detail !== true);
        assertEq('progress missing status canonicalize', parse('#/progress').canonicalize, true);
        assertEq('progress default canonical', parse('#/progress').canonicalHash, '#/progress?status=Not%20Started');

        const href = root.prksSidebarHrefForRoute;
        if (typeof href === 'function') {
            assertEq('folder detail nav', href(parse('#/folders/F-1')), '#/folders');
            assertEq('concept detail nav', href(parse('#/concepts/C-1')), '#/concepts');
            assertEq('argument detail nav', href(parse('#/arguments/A-1')), '#/arguments');
            assertEq('position detail nav', href(parse('#/positions/P-1')), '#/positions');
            assertEq('saved view detail nav', href(parse('#/views/SV-1')), '#/views');
            assertEq('playlist detail nav', href(parse('#/playlists/PL-1')), '#/playlists');
            assertEq('type detail nav', href(parse('#/types/article')), '#/types');
            assertEq('person nav', href(parse('#/people/P-1')), '#/people');
            assertEq('group detail nav', href(parse('#/people/groups/PG-1')), '#/people/groups');
            assertEq('author role nav', href(parse('#/people/role/Author')), '#/people/role/Author');
            assertEq('paused progress nav', href(parse('#/progress?status=Paused')), '#/progress?status=Paused');
            assertEq('graph nav', href(parse('#/graph')), '#/graph');
            assertEq('graph focus nav', href(parse('#/graph?focus=concept:C-1')), '#/graph');
            assertEq('search nav none', href(parse('#/search?q=secret')), null);
            assertEq('work with no known origin marks none', href(parse('#/works/W-1')), null);
            assertEq(
                'work from search nav none',
                href(parse('#/works/W-1'), parse('#/search?q=test')),
                null
            );
            assertEq(
                'work from recent nav',
                href(parse('#/works/W-1'), parse('#/recent')),
                '#/recent'
            );
            for (const [from, expected] of [
                ['#/types/article', '#/types'],
                ['#/folders/F-1', '#/folders'],
                ['#/progress?status=Paused', '#/progress?status=Paused'],
                ['#/people/P-1', '#/people'],
                ['#/works/W-2', null],
            ]) {
                const origins = new Map([['#/works/W-1', { hash: from, name: parse(from).name, label: '' }]]);
                const ctx = { navigation: { origins } };
                assertEq('work from ' + from, href(parse('#/works/W-1'), root.prksReadOriginForRoute(parse('#/works/W-1'), ctx)), expected);
            }
        }

        if (typeof root.prksDocumentTitleText === 'function') {
            assertEq(
                'folders title',
                root.prksDocumentTitleText(parse('#/folders'), {}),
                'Folders — PRKS'
            );
            assertEq(
                'work entity title',
                root.prksDocumentTitleText(parse('#/works/W-1'), { entityTitle: 'Retorika' }),
                'Retorika — PRKS'
            );
            assertEq(
                'person entity title',
                root.prksDocumentTitleText(parse('#/people/P-1'), { entityTitle: 'Theodor Adorno' }),
                'Theodor Adorno — PRKS'
            );
            assertEq(
                'search title hides query',
                root.prksDocumentTitleText(parse('#/search?q=Adorno%20AND%20private'), {}),
                'Search — PRKS'
            );
            assertEq(
                'graph title',
                root.prksDocumentTitleText(parse('#/graph'), {}),
                'Research Graph — PRKS'
            );
            assert(
                'search title omits query string',
                root.prksDocumentTitleText(parse('#/search?q=secret-phrase'), {}).indexOf('secret-phrase') === -1
            );
            assertEq(
                'not found title',
                root.prksDocumentTitleText(parse('#/works/W-1'), { notFound: true, notFoundTitle: 'File not found' }),
                'File not found — PRKS'
            );
            assertEq(
                'unknown title',
                root.prksDocumentTitleText(parse('#/future-feature'), {}),
                'Page not found — PRKS'
            );
        }

        if (typeof root.prksRetitleRecordRoute === 'function' && typeof document !== 'undefined') {
            const isMain = root.prksIsMainTabContext;
            const retitleTabs = root.prksWorkspaceRetitleRecord;
            const titleBefore = document.title;
            const retitled = [];
            root.prksIsMainTabContext = function () { return true; };
            root.prksWorkspaceRetitleRecord = function (hash, title) { retitled.push(hash + '=' + title); };
            root.prksSetResolvedDocumentTitle({}, parse('#/projects/RP-1'), { entityTitle: 'Before' });
            root.prksRetitleRecordRoute('#/projects/RP-2', 'Another');
            assertEq('a rename of another record keeps the document title', document.title, 'Before — PRKS');
            root.prksRetitleRecordRoute('#/projects/RP-1', ' After ');
            assertEq('a rename of the Main record names the document', document.title, 'After — PRKS');
            assertEq('a rename reaches the tabs by canonical route', retitled.join(),
                '#/projects/RP-2=Another,#/projects/RP-1=After');
            root.prksSetResolvedDocumentTitle({}, parse('#/projects/RP-1'), { notFound: true, notFoundTitle: 'Gone' });
            root.prksRetitleRecordRoute('#/projects/RP-1', 'Found', false);
            assertEq('a record read after its page showed none names the document', document.title, 'Found — PRKS');
            root.prksRetitleRecordRoute('#/projects/RP-1', 'Renamed', false);
            assertEq('a later rename still names the document', document.title, 'Renamed — PRKS');
            root.prksRetitleRecordRoute('#/projects/RP-1', 'Not there', true);
            assertEq('a record that went names the document by its message', document.title, 'Not there — PRKS');
            root.prksRetitleRecordRoute('#/projects/RP-1', 'Back', false);
            assertEq('a record that came back names the document', document.title, 'Back — PRKS');

            const snapshot = root.prksWorkspaceSnapshot;
            const readTitle = root.prksReadProjectTitle;
            const records = root.prksProjectRecords;
            const answers = { 'RP-1': 'Parked title', 'RP-2': null };
            const reads = [];
            let changed = null;
            root.prksWorkspaceSnapshot = function () {
                return { tabs: [
                    { route: '#/projects/RP-1' }, { route: '#/projects/RP-1' }, { route: '#/projects/RP-2' },
                    { route: '#/projects/RP-3' }, { route: '#/works/W-1' }, { route: '#/projects' },
                ] };
            };
            root.prksReadProjectTitle = function (id) {
                reads.push(id);
                return { then: function (ok, fail) { if (id in answers) ok(answers[id]); else fail(new Error('no answer')); } };
            };
            let titled = null;
            root.prksProjectRecords = { onChange: function (listener) { changed = listener; },
                onTitle: function (listener) { titled = listener; } };
            retitled.length = 0;
            root.prksWatchProjectTitles();
            root.prksWatchProjectTitles();
            assert('the coordinator follows Research Project changes', typeof changed === 'function');
            changed(['RP-1', 'RP-2', 'RP-3', 'RP-9']);
            assertEq('each changed Research Project a tab shows is read once', reads.join(), 'RP-1,RP-2,RP-3');
            assertEq('a parked tab takes the title read, a missing Project its message, an unread one keeps its own',
                retitled.join(), '#/projects/RP-1=Parked title,#/projects/RP-2=' + root.prksI18n.t('projects.detail.notFound'));
            assertEq('the Main Project takes the title read', document.title, 'Parked title — PRKS');
            reads.length = 0;
            retitled.length = 0;
            changed(['RP-2']);
            assertEq('a change of one Research Project reads no other', reads.join(), 'RP-2');
            reads.length = 0;
            retitled.length = 0;
            titled('RP-1', 'Read on its page');
            titled('RP-2', null);
            titled('RP-9', 'No tab shows it');
            assertEq('a title a read gave names the tabs of that Project and asks for nothing',
                reads.join() + '|' + retitled.join(), '|#/projects/RP-1=Read on its page,#/projects/RP-2=' +
                    root.prksI18n.t('projects.detail.notFound'));
            root.prksWorkspaceSnapshot = snapshot;
            root.prksReadProjectTitle = readTitle;
            root.prksProjectRecords = records;
            root.prksIsMainTabContext = isMain;
            root.prksWorkspaceRetitleRecord = retitleTabs;
            document.title = titleBefore;
        }

        if (typeof root.sessionStorage !== 'undefined' && typeof root.prksRememberOrigin === 'function') {
            try {
                root.sessionStorage.removeItem(root.PRKS_ROUTE_STATES_KEY);
            } catch (_e) {}
            const search = parse('#/search?q=test');
            const work = parse('#/works/W-1');
            root.prksRememberOrigin(work, search);
            const origin = root.prksReadOriginForRoute(work);
            assert('origin from search', origin && origin.hash === '#/search?q=test', origin && origin.hash);
            const back = root.prksResolveBackTarget(null, work);
            assertEq('back hash from search', back.hash, '#/search?q=test');
            try {
                root.sessionStorage.removeItem(root.PRKS_ROUTE_STATES_KEY);
            } catch (_e) {}
            const direct = root.prksResolveBackTarget(null, parse('#/works/W-1'));
            assertEq('direct work fallback hash', direct.hash, '#/folders');
            assertEq('direct person fallback hash', root.prksResolveBackTarget(null, parse('#/people/P-1')).hash, '#/people');
            assertEq('direct group fallback hash', root.prksResolveBackTarget(null, parse('#/people/groups/PG-1')).hash, '#/people/groups');
            assertEq('direct playlist fallback hash', root.prksResolveBackTarget(null, parse('#/playlists/PL-1')).hash, '#/playlists');
            assertEq('direct saved view fallback hash', root.prksResolveBackTarget(null, parse('#/views/SV-1')).hash, '#/views');

            try {
                root.sessionStorage.removeItem(root.PRKS_ROUTE_STATES_KEY);
            } catch (_e) {}
            const sv = parse('#/views/SV-1');
            const workFromSv = parse('#/works/W-1');
            root.prksRememberOrigin(workFromSv, sv);
            const backSv = root.prksResolveBackTarget(null, workFromSv);
            assertEq('back hash from saved view', backSv.hash, '#/views/SV-1');
            if (typeof document !== 'undefined' && document.getElementById) {
                const main = document.getElementById('main-content');
                if (main && typeof root.prksCaptureCurrentRouteState === 'function') {
                    const ctx = {
                        tabId: 'selftest',
                        navigation: { routeStates: new Map(), origins: new Map() },
                        isCurrent: function (g) {
                            return g === 7;
                        },
                    };
                    main.scrollTop = 420;
                    root.prksCaptureCurrentRouteState(sv, ctx);
                    main.scrollTop = 0;
                    root.prksRestoreRouteState(ctx, sv, 7);
                    assertEq('saved view scroll restored', main.scrollTop, 420);
                    const project = parse('#/projects/RP-1');
                    const linked = parse('#/projects/RP-1?link=RL-7');
                    root.prksCaptureCurrentRouteState(project, ctx);
                    root.prksCaptureCurrentRouteState(linked, ctx);
                    main.scrollTop = 0;
                    root.prksRestoreRouteState(ctx, linked, 7);
                    assertEq('explicit project reference takes priority', main.scrollTop, 0);
                    root.prksRestoreRouteState(ctx, project, 7);
                    assertEq('ordinary project still restores scroll', main.scrollTop, 420);
                }
            }

            const bad = root.prksValidateOriginRecord({ hash: 'javascript:alert(1)', label: 'x' });
            assertEq('reject javascript origin', bad, null);
            const ext = root.prksValidateOriginRecord({ hash: 'https://example.com/', label: 'x' });
            assertEq('reject external origin', ext, null);

            if (typeof root.prksRenderRouteError === 'function') {
                const retryBtn = {};
                const errorHost = {
                    innerHTML: '',
                    removeAttribute: function () {},
                    querySelector: function (sel) { return sel === '#prks-route-retry' ? retryBtn : null; },
                };
                const retryCtx = {
                    tabId: 'secondary-retry',
                    isCurrent: function (generation) { return generation === 9; },
                    route: parse('#/concepts/C-OLD'),
                };
                let retryCall = null;
                root.__prksWorkspaceReady = true;
                root.prksWorkspaceNavigate = function (hash, options) {
                    retryCall = { hash: hash, options: options };
                };
                root.prksRenderRouteError(errorHost, retryCtx, '#/concepts/C-FAILED', 9);
                retryBtn.onclick();
                assertEq('route Retry uses failed owner hash', retryCall && retryCall.hash, '#/concepts/C-FAILED');
                assertEq('route Retry uses failed owner tab', retryCall && retryCall.options.tabId, 'secondary-retry');
                assertEq('route Retry is replace', retryCall && retryCall.options.replace, true);
                delete root.prksWorkspaceNavigate;
                delete root.__prksWorkspaceReady;
            }

            if (typeof root.prksCaptureCurrentRouteState === 'function') {
                const a = parse('#/search?q=A');
                const b = parse('#/search?q=B');
                if (typeof document !== 'undefined' && document.getElementById) {
                    const main = document.getElementById('main-content');
                    if (main) {
                        const ctx = {
                            tabId: 'selftest',
                            navigation: { routeStates: new Map(), origins: new Map() },
                            generation: 1,
                            isCurrent: function (g) {
                                return g === ctx.generation;
                            },
                        };
                        main.scrollTop = 300;
                        root.prksCaptureCurrentRouteState(a, ctx);
                        main.scrollTop = 800;
                        root.prksCaptureCurrentRouteState(b, ctx);
                        root.prksRestoreRouteState(ctx, a, 1);
                        assertEq('search A scroll restored', main.scrollTop, 300);
                        root.prksRestoreRouteState(ctx, b, 1);
                        assertEq('search B scroll restored', main.scrollTop, 800);
                        main.scrollTop = 0;
                        ctx.generation = 2;
                        root.prksRestoreRouteState(ctx, a, 1);
                        assertEq('stale scroll ignored', main.scrollTop, 0);

                        const localA = { scrollTop: 111 };
                        const localB = { scrollTop: 777 };
                        let typeIn;
                        function tileCtx(id, local) {
                            return {
                                tabId: id,
                                navigation: { routeStates: new Map(), origins: new Map() },
                                generation: 1,
                                isCurrent: function (g) { return g === 1; },
                                root: {
                                    addEventListener: function (type, typed) { if (type === 'input') typeIn = typed; },
                                    contains: function () { return true; },
                                    querySelector: function () { return null; },
                                    closest: function (sel) { return sel === '.prks-tile__body' ? local : null; },
                                },
                            };
                        }
                        const ctxA = tileCtx('tile-a', localA);
                        const ctxB = tileCtx('tile-b', localB);
                        root.prksCaptureCurrentRouteState(a, ctxA);
                        root.prksCaptureCurrentRouteState(a, ctxB);
                        localA.scrollTop = 0;
                        localB.scrollTop = 0;
                        root.prksRestoreRouteState(ctxA, a, 1);
                        assertEq('tile A restores own scroller', localA.scrollTop, 111);
                        assertEq('tile A restore leaves B scroller', localB.scrollTop, 0);
                        root.prksRestoreRouteState(ctxB, a, 1);
                        assertEq('tile B restores own scroller', localB.scrollTop, 777);

                        const filter = function (value) {
                            return { value: value, closest: function () { return null; }, dispatchEvent: function () {} };
                        };
                        let kept = filter('old');
                        const listBox = Object.assign(new EventTarget(), { scrollTop: 300, scrollHeight: 2500, clientHeight: 500 });
                        const scrollList = function (top) {
                            listBox.scrollTop = top;
                            listBox.dispatchEvent(new Event('scroll'));
                        };
                        const filterCtx = tileCtx('tile-filter', listBox);
                        filterCtx.root.querySelectorAll = function () { return [kept]; };
                        filterCtx.mounted = true;
                        let endOwner;
                        filterCtx.registerCleanup = function (cleanup) { endOwner = cleanup; };
                        const refresh = function () {
                            root.prksCaptureCurrentRouteState(b, filterCtx, { refresh: true });
                            root.prksNoteRouteArrival(filterCtx, b, b, { internalRefresh: true });
                            root.prksFollowPlace(filterCtx);
                        };
                        refresh();
                        kept.value = 'new';
                        root.prksRestoreRouteState(filterCtx, b, 1);
                        assertEq('a filter changed during a refresh stays', kept.value, 'new');
                        refresh();
                        kept = filter('');
                        root.prksRestoreRouteState(filterCtx, b, 1);
                        assertEq('a page drawn again gets its filter back', kept.value, 'new');

                        refresh();
                        scrollList(900);
                        root.prksRestoreRouteState(filterCtx, b, 1);
                        assertEq('a place chosen during a refresh stays', listBox.scrollTop, 900);
                        refresh();
                        scrollList(1200);
                        listBox.scrollHeight = 500;
                        scrollList(0);
                        listBox.scrollHeight = 2500;
                        root.prksRestoreRouteState(filterCtx, b, 1);
                        assertEq('a page drawn again gets the last place of the user back', listBox.scrollTop, 1200);
                        scrollList(100);
                        root.prksRestoreRouteState(filterCtx, b, 1);
                        assertEq('the place is not followed after the refresh', listBox.scrollTop, 1200);
                        const placeOf = function () { return Array.from(filterCtx.navigation.routeStates.values())[0].tops[1]; };
                        refresh();
                        filterCtx.mounted = false;
                        scrollList(700);
                        assertEq('a scroll under another tab is not the place of this one', placeOf(), 1200);
                        filterCtx.mounted = true;
                        endOwner();
                        scrollList(600);
                        assertEq('a closed tab does not follow the box', placeOf(), 1200);

                        const backTo = function () {
                            root.prksNoteRouteArrival(filterCtx, a, b, { fromPopstate: true });
                            root.prksFollowPlace(filterCtx);
                        };
                        kept.value = 'saved';
                        refresh();
                        document.activeElement = kept;
                        kept.value = '';
                        backTo();
                        root.prksRestoreRouteState(filterCtx, b, 1);
                        assertEq('back restores a filter that kept the focus', kept.value, 'saved');
                        backTo();
                        kept.value = 'typed';
                        typeIn({ target: kept });
                        root.prksRestoreRouteState(filterCtx, b, 1);
                        assertEq('text typed while the page loads stays', kept.value, 'typed');
                        document.activeElement = null;

                        const pane = { scrollTop: 900 };
                        const personCtx = tileCtx('tile-person', pane);
                        const person = function (id) { return parse('#/people/' + id); };
                        root.prksCaptureCurrentRouteState(person('P-1'), personCtx);
                        root.prksNoteRouteArrival(personCtx, person('P-1'), person('P-2'), {});
                        root.prksRestoreRouteState(personCtx, person('P-2'), 1);
                        assertEq('the page of the next person starts at the top', pane.scrollTop, 0);
                    }
                }
            }

            try {
                root.sessionStorage.setItem('prks-people-library-filter', 'Adorno');
            } catch (_e) {}
            root.prksCaptureCurrentRouteState(parse('#/people'));
            try {
                assertEq(
                    'people filter not overwritten by route state',
                    root.sessionStorage.getItem('prks-people-library-filter'),
                    'Adorno'
                );
                root.sessionStorage.removeItem('prks-people-library-filter');
            } catch (_e) {}

            try {
                root.sessionStorage.removeItem(root.PRKS_ROUTE_STATES_KEY);
            } catch (_e) {}
            for (let i = 0; i < 60; i++) {
                root.prksCaptureCurrentRouteState(parse('#/folders/F-' + i));
            }
            const raw = JSON.parse(root.sessionStorage.getItem(root.PRKS_ROUTE_STATES_KEY) || '{}');
            assert('state registry bounded', Array.isArray(raw.order) && raw.order.length <= 50);

            try {
                root.sessionStorage.setItem(root.PRKS_ROUTE_STATES_KEY, '{not json');
            } catch (_e) {}
            const recovered = root.prksReadOriginForRoute(parse('#/works/W-1'));
            assertEq('invalid session ignored', recovered, null);
        }

        if (typeof root.prksSyncSidebarActive === 'function') {
            function publishedHref(hash) {
                root.prksSyncSidebarActive(parse(hash));
                return root.__prksShellChrome ? root.__prksShellChrome.activeHref : undefined;
            }
            assertEq('folder detail → Folders', publishedHref('#/folders/F-1'), '#/folders');
            assertEq('playlist detail → Playlists', publishedHref('#/playlists/PL-1'), '#/playlists');
            assertEq('saved views current', publishedHref('#/views'), '#/views');
            assertEq('saved view detail → Saved Views', publishedHref('#/views/SV-1'), '#/views');
            assertEq('type detail → File Types', publishedHref('#/types/article'), '#/types');
            assertEq('person → People', publishedHref('#/people/P-1'), '#/people');
            assertEq('group → Groups', publishedHref('#/people/groups/PG-1'), '#/people/groups');
            assertEq('author role → Authors', publishedHref('#/people/role/Author'), '#/people/role/Author');
            assertEq('paused progress', publishedHref('#/progress?status=Paused'), '#/progress?status=Paused');
            assertEq('paused status published', root.__prksShellChrome.progressStatus, 'Paused');
            assertEq('graph current', publishedHref('#/graph'), '#/graph');
            assertEq('search marks none', publishedHref('#/search?q=x'), null);
            assertEq('unknown marks none', publishedHref('#/future-feature'), null);
            const before = root.__prksShellChrome.disclosureRevision || 0;
            root.prksSyncNavDisclosures(parse('#/folders'));
            assertEq('disclosure publish bumps revision', root.__prksShellChrome.disclosureRevision, before + 1);
            assertEq('disclosure publish keeps active href', root.__prksShellChrome.activeHref, null);
        }

        if (
            typeof root.prksNavDisclosureExpanded === 'function' &&
            typeof root.prksWriteNavExpandedPref === 'function' &&
            typeof root.PRKS_NAV_DISCLOSURES === 'object'
        ) {
            const peopleKey = root.PRKS_NAV_DISCLOSURES.people.prefKey;
            const progressKey = root.PRKS_NAV_DISCLOSURES.progress.prefKey;
            try {
                root.localStorage.removeItem(peopleKey);
                root.localStorage.removeItem(progressKey);
            } catch (_e) {}
            const reviewerRoute = parse('#/people/role/Reviewer');
            assertEq('unset pref reads unset', root.prksReadNavExpandedPref(peopleKey), 'unset');
            assert('unset + reviewer route auto-expands People', root.prksNavDisclosureExpanded('people', reviewerRoute) === true);
            root.prksWriteNavExpandedPref(peopleKey, false);
            assertEq('collapse pref persisted', root.prksReadNavExpandedPref(peopleKey), 'collapsed');
            assert('explicit collapse beats reviewer route', root.prksNavDisclosureExpanded('people', reviewerRoute) === false);
            assert('person is in People family', root.prksNavFamilyForcesOpen('people', parse('#/people/P-1')) === true);
            assert('people-role is in People family', root.prksNavFamilyForcesOpen('people', parse('#/people/role/Author')) === true);
            assert('people-groups is in People family', root.prksNavFamilyForcesOpen('people', parse('#/people/groups')) === true);
            assert('person-group-detail is in People family', root.prksNavFamilyForcesOpen('people', parse('#/people/groups/PG-1')) === true);
            assert('folders is not in People family', root.prksNavFamilyForcesOpen('people', parse('#/folders')) === false);
            root.prksWriteNavExpandedPref(peopleKey, true);
            assert('explicit expand stays off family', root.prksNavDisclosureExpanded('people', parse('#/folders')) === true);
            try { root.localStorage.removeItem(peopleKey); } catch (_e) {}
            assert('unset + person route auto-expands People', root.prksNavDisclosureExpanded('people', parse('#/people/P-1')) === true);

            [['progress', progressKey, '#/progress?status=Paused']].forEach(function (row) {
                const which = row[0];
                const key = row[1];
                const familyRoute = parse(row[2]);
                try { root.localStorage.removeItem(key); } catch (_e) {}
                assert(which + ' auto-expands on unset pref', root.prksNavDisclosureExpanded(which, familyRoute) === true);
                root.prksWriteNavExpandedPref(key, false);
                assert(which + ' explicit collapse beats family route', root.prksNavDisclosureExpanded(which, familyRoute) === false);
                assert(which + ' still contains current', root.prksNavFamilyForcesOpen(which, familyRoute) === true);
                root.prksWriteNavExpandedPref(key, true);
                assert(which + ' explicit expand off family', root.prksNavDisclosureExpanded(which, parse('#/recent')) === true);
                try { root.localStorage.removeItem(key); } catch (_e) {}
            });
        }

        if (typeof root.prksContextualBackHtml === 'function') {
            const html = root.prksContextualBackHtml(null, parse('#/works/W-1'));
            assert('back is anchor', html.indexOf('<a class="prks-nav-back"') === 0);
            assert('back has aria-label', html.indexOf('aria-label="Back to ') !== -1);
            assert('back stays in hash', html.indexOf('href="#/') !== -1);
            assert('back not history.back', html.indexOf('history.back') === -1);
        }

        return { passed: passed, failed: failed, rows: rows };
    }

    root.prksRunNavigationSelfTests = prksRunNavigationSelfTests;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { prksRunNavigationSelfTests: prksRunNavigationSelfTests };
    }
})(typeof window !== 'undefined' ? window : globalThis);
