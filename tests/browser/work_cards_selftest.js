/**
 * Work-card self-tests. Load after frontend/js/components/work-cards.js.
 * Node and (optional) browser fixtures both call prksRunWorkCardSelfTests().
 */
(function (root) {
    'use strict';

    function prksRunWorkCardSelfTests() {
        const rows = [];
        let passed = 0;
        let failed = 0;

        function record(name, ok, detail) {
            rows.push({ name: name, ok: !!ok, detail: detail || '' });
            if (ok) passed += 1;
            else failed += 1;
        }

        function assert(name, cond, detail) {
            record(name, !!cond, detail);
        }

        function assertEq(name, got, want) {
            const ok = got === want;
            record(name, ok, ok ? '' : 'got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
        }

        assert('classic prksWorkCardHtml is retired', typeof root.prksWorkCardHtml !== 'function');

        // Browse mode preference helpers (default cards; list is opt-in).
        if (typeof root.prksGetWorkBrowseMode === 'function') {
            assertEq('default browse mode is cards', root.prksGetWorkBrowseMode(), 'cards');
            const listClass = root.prksWorkBrowseCollectionClass();
            assert('cards collection includes card-grid', listClass.indexOf('card-grid') !== -1);
            if (typeof root.prksSetWorkBrowseMode === 'function' && typeof root.localStorage !== 'undefined') {
                root.prksSetWorkBrowseMode('list');
                assertEq('set list mode', root.prksGetWorkBrowseMode(), 'list');
                const listColl = root.prksWorkBrowseCollectionClass();
                assert('list collection class', listColl.indexOf('work-browse-collection--list') !== -1);
                assert('list collection drops card-grid', listColl.indexOf('card-grid') === -1);
                if (typeof root.prksWorkBrowseModeToggleHtml === 'function') {
                    const listToggle = root.prksWorkBrowseModeToggleHtml('prks-work-browse-mode-test');
                    assert(
                        'list mode checks only List radio',
                        listToggle.indexOf('data-value="Cards" aria-checked="false"') !== -1 &&
                            listToggle.indexOf('data-value="List" aria-checked="true"') !== -1
                    );
                }
                root.prksSetWorkBrowseMode('cards');
            }
            const toggle = typeof root.prksWorkBrowseModeToggleHtml === 'function'
                ? root.prksWorkBrowseModeToggleHtml('prks-work-browse-mode-test')
                : '';
            assert('mode toggle exposes radiogroup', toggle.indexOf('role="radiogroup"') !== -1);
            assert('mode toggle labels Cards and List', toggle.indexOf('Cards') !== -1 && toggle.indexOf('List') !== -1);
            assert(
                'mode toggle radios use aria-checked',
                toggle.indexOf('aria-checked=') !== -1 && toggle.indexOf('aria-pressed=') === -1
            );
            assert(
                'cards mode checks only Cards radio',
                toggle.indexOf('data-value="Cards" aria-checked="true"') !== -1 &&
                    toggle.indexOf('data-value="List" aria-checked="false"') !== -1
            );
        }

        if (typeof root.prksSafeWorkThumbSrc === 'function') {
            assertEq(
                'safe pdf thumb rebuilt',
                root.prksSafeWorkThumbSrc('/api/works/W-1/thumbnail?page=2'),
                '/api/works/W-1/thumbnail?page=2'
            );
            assertEq(
                'javascript thumb rejected',
                root.prksSafeWorkThumbSrc('javascript:alert(1)'),
                ''
            );
            assertEq(
                'data thumb rejected',
                root.prksSafeWorkThumbSrc('data:text/html,x'),
                ''
            );
            assertEq(
                'https video thumb loads its saved copy',
                root.prksSafeWorkThumbSrc('https://img.example/thumb.jpg'),
                '/api/remote-images?url=' + encodeURIComponent('https://img.example/thumb.jpg')
            );
            assertEq(
                'a video thumb loads its saved copy without the fragment',
                root.prksSafeWorkThumbSrc('https://img.example/thumb.jpg#t=1'),
                '/api/remote-images?url=' + encodeURIComponent('https://img.example/thumb.jpg')
            );
            assertEq(
                'a saved-copy src maps to itself',
                root.prksSafeWorkThumbSrc(
                    '/api/remote-images?url=' + encodeURIComponent('https://img.example/thumb.jpg')),
                '/api/remote-images?url=' + encodeURIComponent('https://img.example/thumb.jpg')
            );
            assertEq(
                'an http thumb asks PRKS for its saved copy',
                root.prksSafeWorkThumbSrc('http://img.example/thumb.jpg'),
                '/api/remote-images?url=' + encodeURIComponent('http://img.example/thumb.jpg')
            );
            assertEq(
                'a saved-copy src naming a non-http URL rejected',
                root.prksSafeWorkThumbSrc('/api/remote-images?url=' + encodeURIComponent('javascript:alert(1)')),
                ''
            );
            assertEq(
                'relative non-thumb path rejected',
                root.prksSafeWorkThumbSrc('/api/assets/AS-x-pdf/content'),
                ''
            );
        }

        // PDF resolve rebuilds from work-id + page without reading a URL attr.
        if (
            typeof root.prksResolveWorkThumbSrc === 'function' &&
            typeof document !== 'undefined' &&
            document.createElement
        ) {
            const card = document.createElement('div');
            card.className = 'project-card project-card--work-card';
            card.setAttribute('data-work-id', 'W-resolve');
            const thumb = document.createElement('div');
            thumb.className = 'work-card__thumb';
            thumb.setAttribute('data-prks-thumb-preview-kind', 'pdf');
            thumb.setAttribute('data-prks-thumb-page', '3');
            card.appendChild(thumb);
            assertEq(
                'resolve rebuilds PDF thumb from id+page',
                root.prksResolveWorkThumbSrc(thumb),
                '/api/works/W-resolve/thumbnail?page=3'
            );
            assert(
                'resolve does not require preview-src attr',
                !thumb.getAttribute('data-prks-thumb-preview-src')
            );

            const emptyThumb = document.createElement('div');
            emptyThumb.className = 'work-card__thumb work-card__thumb--empty';
            emptyThumb.setAttribute('data-prks-thumb-state', 'empty');
            card.appendChild(emptyThumb);
            assertEq(
                'empty thumb slot resolves to no URL',
                root.prksResolveWorkThumbSrc(emptyThumb),
                ''
            );
            const bare = document.createElement('div');
            bare.className = 'work-card__thumb';
            card.appendChild(bare);
            assertEq(
                'thumb without kind/page resolves to no URL',
                root.prksResolveWorkThumbSrc(bare),
                ''
            );
        }

        // Lazy-thumb IntersectionObserver must not retain detached card trees.
        if (
            typeof root.prksInitLazyWorkThumbs === 'function' &&
            typeof root.prksReleaseLazyWorkThumbs === 'function' &&
            typeof document !== 'undefined' &&
            document.body &&
            document.createElement &&
            typeof root.IntersectionObserver === 'function'
        ) {
            const host = document.createElement('div');
            host.className = 'work-browse-collection';
            const thumb = document.createElement('div');
            thumb.className = 'work-card__thumb work-card__thumb--pdf';
            thumb.setAttribute('data-prks-thumb-preview-kind', 'pdf');
            thumb.setAttribute('data-prks-thumb-page', '2');
            const img = document.createElement('img');
            img.setAttribute('data-prks-thumb-lazy', '1');
            img.setAttribute('alt', '');
            thumb.appendChild(img);
            host.appendChild(thumb);
            document.body.appendChild(host);

            root.prksInitLazyWorkThumbs(host);
            const observed = root.__prksWorkThumbObserved;
            const obs = root.__prksWorkThumbObserver;
            assert('lazy init tracks observed set', !!(observed && observed.has(img)));
            assert('lazy init observes target', !!(obs && obs.targets && obs.targets.has(img)));
            assert('lazy init marks observing attr', img.getAttribute('data-prks-thumb-observing') === '1');

            // Explicit release while still connected (route/tab teardown path).
            root.prksReleaseLazyWorkThumbs(host);
            assert('release drops tracked entry', !(observed && observed.has(img)));
            assert('release unobserves target', !(obs && obs.targets && obs.targets.has(img)));
            assert(
                'release clears observing attr',
                img.getAttribute('data-prks-thumb-observing') == null ||
                    img.getAttribute('data-prks-thumb-observing') === ''
            );

            // Re-init, then detach without release — prune on next init must clean up.
            root.prksInitLazyWorkThumbs(host);
            assert('re-init tracks again', !!(observed && observed.has(img)));
            if (typeof document.body.removeChild === 'function') {
                document.body.removeChild(host);
            } else {
                host.parentNode = null;
            }
            assert('detached thumb reports not connected', img.isConnected === false);
            root.prksInitLazyWorkThumbs(document.body);
            assert('prune on init drops detached', !(observed && observed.has(img)));
            assert('prune on init unobserves detached', !(obs && obs.targets && obs.targets.has(img)));
        }

        return { passed: passed, failed: failed, rows: rows };
    }

    root.prksRunWorkCardSelfTests = prksRunWorkCardSelfTests;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { prksRunWorkCardSelfTests: prksRunWorkCardSelfTests };
    }
})(typeof window !== 'undefined' ? window : globalThis);
