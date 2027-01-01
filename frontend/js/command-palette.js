/**
 * Command palette: navigate, search, quick-open, create, a few context actions.
 * Commands are an explicit allowlist. Query text is never executed as JavaScript.
 */
(function (root) {
    'use strict';

    const T = (key, params) => root.prksI18n.t(key, params);

    const DEBOUNCE_MS = 120;
    const MIN_DYNAMIC_LEN = 2;
    const MAX_OPTIONS = 16;
    const MAX_WORKS = 6;
    const MAX_FOLDERS = 4;
    const MAX_PERSONS = 4;
    const MAX_GROUPS = 3;
    const MAX_PLAYLISTS = 3;
    const MAX_SAVED_VIEWS = 4;
    const MAX_CONCEPTS = 4;
    const MAX_POSITIONS = 3;
    const MAX_ARGUMENTS = 4;
    const MAX_PROJECTS = 4;
    const MAX_NOTES = 4;
    const MAX_CONTINUE = 4;
    const MAX_LAST_SEARCHES = 3;
    const MAX_PINNED = 8;

    const ALLOWED_MODALS = {
        'work-modal': true,
        'folder-modal': true,
        'person-modal': true,
        'group-modal': true,
        'role-modal': true,
        'settings-modal': true,
        'shortcuts-modal': true,
    };

    const CONTEXT_ACTIONS = {
        'select-enter': function () {
            if (typeof root.prksWorkSelectionEnter === 'function') root.prksWorkSelectionEnter();
        },
        'select-exit': function () {
            if (typeof root.prksWorkSelectionExit === 'function') root.prksWorkSelectionExit();
        },
        'save-search-view': function () {
            if (typeof root.prksOpenSavedViewModalFromCurrentSearch === 'function') {
                root.prksOpenSavedViewModalFromCurrentSearch();
            }
        },
        'edit-saved-view': function () {
            if (typeof root.prksOpenSavedViewModalForCurrentView === 'function') {
                root.prksOpenSavedViewModalForCurrentView();
            }
        },
        'workspaces-open': function () {
            if (typeof root.prksOpenWorkspacesDialog === 'function') root.prksOpenWorkspacesDialog();
        },
        'workspace-next': function () {
            if (typeof root.prksCycleNamedWorkspace === 'function') void root.prksCycleNamedWorkspace(1);
        },
        'workspace-previous': function () {
            if (typeof root.prksCycleNamedWorkspace === 'function') void root.prksCycleNamedWorkspace(-1);
        },
        'set-work-status': function (row) {
            if (typeof root.prksSetWorkStatus === 'function') void root.prksSetWorkStatus(row.workId, row.status, row.place);
        },
        'new-note': function () {
            if (typeof root.prksCreateNoteFlow === 'function') void root.prksCreateNoteFlow();
        },
        'copy-citation': function (row) {
            if (root.prksCitations) void root.prksCitations.copyWork(row.work, row.citation);
        },
        'reopen-tab': function () {
            void root.prksWorkspaceReopenTab();
        },
        'workspace-overview': function () {
            /* closePalette({ restoreFocus: true }) already restored the
             * palette opener; pass it through so Overview does not prefer the
             * fixed toolbar Overview button over the real invocation source. */
            const opener = root.document && root.document.activeElement;
            if (typeof root.prksWorkspaceOverviewOpen === 'function') {
                root.prksWorkspaceOverviewOpen(opener || undefined);
            }
        },
    };

    const EMPTY_IDS = [
        'new-file',
        'new-note',
        'new-folder',
        'new-person',
        'navigate-recent',
        'navigate-progress-not-started',
        'navigate-progress-planned',
        'navigate-progress-in-progress',
        'navigate-progress-completed',
        'navigate-progress-paused',
        'navigate-processing',
        'navigate-projects',
        'navigate-concepts',
        'navigate-positions',
        'navigate-arguments',
        'navigate-research-graph',
        'navigate-folders',
        'navigate-notes',
        'navigate-people',
        'navigate-playlists',
        'navigate-tags',
        'navigate-publishers',
        'navigate-types',
        'navigate-saved-views',
        'settings',
    ];

    const CREATE_EMPTY_IDS = ['new-folder', 'new-person', 'new-group', 'new-note', 'new-file'];

    function progressHash(status) {
        return '#/progress?status=' + encodeURIComponent(status);
    }

    const COMMANDS = [
        {
            id: 'navigate-recent',
            kind: 'navigate',
            get label() { return T('palette.command.recent'); },
            keywords: ['library', 'opened'],
            icon: 'clock',
            hash: '#/recent',
            section: 'goto',
            group: 'now',
        },
        {
            id: 'navigate-processing',
            kind: 'navigate',
            get label() { return T('palette.command.processing'); },
            keywords: ['inbox', 'import', 'drop'],
            icon: 'inbox',
            hash: '#/processing-files',
            section: 'goto',
            group: 'now',
        },
        {
            id: 'navigate-notes',
            kind: 'navigate',
            get label() { return T('palette.command.notes'); },
            keywords: ['write', 'text', 'ideas'],
            icon: 'notebook-pen',
            hash: '#/notes',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-projects',
            kind: 'navigate',
            get label() { return T('palette.command.projects'); },
            keywords: ['research projects', 'questions', 'open problems', 'inquiry'],
            icon: 'telescope',
            hash: '#/projects',
            section: 'goto',
            group: 'research',
        },
        {
            id: 'navigate-concepts',
            kind: 'navigate',
            get label() { return T('palette.command.concepts'); },
            keywords: ['research', 'ideas', 'terms'],
            icon: 'network',
            hash: '#/concepts',
            section: 'goto',
            group: 'research',
        },
        {
            id: 'navigate-positions',
            kind: 'navigate',
            get label() { return T('palette.command.positions'); },
            keywords: ['research', 'claims', 'theories'],
            icon: 'flag',
            hash: '#/positions',
            section: 'goto',
            group: 'research',
        },
        {
            id: 'navigate-arguments',
            kind: 'navigate',
            get label() { return T('palette.command.arguments'); },
            keywords: ['research', 'stance', 'argument'],
            icon: 'messages-square',
            hash: '#/arguments',
            section: 'goto',
            group: 'research',
        },
        {
            id: 'navigate-research-graph',
            kind: 'navigate',
            get label() { return T('palette.command.researchGraph'); },
            get keywords() { return [T('routes.researchGraph.title'), 'network', 'relationships']; },
            icon: 'share-2',
            hash: '#/graph',
            section: 'goto',
            group: 'research',
        },
        {
            id: 'navigate-folders',
            kind: 'navigate',
            get label() { return T('palette.command.folders'); },
            keywords: ['library', 'files', 'all folders'],
            icon: 'folder',
            hash: '#/folders',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people',
            kind: 'navigate',
            get label() { return T('palette.command.people'); },
            keywords: ['library', 'authors', 'network'],
            icon: 'users',
            hash: '#/people',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-playlists',
            kind: 'navigate',
            get label() { return T('palette.command.playlists'); },
            keywords: ['library', 'videos'],
            icon: 'clapperboard',
            hash: '#/playlists',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-tags',
            kind: 'navigate',
            get label() { return T('palette.command.tags'); },
            keywords: ['organize', 'all tags'],
            icon: 'tags',
            hash: '#/tags',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-publishers',
            kind: 'navigate',
            get label() { return T('palette.command.publishers'); },
            keywords: ['organize'],
            icon: 'building-2',
            hash: '#/publishers',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-types',
            kind: 'navigate',
            get label() { return T('palette.command.types'); },
            keywords: ['library', 'documents'],
            icon: 'library',
            hash: '#/types',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-saved-views',
            kind: 'navigate',
            get label() { return T('palette.command.savedViews'); },
            keywords: ['library', 'search', 'smart views'],
            icon: 'bookmark',
            hash: '#/views',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-groups',
            kind: 'navigate',
            get label() { return T('palette.command.peopleGroups'); },
            keywords: ['people', 'groups'],
            icon: 'folders',
            hash: '#/people/groups',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-authors',
            kind: 'navigate',
            get label() { return T('palette.command.peopleAuthors'); },
            keywords: ['people', 'role', 'writer'],
            icon: 'pen-line',
            hash: '#/people/role/Author',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-editors',
            kind: 'navigate',
            get label() { return T('palette.command.peopleEditors'); },
            keywords: ['people', 'role'],
            icon: 'file-pen',
            hash: '#/people/role/Editor',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-reviewers',
            kind: 'navigate',
            get label() { return T('palette.command.peopleReviewers'); },
            keywords: ['people', 'role'],
            icon: 'clipboard-list',
            hash: '#/people/role/Reviewer',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-translators',
            kind: 'navigate',
            get label() { return T('palette.command.peopleTranslators'); },
            keywords: ['people', 'role'],
            icon: 'languages',
            hash: '#/people/role/Translator',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-introduction',
            kind: 'navigate',
            get label() { return T('palette.command.peopleIntroduction'); },
            keywords: ['people', 'role', 'introduction'],
            icon: 'book-marked',
            hash: '#/people/role/Introduction',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-foreword',
            kind: 'navigate',
            get label() { return T('palette.command.peopleForeword'); },
            keywords: ['people', 'role', 'foreword'],
            icon: 'book-open',
            hash: '#/people/role/Foreword',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-afterword',
            kind: 'navigate',
            get label() { return T('palette.command.peopleAfterword'); },
            keywords: ['people', 'role', 'afterword'],
            icon: 'book',
            hash: '#/people/role/Afterword',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-interviewee',
            kind: 'navigate',
            get label() { return T('palette.command.peopleInterviewee'); },
            keywords: ['people', 'role', 'interview'],
            icon: 'mic',
            hash: '#/people/role/Interviewee',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-interviewer',
            kind: 'navigate',
            get label() { return T('palette.command.peopleInterviewer'); },
            keywords: ['people', 'role', 'interview'],
            icon: 'messages-square',
            hash: '#/people/role/Interviewer',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'navigate-people-recipient',
            kind: 'navigate',
            get label() { return T('palette.command.peopleRecipient'); },
            keywords: ['people', 'role', 'letter'],
            icon: 'mail',
            hash: '#/people/role/Recipient',
            section: 'goto',
            group: 'library',
        },
        {
            id: 'workspaces',
            kind: 'context',
            get label() { return T('palette.command.workspaces'); },
            keywords: ['save workspace', 'switch workspace', 'named', 'layout', 'profile'],
            icon: 'layout-template',
            actionId: 'workspaces-open',
            section: 'goto',
        },
        {
            id: 'workspace-next',
            kind: 'context',
            get label() { return T('palette.command.workspaceNext'); },
            keywords: ['switch workspace', 'cycle', 'named', 'ctrl alt ]'],
            icon: 'arrow-right',
            actionId: 'workspace-next',
            section: 'goto',
        },
        {
            id: 'workspace-previous',
            kind: 'context',
            get label() { return T('palette.command.workspacePrevious'); },
            keywords: ['switch workspace', 'cycle', 'named', 'ctrl alt ['],
            icon: 'arrow-left',
            actionId: 'workspace-previous',
            section: 'goto',
        },
        {
            id: 'reopen-tab',
            kind: 'context',
            get label() { return T('workspaces.closed.reopen'); },
            keywords: ['undo close', 'restore', 'last tab'],
            icon: 'rotate-ccw',
            actionId: 'reopen-tab',
            section: 'goto',
            available: function () { return root.prksWorkspaceCanReopenTab(); },
        },
        {
            id: 'workspace-overview',
            kind: 'context',
            get label() { return T('palette.command.workspaceOverview'); },
            keywords: ['tabs', 'panes', 'split', 'open', 'overview'],
            icon: 'layout-dashboard',
            actionId: 'workspace-overview',
            section: 'goto',
        },
        {
            id: 'navigate-progress-not-started',
            kind: 'navigate',
            get label() { return T('palette.command.progressNotStarted'); },
            keywords: ['progress', 'status'],
            icon: 'circle',
            hash: progressHash('Not Started'),
            section: 'progress',
            group: 'now',
        },
        {
            id: 'navigate-progress-planned',
            kind: 'navigate',
            get label() { return T('palette.command.progressPlanned'); },
            keywords: ['progress', 'status'],
            icon: 'clipboard-list',
            hash: progressHash('Planned'),
            section: 'progress',
            group: 'now',
        },
        {
            id: 'navigate-progress-in-progress',
            kind: 'navigate',
            get label() { return T('palette.command.progressInProgress'); },
            keywords: ['progress', 'status'],
            icon: 'play',
            hash: progressHash('In Progress'),
            section: 'progress',
            group: 'now',
        },
        {
            id: 'navigate-progress-paused',
            kind: 'navigate',
            get label() { return T('palette.command.progressPaused'); },
            keywords: ['progress', 'status'],
            icon: 'pause',
            hash: progressHash('Paused'),
            section: 'progress',
            group: 'now',
        },
        {
            id: 'navigate-progress-completed',
            kind: 'navigate',
            get label() { return T('palette.command.progressCompleted'); },
            keywords: ['progress', 'status', 'done'],
            icon: 'check',
            hash: progressHash('Completed'),
            section: 'progress',
            group: 'now',
        },
        {
            id: 'new-file',
            kind: 'modal',
            get label() { return T('palette.command.newFile'); },
            keywords: ['create', 'add', 'work', 'upload'],
            icon: 'file-plus',
            modalId: 'work-modal',
            section: 'create',
            create: true,
        },
        {
            id: 'new-note',
            kind: 'context',
            actionId: 'new-note',
            get label() { return T('palette.command.newNote'); },
            keywords: ['create', 'add', 'write', 'text'],
            icon: 'notebook-pen',
            section: 'create',
            create: true,
        },
        {
            id: 'new-folder',
            kind: 'modal',
            get label() { return T('palette.command.newFolder'); },
            keywords: ['create', 'add'],
            icon: 'folder',
            modalId: 'folder-modal',
            section: 'create',
            create: true,
        },
        {
            id: 'new-person',
            kind: 'modal',
            get label() { return T('palette.command.newPerson'); },
            keywords: ['create', 'add', 'people', 'author'],
            icon: 'user',
            modalId: 'person-modal',
            section: 'create',
            create: true,
        },
        {
            id: 'new-group',
            kind: 'modal',
            get label() { return T('palette.command.newGroup'); },
            keywords: ['create', 'add', 'people'],
            icon: 'users',
            modalId: 'group-modal',
            section: 'create',
            create: true,
        },
        {
            id: 'link-person',
            kind: 'modal',
            get label() { return T('palette.command.linkPerson'); },
            keywords: ['role', 'credit', 'author'],
            icon: 'link',
            modalId: 'role-modal',
            section: 'actions',
        },
        {
            id: 'settings',
            kind: 'modal',
            get label() { return T('palette.command.settings'); },
            keywords: ['preferences'],
            icon: 'settings',
            modalId: 'settings-modal',
            section: 'actions',
        },
        {
            id: 'shortcuts',
            kind: 'modal',
            get label() { return T('palette.command.shortcuts'); },
            keywords: ['keys', 'hotkeys', 'help'],
            icon: 'keyboard',
            modalId: 'shortcuts-modal',
            section: 'actions',
        },
    ];

    const COMMAND_BY_ID = Object.create(null);
    COMMANDS.forEach(function (c) {
        COMMAND_BY_ID[c.id] = c;
    });

    const state = {
        open: false,
        scope: 'all',
        query: '',
        /** Where the "!" is whose list Escape closed. */
        bangDismissed: null,
        activeIndex: 0,
        keyboardRowId: null,
        results: [],
        queryGen: 0,
        sessionGen: 0,
        debounceTimer: null,
        prevFocus: null,
        folderCache: null,
        personCache: null,
        groupCache: null,
        playlistCache: null,
        savedViewCache: null,
        conceptCache: null,
        positionCache: null,
        argumentCache: null,
        projectCache: null,
        noteCache: null,
        folderPromise: null,
        personPromise: null,
        groupPromise: null,
        playlistPromise: null,
        savedViewPromise: null,
        savedViewUnwatch: null,
        activityUnwatch: null,
        savedViewLoading: false,
        savedViewReloadDue: false,
        projectPromise: null,
        projectUnwatch: null,
        projectLoading: false,
        projectReloadDue: false,
        notePromise: null,
        noteUnwatch: null,
        noteLoading: false,
        noteReloadDue: false,
        conceptPromise: null,
        positionPromise: null,
        argumentPromise: null,
        /* The sources whose last read failed, by name. */
        failedSources: {},
        works: [],
        worksLoading: false,
        inited: false,
        emptyCreate: false,
        navigationTarget: 'current',
        splitPlacement: null,
        viewRevision: 0,
    };

    const viewListeners = [];

    function debounceMs() {
        return typeof root.__prksPaletteDebounceMs === 'number' ? root.__prksPaletteDebounceMs : DEBOUNCE_MS;
    }

    function doc() {
        return typeof document !== 'undefined' ? document : null;
    }

    function normalizeQuery(raw) {
        return root.prksNameFilterKey(String(raw || ''));
    }

    function scoreText(text, q) {
        const t = normalizeQuery(text);
        if (!q || !t) return 0;
        if (root.prksKeyIs(t, q)) return 1000;
        if (root.prksKeyStarts(t, q)) return 800;
        const words = t.split(' ');
        for (let i = 0; i < words.length; i++) {
            if (root.prksKeyStarts(words[i], q)) return 600;
        }
        if (root.prksKeyHas(t, q)) return 400;
        if (root.prksNameHasWords(text, q)) return 350;
        return 0;
    }

    function scoreCommand(cmd, q) {
        if (!cmd) return 0;
        const labelScore = scoreText(cmd.label, q);
        let kwScore = 0;
        const kws = cmd.keywords || [];
        for (let i = 0; i < kws.length; i++) {
            const t = normalizeQuery(kws[i]);
            if (!t) continue;
            if (root.prksKeyStarts(t, q)) kwScore = Math.max(kwScore, 300);
            else if (root.prksKeyHas(t, q)) kwScore = Math.max(kwScore, 100);
        }
        return Math.max(labelScore, kwScore);
    }

    function searchHash(kind, q) {
        const codec = root.prksSearchQueryCodec;
        if (!codec || typeof codec.hashFromDefinition !== 'function') return null;
        const hashFromDefinition = codec.hashFromDefinition;
        if (kind === 'all') {
            return hashFromDefinition({
                mode: 'all',
                q: q,
                tag: '',
                author: '',
                publisher: '',
            });
        }
        if (kind === 'keywords') {
            return hashFromDefinition({
                mode: 'advanced',
                q: q,
                tag: '',
                author: '',
                publisher: '',
            });
        }
        if (kind === 'people') {
            return hashFromDefinition({
                mode: 'advanced',
                q: '',
                tag: '',
                author: q,
                publisher: '',
            });
        }
        return hashFromDefinition({
            mode: 'advanced',
            q: '',
            tag: '',
            author: '',
            publisher: kind === 'publisher' ? q : '',
        });
    }

    /** `features/search/bangs.ts` through the classic bridge; null without it. */
    function bangCodec() {
        const codec = root.prksSearchQueryCodec;
        return codec && typeof codec.parseBangs === 'function' ? codec : null;
    }

    /** The bangs that a "!" at the end of the text can become. */
    function openBangs() {
        const codec = state.open && state.scope !== 'create' ? bangCodec() : null;
        const found = codec && codec.bangChoices(state.query);
        return found && found.start !== state.bangDismissed ? found : null;
    }

    function hasBang(rawQuery) {
        const codec = bangCodec();
        return !!codec && codec.parseBangs(String(rawQuery || '')).clauses.length > 0;
    }

    function bangRows(found) {
        return found.choices.map(function (bang) {
            return {
                id: 'bang-' + bang.kind,
                kind: 'bang',
                bang: bang,
                start: found.start,
                label: bang.names.map(function (name) { return '!' + name; }).join(' '),
                subtitle: T(bang.about),
                icon: bang.icon,
                section: 'bangs',
            };
        });
    }

    function completeBangRow(row) {
        applyQuery(bangCodec().completeBang(state.query, state.query.length, row.start, row.bang).text);
    }

    function searchCommands(rawQuery) {
        const trimmed = String(rawQuery || '').trim();
        if (!trimmed) return [];
        const rows = [
            {
                id: 'search-all',
                kind: 'search',
                searchKind: 'all',
                label: T('palette.search.all', { query: trimmed }),
                shortLabel: T('savedViews.form.allFields'),
                icon: 'search',
                hash: searchHash('all', trimmed),
                section: 'search',
            },
            {
                id: 'search-keywords',
                kind: 'search',
                searchKind: 'keywords',
                label: T('palette.search.keywords', { query: trimmed }),
                shortLabel: T('savedViews.form.keywords'),
                icon: 'text-search',
                hash: searchHash('keywords', trimmed),
                section: 'search',
            },
            {
                id: 'search-people',
                kind: 'search',
                searchKind: 'people',
                label: T('palette.search.people', { query: trimmed }),
                shortLabel: T('palette.command.people'),
                icon: 'users',
                hash: searchHash('people', trimmed),
                section: 'search',
            },
            {
                id: 'search-publisher',
                kind: 'search',
                searchKind: 'publisher',
                label: T('palette.search.publishers', { query: trimmed }),
                shortLabel: T('palette.command.publishers'),
                icon: 'building-2',
                hash: searchHash('publisher', trimmed),
                section: 'search',
            },
        ].filter(function (row) {
            return row.hash != null;
        });
        // The other scopes search one field, so a bang means nothing in them.
        return hasBang(trimmed) ? rows.slice(0, 1) : rows;
    }

    /** The pages of Settings and the actions of `frontend-app/src/palette/actions.ts`. */
    function appActions() {
        const list = typeof root.prksPaletteActions === 'function' ? root.prksPaletteActions() : [];
        return list.map(function (action) {
            return {
                id: action.id,
                kind: 'action',
                label: action.label,
                keywords: action.keywords,
                icon: action.icon,
                subtitle: action.unavailable || '',
                unavailable: !!action.unavailable,
                edits: !!action.edits,
                section: 'actions',
            };
        });
    }

    function ownActivity() {
        const own = root.prksActivity;
        return own ? own.view() : { records: [], searches: [] };
    }

    /** Position in the list of what was opened last; a record that is not in it comes after all. */
    function recentRanks(type) {
        const ranks = Object.create(null);
        ownActivity().records.forEach(function (record, index) {
            if (record.type === type) ranks[record.id] = index;
        });
        return function (id) { return id in ranks ? ranks[id] : Infinity; };
    }

    /** Of neighbours with an equally good title, the one opened last comes first. */
    function recentFirst(works, q) {
        const rank = recentRanks('work');
        const rows = works.map(function (work, index) {
            return { work: work, index: index, score: scoreText(work.title, q), rank: rank(work.id), run: 0 };
        });
        for (let i = 1; i < rows.length; i++) rows[i].run = rows[i - 1].run + (rows[i].score === rows[i - 1].score ? 0 : 1);
        return rows.sort(function (a, b) {
            return a.run - b.run || (a.rank === b.rank ? a.index - b.index : a.rank - b.rank);
        }).map(function (row) { return row.work; });
    }

    /** The last files and projects, without the page that is open where the user works. */
    function continueRows() {
        const pane = typeof root.prksGetFocusedTabContext === 'function' ? root.prksGetFocusedTabContext() : null;
        const route = pane && pane.lastResolvedRoute;
        const here = String((route && route.canonicalHash) || (root.location ? root.location.hash : '')).split('?')[0];
        const out = [];
        ownActivity().records.forEach(function (record) {
            const project = record.type === 'project';
            const hash = (project ? '#/projects/' : '#/works/') + encodeURIComponent(record.id);
            if (out.length === MAX_CONTINUE || hash === here) return;
            if (!project && typeof root.prksIsLivePendingWorkDeletion === 'function' &&
                root.prksIsLivePendingWorkDeletion(record.id)) return;
            const shown = !project && typeof prksEffectiveWorkSync === 'function'
                ? prksEffectiveWorkSync({ id: record.id, title: record.title }) : record;
            out.push({
                id: 'continue-' + record.type + '-' + record.id,
                kind: 'open',
                entity: record.type,
                entityId: record.id,
                label: String(shown.title || T('palette.untitledPage')),
                detail: root.prksI18n.joinFacts([
                    project ? T('palette.project') : record.page ? T('palette.page', { page: record.page }) : '',
                    root.prksI18n.format.relativeDay(record.at),
                ]),
                icon: project ? 'telescope' : 'file-text',
                hash: hash,
                section: 'continue',
            });
        });
        return out;
    }

    function pinnedRows() {
        const pins = root.prksPins;
        return pins ? pins.view().slice(0, MAX_PINNED).map(function (pin) {
            return {
                id: 'pinned-' + pin.type + '-' + pin.id,
                kind: 'open',
                entity: pin.type,
                entityId: pin.id,
                label: pin.title || T('pins.untitled'),
                icon: (pin.type === 'folder' && pin.symbol) || pins.icon(pin),
                color: pin.type === 'folder' ? pin.color : '',
                hash: pins.hash(pin),
                section: 'pinned',
            };
        }) : [];
    }

    function lastSearchRows() {
        const codec = root.prksSearchQueryCodec;
        if (!codec) return [];
        return ownActivity().searches.slice(0, MAX_LAST_SEARCHES).map(function (entry) {
            const search = entry.search;
            const hash = codec.hashFromDefinition(search);
            return {
                id: 'last-search-' + encodeURIComponent(hash),
                kind: 'search',
                label: search.mode === 'all' ? search.q : codec.summaryText(search),
                detail: T('palette.count', { count: entry.results }),
                icon: 'clock',
                hash: hash,
                section: 'searches',
            };
        }).filter(function (row) { return row.hash && row.label; });
    }

    function filterCommands(query, opts) {
        const scope = opts && opts.scope ? opts.scope : 'all';
        const q = normalizeQuery(query);
        let pool = COMMANDS;
        if (scope === 'create') pool = COMMANDS.filter(function (c) { return c.create === true; });
        if (!q) {
            const ids = scope === 'create' ? CREATE_EMPTY_IDS : EMPTY_IDS;
            const out = [];
            for (let i = 0; i < ids.length; i++) {
                const cmd = COMMAND_BY_ID[ids[i]];
                if (cmd && (scope !== 'create' || cmd.create)) out.push(cmd);
            }
            return out;
        }
        if (scope !== 'create') pool = pool.concat(appActions());
        const ranked = [];
        for (let i = 0; i < pool.length; i++) {
            if (pool[i].available && !pool[i].available()) continue;
            const score = scoreCommand(pool[i], q);
            if (score > 0) ranked.push({ cmd: pool[i], score: score, index: i });
        }
        ranked.sort(function (a, b) {
            if (b.score !== a.score) return b.score - a.score;
            return a.index - b.index;
        });
        return ranked.map(function (r) { return r.cmd; });
    }

    function personLabel(p) {
        if (typeof root.personDisplayName === 'function') return root.personDisplayName(p);
        return String((p && p.first_name) || '').trim() + ' ' + String((p && p.last_name) || '').trim();
    }

    function personHaystacks(p) {
        const names = [personLabel(p).trim()];
        if (p && p.first_name) names.push(String(p.first_name));
        if (p && p.last_name) names.push(String(p.last_name));
        if (typeof root.prksParsePersonAliases === 'function') {
            const aliases = root.prksParsePersonAliases(p) || [];
            for (let i = 0; i < aliases.length; i++) names.push(aliases[i]);
        } else if (p && p.aliases) {
            String(p.aliases)
                .split(',')
                .forEach(function (a) {
                    names.push(a);
                });
        }
        return names;
    }

    function conceptHaystacks(c) {
        const names = [String((c && c.name) || '')];
        const aliases = (c && c.aliases) || [];
        for (let i = 0; i < aliases.length; i++) names.push(String(aliases[i] || ''));
        return names;
    }

    function bestScore(haystacks, q) {
        let best = 0;
        for (let i = 0; i < haystacks.length; i++) {
            best = Math.max(best, scoreText(haystacks[i], q));
        }
        return best;
    }

    function workSubtitle(w) {
        if (!w) return '';
        /* Search results come from the server, so while an edit is pending
         * they still carry the acknowledged values. The same effective-Work
         * overlay every other surface uses corrects that -- this file must not
         * grow its own reading of the durable queue.
         *
         * The overlay is applied BEFORE the credit is composed, never after.
         * `author_text` is only one of three possible sources of a credit: a
         * linked Author outranks it and a linked Editor stands in when it is
         * empty, so a pending value read off the acknowledged row would both
         * miss the edit and, in the other direction, be unable to reveal the
         * Editor when the field is cleared. */
        /* BOTH overlays, in the same fixed order every other surface uses:
         * relationships decide who is linked and recompute the flattened
         * credit columns, then metadata decides what `author_text` is. */
        const linked = typeof prksEffectiveWorkRoles === 'function'
            ? prksEffectiveWorkRoles(w) : w;
        const work = typeof prksEffectiveWorkSync === 'function'
            ? prksEffectiveWorkSync(linked) : linked;
        const author = String(root.prksWholeAuthors(work) || work.linked_authors || work.primary_author ||
            work.author_text || work.primary_editor || '').trim();
        let year = String(work.year || '').trim();
        if (!year && work.published_date) {
            const m = String(work.published_date).match(/^(\d{4})/);
            if (m) year = m[1];
        }
        return root.prksI18n.joinFacts([author, year]);
    }

    function entityRows(list, q, kind, labelFn, hashFn, icon, limit) {
        const rank = recentRanks(kind);
        const ranked = [];
        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (!item || !item.id) continue;
            const labels = labelFn(item);
            const score = bestScore(labels, q);
            if (score <= 0) continue;
            const label = labels[0] || String(item.title || item.name || item.id);
            const exact = !root.prksKeyIs(normalizeQuery(label), q) ? 0 : root.prksSameSpelling(label, state.query) ? 2 : 1;
            ranked.push({ item: item, label: label, exact: exact, score: score, rank: rank(item.id), index: i });
        }
        // The exact display name, as spelled in the query first, must survive the per-kind limit so it can lead the results.
        ranked.sort(function (a, b) {
            if (a.exact !== b.exact) return b.exact - a.exact;
            if (b.score !== a.score) return b.score - a.score;
            return a.rank === b.rank ? a.index - b.index : a.rank - b.rank;
        });
        const out = [];
        const n = Math.min(limit, ranked.length);
        for (let i = 0; i < n; i++) {
            const item = ranked[i].item;
            out.push({
                id: 'open-' + kind + '-' + item.id,
                kind: 'open',
                entity: kind,
                entityId: item.id,
                label: ranked[i].label,
                subtitle: kind === 'work' ? workSubtitle(item) : '',
                icon: (kind === 'folder' && item.symbol) || icon,
                color: kind === 'folder' ? item.color : '',
                hash: hashFn(item),
                section: 'open',
            });
        }
        return out;
    }

    function workspaceRows(q) {
        if (!q || state.scope === 'create' || state.navigationTarget !== 'current') return [];
        if (typeof root.prksListNamedWorkspaces !== 'function') return [];
        const out = [];
        const list = root.prksListNamedWorkspaces();
        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (item.archived) continue;
            if (bestScore([item.name, 'workspace ' + item.name], q) <= 0) continue;
            out.push({
                id: 'open-workspace-' + item.id,
                kind: 'workspace',
                workspaceId: item.id,
                label: item.name,
                subtitle: T('palette.savedWorkspace'),
                icon: 'layout-template',
                section: 'workspaces',
            });
        }
        return out;
    }

    function contextCommands() {
        if (state.scope === 'create') return [];
        const hash = root.location ? root.location.hash : '';
        const route = typeof root.prksParseRoute === 'function' ? root.prksParseRoute(hash) : null;
        const supported =
            typeof root.prksWorkSelectionIsSupportedRoute === 'function'
                ? root.prksWorkSelectionIsSupportedRoute(route)
                : false;
        const active = typeof root.prksWorkSelectionIsActive === 'function' && root.prksWorkSelectionIsActive();
        const out = [];
        if (supported && !active) {
            out.push({
                id: 'select-files',
                kind: 'context',
                actionId: 'select-enter',
                label: T('palette.context.selectFiles'),
                keywords: ['bulk', 'organize'],
                icon: 'check',
                section: 'actions',
            });
        } else if (active) {
            out.push({
                id: 'exit-select',
                kind: 'context',
                actionId: 'select-exit',
                label: T('palette.context.exitSelection'),
                keywords: ['bulk'],
                icon: 'x',
                section: 'actions',
            });
        }
        if (
            route &&
            route.name === 'search' &&
            root.prksSearchQueryCodec &&
            typeof root.prksSearchQueryCodec.definitionFromRoute === 'function'
        ) {
            const parsed = root.prksSearchQueryCodec.definitionFromRoute(route);
            if (parsed && parsed.ok) {
                out.push({
                    id: 'save-search-view',
                    kind: 'context',
                    actionId: 'save-search-view',
                    label: T('palette.context.saveSearch'),
                    keywords: ['saved views', 'smart view'],
                    icon: 'bookmark',
                    section: 'actions',
                });
            }
        }
        // The file the user works in can be in Secondary, which the URL never names.
        const pane = typeof root.prksGetFocusedTabContext === 'function' ? root.prksGetFocusedTabContext() : null;
        const work = pane && pane.lastResolvedRoute && pane.lastResolvedRoute.name === 'work' ? pane.getEntity('work') : null;
        if (work) {
            [['formatted', T('citations.copy')], ['bibtex', T('work.panel.copyBibtex')]].forEach(function (pair) {
                out.push({
                    id: 'copy-citation-' + pair[0],
                    kind: 'context',
                    actionId: 'copy-citation',
                    work: pane.getEntity('work'),
                    citation: pair[0],
                    label: pair[1],
                    subtitle: T('palette.context.setStatusHint'),
                    keywords: ['cite', 'reference', 'bibliography', 'copy'],
                    icon: 'quote',
                    section: 'actions',
                });
            });
        }
        // Five rows would fill a palette without a query.
        if (work && normalizeQuery(state.query)) {
            const generation = pane.generation;
            const place = {
                live: function () { return pane.isCurrent(generation); },
                shown: function () { return [work.status, (pane.getEntity('work') || work).status]; },
            };
            (root.PRKS_PROGRESS_STATUS_VALUES || []).forEach(function (status) {
                const label = typeof root.prksWorkStatusLabel === 'function' ? root.prksWorkStatusLabel(status) : status;
                out.push({
                    id: 'set-status-' + status.toLowerCase().replace(/ /g, '-'),
                    kind: 'context',
                    actionId: 'set-work-status',
                    workId: work.id,
                    place: place,
                    status: status,
                    label: T('palette.context.setStatus', { status: label }),
                    subtitle: T('palette.context.setStatusHint'),
                    keywords: ['set status ' + label, 'status ' + label, 'mark as ' + label],
                    icon: (root.PRKS_PROGRESS_STATUS_ICON || {})[status] || 'circle',
                    section: 'actions',
                });
            });
        }
        if (route && route.name === 'saved-view-detail' && !active) {
            out.push({
                id: 'edit-saved-view',
                kind: 'context',
                actionId: 'edit-saved-view',
                label: T('palette.context.editSavedView'),
                keywords: ['rename'],
                icon: 'pencil',
                section: 'actions',
            });
        }
        if (
            route &&
            (route.name === 'concept-detail' ||
                route.name === 'position-detail' ||
                route.name === 'argument-detail')
        ) {
            let focusType = '';
            let recordId = '';
            if (route.name === 'concept-detail') {
                focusType = 'concept';
                recordId = route.params.conceptId || '';
            } else if (route.name === 'position-detail') {
                focusType = 'position';
                recordId = route.params.positionId || '';
            } else {
                focusType = 'argument';
                recordId = route.params.argumentId || '';
            }
            if (recordId && typeof root.prksGraphFocusHash === 'function') {
                out.push({
                    id: 'view-record-in-graph',
                    kind: 'navigate',
                    label: T('palette.context.viewInGraph'),
                    keywords: ['research', 'graph', 'focus'],
                    icon: 'share-2',
                    hash: root.prksGraphFocusHash(focusType, recordId),
                    section: 'actions',
                });
            }
        }
        return out;
    }

    function isInsidePalette(el) {
        if (!el || !el.closest) return false;
        return !!el.closest('#prks-command-palette');
    }

    function isEditableTarget(el) {
        if (!el) return false;
        if (isInsidePalette(el)) return false;
        const tag = String(el.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
        if (el.isContentEditable) return true;
        const ce = el.getAttribute && el.getAttribute('contenteditable');
        if (ce && String(ce).toLowerCase() !== 'false') return true;
        if (el.closest) {
            if (el.closest('.CodeMirror')) return true;
            if (el.closest('.EasyMDE')) return true;
            if (el.closest('.EasyMDEContainer')) return true;
            if (el.closest('.editor-toolbar')) return true;
        }
        const cls = String(el.className || '');
        if (cls.indexOf('CodeMirror') >= 0) return true;
        if (cls.indexOf('EasyMDE') >= 0) return true;
        return false;
    }

    function isVisibleDialog(el) {
        if (!el) return false;
        if (el.id === 'prks-command-palette') return false;
        if (el.hidden) return false;
        if (el.classList && el.classList.contains('hidden')) return false;
        return true;
    }

    function isBlockingDialogOpen() {
        if (typeof root.prksAnyModalOpen === 'function' && root.prksAnyModalOpen()) return true;
        if (typeof root.prksIsModalUnsavedConfirmOpen === 'function' && root.prksIsModalUnsavedConfirmOpen()) {
            return true;
        }
        const d = doc();
        if (!d) return false;
        const sheet = d.getElementById('prks-bulk-sheet');
        if (sheet && isVisibleDialog(sheet)) return true;
        const nodes = d.querySelectorAll ? d.querySelectorAll('[aria-modal="true"]') : [];
        for (let i = 0; i < nodes.length; i++) {
            if (isVisibleDialog(nodes[i])) return true;
        }
        return false;
    }

    /** Confirm and the unsaved prompt sit above the palette and own Escape. */
    function confirmLayerOpen() {
        if (typeof root.prksIsModalConfirmOpen === 'function' && root.prksIsModalConfirmOpen()) return true;
        if (typeof root.prksIsModalUnsavedConfirmOpen === 'function' && root.prksIsModalUnsavedConfirmOpen()) {
            return true;
        }
        return false;
    }

    function isOpenShortcut(e) {
        if (!e) return false;
        if (root.prksShortcutLetter(e) !== 'k') return false;
        if (!(e.ctrlKey || e.metaKey)) return false;
        if (e.altKey || e.shiftKey) return false;
        return true;
    }

    function shouldIgnoreShortcut(e) {
        // On a Mac, Ctrl+K in a text field deletes to the end of the line; Cmd+K is the shortcut there.
        if (!e || !e.ctrlKey || !isMacPlatform()) return false;
        return isEditableTarget(e.target || (doc() && doc().activeElement));
    }

    const SECTION_KEYS = {
        continue: 'palette.section.continue',
        pinned: 'pins.section',
        searches: 'palette.section.searches',
        bangs: 'search.bang.list',
        goto: 'palette.section.goto',
        now: 'shell.nav.now',
        research: 'shell.nav.research',
        library: 'shell.nav.library',
        create: 'palette.section.create',
        progress: 'palette.section.progress',
        open: 'palette.section.open',
        search: 'palette.section.search',
        actions: 'palette.section.actions',
        'open-tabs': 'palette.section.openTabs',
        workspaces: 'palette.section.workspaces',
    };

    function sectionLabel(section) {
        const key = SECTION_KEYS[section];
        return key ? T(key) : '';
    }

    function rowCanBeSecondary(row) {
        if (!row) return false;
        if (row.workspaceTabId) return true;
        if (row.kind === 'modal' || row.kind === 'context') return false;
        if (row.kind === 'search') return false;
        if (row.kind !== 'navigate' && row.kind !== 'open') return false;
        return routeSupportsTile(row.hash);
    }

    /* The split hints name examples of tile-capable detail pages; eligibility lives in navigation.js. */

    function routeSupportsTile(hash) {
        const h = hash ? String(hash) : '';
        if (!h) return false;
        return typeof root.prksRouteSupportsTile === 'function' && !!root.prksRouteSupportsTile(h);
    }

    /** Prefer PRKS_ROUTE_META.title so Progress statuses and role indexes share one label. */
    function labelForRouteHash(hash, fallback) {
        const fb = fallback ? String(fallback) : '';
        if (!hash || typeof root.prksParseRoute !== 'function') return fb;
        const route = root.prksParseRoute(hash);
        if (!route || !route.name) return fb;
        const meta = root.PRKS_ROUTE_META && root.PRKS_ROUTE_META[route.name];
        const title = meta && meta.title ? String(meta.title) : '';
        return title || fb;
    }

    /**
     * When split-mode search matches only non-tileable destinations, name the best match
     * using route metadata + existing COMMANDS / entity caches — not a second allowlist.
     */
    function findMatchedNonTileableDestination(rawQuery) {
        const q = normalizeQuery(rawQuery);
        if (!q) return null;
        let best = null;

        function consider(label, hash, score) {
            /* Require a meaningful match before naming a blocked destination: keyword-only
             * hits (≤300) and very short queries produce misleading labels. */
            if (!(score >= 600) || q.length < 3) return;
            if (!hash || routeSupportsTile(hash)) return;
            const display = labelForRouteHash(hash, label);
            if (!display) return;
            if (!best || score > best.score || (score === best.score && display.length < best.label.length)) {
                best = { label: display, hash: String(hash), score: score };
            }
        }

        for (let i = 0; i < COMMANDS.length; i++) {
            const cmd = COMMANDS[i];
            if (!cmd || (cmd.kind !== 'navigate' && cmd.kind !== 'open')) continue;
            const hash = cmd.hash ? String(cmd.hash) : '';
            if (!hash) continue;
            consider(cmd.label, hash, scoreCommand(cmd, q));
        }

        if (q.length >= MIN_DYNAMIC_LEN) {
            const nonTileCaches = [
                [state.folderCache, 'title', '#/folders/'],
                [state.groupCache, 'title', '#/people/groups/'],
                [state.savedViewCache, 'name', '#/views/'],
                [state.projectCache, 'title', '#/projects/'],
                [state.noteCache, 'title', '#/notes/'],
            ];
            for (let c = 0; c < nonTileCaches.length; c++) {
                const list = nonTileCaches[c][0];
                const field = nonTileCaches[c][1];
                const prefix = nonTileCaches[c][2];
                if (!list || !list.length) continue;
                for (let i = 0; i < list.length; i++) {
                    const item = list[i];
                    if (!item || !item.id) continue;
                    const label = String(item[field] || item.title || item.name || item.id);
                    const score = bestScore([label], q);
                    if (score <= 0) continue;
                    consider(label, prefix + encodeURIComponent(item.id), score);
                }
            }
        }

        return best;
    }

    function splitPaletteEmptyMessage() {
        const q = normalizeQuery(state.query);
        if (!q) {
            return T('palette.split.empty');
        }
        const blocked = findMatchedNonTileableDestination(state.query);
        if (blocked && blocked.label) {
            return T('palette.split.blocked', { label: blocked.label });
        }
        return T('palette.split.noMatch');
    }

    function openTabRows(rawQuery) {
        if (typeof root.prksWorkspaceSnapshot !== 'function') return [];
        const snap = root.prksWorkspaceSnapshot();
        if (!snap || !Array.isArray(snap.tabs)) return [];
        const visual =
            typeof root.prksWorkspaceVisualTiled === 'function' ? !!root.prksWorkspaceVisualTiled() : snap.mode === 'tiled';
        const visibleSecondaryIds = visual && typeof root.collectLeafTabIds === 'function' ? root.collectLeafTabIds(snap.secondaryTree) : [];
        const q = normalizeQuery(rawQuery);
        const out = [];
        for (let i = 0; i < snap.tabs.length; i++) {
            const tab = snap.tabs[i];
            if (!tab || tab.id === snap.mainTabId) continue;
            if (visual && visibleSecondaryIds.indexOf(tab.id) !== -1) continue;
            if (!routeSupportsTile(tab.route)) continue;
            if (q && bestScore([String(tab.title || '')], q) <= 0) continue;
            out.push({
                id: 'ws-tab-' + tab.id,
                kind: 'open',
                label: tab.title || T('palette.untitledPage'),
                icon: tab.icon || 'file-text',
                color: tab.color,
                hash: tab.route,
                section: 'open-tabs',
                workspaceTabId: tab.id,
            });
        }
        return out;
    }

    function executeTileSelection(row, hash, splitPlacement, title) {
        const tabId = row && row.workspaceTabId ? row.workspaceTabId : null;
        const placement = splitPlacement || null;
        if (placement && placement.targetLeafTabId && typeof root.prksWorkspaceSplitLeaf === 'function') {
            /* Explicit Split right/down from a specific focused Secondary leaf: reuse the
             * existing tab if the row already resolves to one (parked or otherwise), else
             * create a new one from `hash`. Never duplicates a tab. */
            if (tabId) {
                void root.prksWorkspaceSplitLeaf(placement.targetLeafTabId, placement.axis, {
                    tabId: tabId,
                    placement: placement.placement,
                });
                return;
            }
            if (typeof root.prksWorkspaceFindTabByRoute === 'function') {
                const existing = root.prksWorkspaceFindTabByRoute(hash, {
                    excludeMain: true,
                    excludeVisibleSecondary: true,
                });
                if (existing && existing.id) {
                    void root.prksWorkspaceSplitLeaf(placement.targetLeafTabId, placement.axis, {
                        tabId: existing.id,
                        placement: placement.placement,
                    });
                    return;
                }
            }
            void root.prksWorkspaceSplitLeaf(placement.targetLeafTabId, placement.axis, {
                hash: hash,
                placement: placement.placement,
                title: title,
            });
            return;
        }
        if (tabId && typeof root.prksWorkspaceTileTab === 'function') {
            root.prksWorkspaceTileTab(tabId);
            return;
        }
        if (typeof root.prksWorkspaceFindTabByRoute === 'function') {
            const existing = root.prksWorkspaceFindTabByRoute(hash, {
                excludeMain: true,
                excludeVisibleSecondary: true,
            });
            if (existing && existing.id && typeof root.prksWorkspaceTileTab === 'function') {
                root.prksWorkspaceTileTab(existing.id);
                return;
            }
        }
        if (typeof root.prksNavigate === 'function') {
            root.prksNavigate(hash, { target: 'tile', title: title });
        }
    }

    /** Commands that change the Library. A Reader is not offered them. */
    const EDIT_COMMANDS = new Set(['link-person', 'save-search-view', 'edit-saved-view', 'navigate-processing', 'set-work-status']);

    function offered(command) {
        const readOnly = typeof root.prksLibraryReadOnly === 'function' && root.prksLibraryReadOnly();
        return !readOnly || (command.create !== true && command.edits !== true && !EDIT_COMMANDS.has(command.actionId || command.id));
    }

    /** Rows for a typed DOI or ISBN (`features/add-by-identifier/palette.ts`). */
    function identifierRows() {
        const source = root.prksIdentifierRows;
        if (!source || state.scope === 'create' || state.navigationTarget !== 'current') return [];
        return source.rows();
    }

    function assembleResults() {
        const byIdentifier = identifierRows();
        const qRaw = state.query;
        const bangs = openBangs();
        if (bangs) {
            state.emptyCreate = false;
            return bangRows(bangs);
        }
        // A bang limits files and, for `!n`, the Notes. No other record has such a field.
        if (state.scope !== 'create' && hasBang(qRaw)) {
            const files = state.works.concat(searchCommands(qRaw));
            return state.navigationTarget === 'tile' ? files.filter(rowCanBeSecondary) : files;
        }
        const q = normalizeQuery(qRaw);
        const staticCmds = filterCommands(qRaw, { scope: state.scope }).filter(offered).filter(function (c) {
            // Enter in an empty Open in new tab must not start a new record.
            return q || state.navigationTarget !== 'new-tab' || !c.create;
        });
        const ctx = contextCommands().filter(offered).filter(function (c) { return !q || scoreCommand(c, q) > 0; });
        const search = state.scope === 'create' ? [] : searchCommands(qRaw);
        let entities = [];
        if (state.scope !== 'create' && q.length >= MIN_DYNAMIC_LEN) {
            entities = entities.concat(state.works.filter(function (work) {
                return !byIdentifier.some(function (row) { return row.hash === work.hash; });
            }));
            if (state.folderCache) {
                entities = entities.concat(
                    entityRows(
                        state.folderCache,
                        q,
                        'folder',
                        function (f) { return [String(f.title || '')]; },
                        function (f) { return '#/folders/' + encodeURIComponent(f.id); },
                        'folder',
                        MAX_FOLDERS
                    )
                );
            }
            if (state.personCache) {
                entities = entities.concat(
                    entityRows(
                        state.personCache,
                        q,
                        'person',
                        personHaystacks,
                        function (p) { return '#/people/' + encodeURIComponent(p.id); },
                        'user',
                        MAX_PERSONS
                    )
                );
            }
            if (state.groupCache) {
                entities = entities.concat(
                    entityRows(
                        state.groupCache,
                        q,
                        'group',
                        function (g) { return [String(g.title || g.name || '')]; },
                        function (g) { return '#/people/groups/' + encodeURIComponent(g.id); },
                        'folders',
                        MAX_GROUPS
                    )
                );
            }
            if (state.playlistCache) {
                entities = entities.concat(
                    entityRows(
                        state.playlistCache,
                        q,
                        'playlist',
                        function (p) { return [String(p.title || '')]; },
                        function (p) { return '#/playlists/' + encodeURIComponent(p.id); },
                        'clapperboard',
                        MAX_PLAYLISTS
                    )
                );
            }
            if (state.savedViewCache) {
                entities = entities.concat(
                    entityRows(
                        state.savedViewCache,
                        q,
                        'saved-view',
                        function (v) { return [String(v.name || '')]; },
                        function (v) { return '#/views/' + encodeURIComponent(v.id); },
                        'bookmark',
                        MAX_SAVED_VIEWS
                    )
                );
            }
            if (state.projectCache) {
                entities = entities.concat(
                    entityRows(
                        state.projectCache,
                        q,
                        'project',
                        function (p) { return [String(p.title || '')]; },
                        function (p) { return '#/projects/' + encodeURIComponent(p.id); },
                        'telescope',
                        MAX_PROJECTS
                    )
                );
            }
            if (state.noteCache) {
                entities = entities.concat(
                    entityRows(
                        state.noteCache,
                        q,
                        'note',
                        function (n) { return [String(n.title || '')]; },
                        function (n) { return '#/notes/' + encodeURIComponent(n.id); },
                        'notebook-pen',
                        MAX_NOTES
                    )
                );
            }
            if (state.conceptCache) {
                entities = entities.concat(
                    entityRows(
                        state.conceptCache,
                        q,
                        'concept',
                        conceptHaystacks,
                        function (c) { return '#/concepts/' + encodeURIComponent(c.id); },
                        'network',
                        MAX_CONCEPTS
                    )
                );
            }
            if (state.positionCache) {
                entities = entities.concat(
                    entityRows(
                        state.positionCache,
                        q,
                        'position',
                        function (p) { return [String(p.name || '')]; },
                        function (p) { return '#/positions/' + encodeURIComponent(p.id); },
                        'flag',
                        MAX_POSITIONS
                    )
                );
            }
            if (state.argumentCache) {
                entities = entities.concat(
                    entityRows(
                        state.argumentCache,
                        q,
                        'argument',
                        function (a) { return [String(a.name || '')]; },
                        function (a) { return '#/arguments/' + encodeURIComponent(a.id); },
                        'messages-square',
                        MAX_ARGUMENTS
                    )
                );
            }
        }

        const searchSlots = search.length + byIdentifier.length;
        // The cap keeps ranked matches short. The list before typing is fixed and holds every destination.
        const budget = q ? Math.max(0, MAX_OPTIONS - searchSlots) : Infinity;
        const combined = byIdentifier.slice();
        function take(list, remaining) {
            for (let i = 0; i < list.length && combined.length - byIdentifier.length < remaining; i++) combined.push(list[i]);
        }
        if (!q && state.scope !== 'create') combined.push(...continueRows(), ...pinnedRows(), ...lastSearchRows());
        take(staticCmds, budget);
        take(workspaceRows(q), budget);
        // A Work can match in its notes or credits. Promote exact display names
        // before applying the shared cap, keeping source order within each group.
        const exact = [];
        const related = [];
        for (const row of entities) {
            if (root.prksKeyIs(normalizeQuery(row.label), q)) exact.push(row);
            else related.push(row);
        }
        take(root.prksSpelledFirst(exact, qRaw, function (row) { return row.label; }), budget);
        take(related, budget);
        take(ctx, budget);
        for (let i = 0; i < search.length; i++) combined.push(search[i]);

        state.emptyCreate = state.scope === 'create' && combined.length === 0 && !!q;
        if (state.navigationTarget === 'tile') {
            const openTabs = openTabRows(qRaw);
            const openHashes = Object.create(null);
            for (let i = 0; i < openTabs.length; i++) {
                if (openTabs[i].hash) openHashes[openTabs[i].hash] = true;
            }
            if (typeof root.prksWorkspaceSnapshot === 'function') {
                const snap = root.prksWorkspaceSnapshot();
                if (snap && Array.isArray(snap.tabs)) {
                    for (let t = 0; t < snap.tabs.length; t++) {
                        if (snap.tabs[t] && snap.tabs[t].route) openHashes[snap.tabs[t].route] = true;
                    }
                }
            }
            const filtered = combined.filter(function (row) {
                if (!rowCanBeSecondary(row)) return false;
                if (row.workspaceTabId) return true;
                if (row.hash && openHashes[row.hash]) return false;
                return true;
            });
            return openTabs.concat(filtered);
        }
        return combined;
    }

    /** The rows for a DOI or ISBN show this text themselves, so only a screen reader needs it. */
    function quietStatus() {
        return identifierRows().length ? root.prksIdentifierRows.status() : '';
    }

    /**
     * Loading wins over split-empty guidance. The live region stays mounted in
     * the Vue dialog (never hidden); this string is the only status source.
     */
    function statusText(rows) {
        const byIdentifier = quietStatus();
        if (byIdentifier) return byIdentifier;
        if (Object.keys(state.failedSources).length) return T('palette.status.fetchFailed');
        if (state.emptyCreate) return T('palette.status.noCreate');
        if (state.worksLoading) return T('palette.status.searching');
        const codec = state.scope !== 'create' && !openBangs() ? bangCodec() : null;
        const hints = codec ? codec.bangHints(state.query, true) : [];
        if (hints.length) return hints.join(' ');
        if (!rows.length && state.navigationTarget === 'tile') return splitPaletteEmptyMessage();
        return '';
    }

    function paletteTitle() {
        if (state.scope === 'create') return T('palette.createTitle');
        if (state.navigationTarget === 'new-tab') return T('palette.newTabTitle');
        if (state.navigationTarget === 'tile') return T('palette.splitTitle');
        return T('components.palette.title');
    }

    function palettePlaceholder() {
        if (state.scope === 'create') return T('palette.createPlaceholder');
        if (state.navigationTarget === 'new-tab') return T('palette.newTabPlaceholder');
        if (state.navigationTarget === 'tile') return T('palette.splitPlaceholder');
        return T('components.palette.placeholder');
    }

    /** What the keys do with this row. */
    function rowHints(row) {
        const goes = row.kind === 'navigate' || row.kind === 'open' || row.kind === 'search';
        return {
            enter: row.unavailable ? '' : goes || row.kind === 'modal' || row.kind === 'workspace' ? 'open' : 'choose',
            newTab: goes && state.navigationTarget !== 'new-tab',
            split: goes && state.navigationTarget !== 'tile' && routeSupportsTile(row.hash),
        };
    }

    function displayRows(rows) {
        const out = [];
        let lastSection = '';
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            // Ranked matches mix the groups, so only the list before typing shows them.
            const grouped = !state.query.trim() && row.group;
            const sec = grouped || row.section || '';
            // A status name says too little in the wider group.
            const family = grouped && row.section === 'progress' ? sectionLabel('progress') : '';
            out.push({
                index: i,
                id: String(row.id || ''),
                label: String(row.label || ''),
                shortLabel: row.shortLabel || '',
                subtitle: row.subtitle ? String(row.subtitle) : family,
                note: row.note || '',
                action: row.action || '',
                actionAdds: !!row.actionAdds,
                detail: row.detail || '',
                unavailable: !!row.unavailable,
                clears: sec === 'searches' && sec !== lastSection,
                hints: rowHints(row),
                icon: row.icon ? String(row.icon) : 'search',
                color: row.color || '',
                section: sec,
                canSplit: state.navigationTarget === 'current' &&
                    ['navigate', 'open', 'search'].includes(row.kind) && routeSupportsTile(row.hash),
                heading: sec && sec !== lastSection ? row.heading || sectionLabel(sec) : '',
            });
            if (sec) lastSection = sec;
        }
        return out;
    }

    function currentView() {
        const open = !!state.open;
        const rows = open ? state.results : [];
        const showHints = open && state.scope !== 'create';
        const counted = open && !!state.query.trim() && !state.worksLoading;
        const activeDescendant = open && rows.length ? 'prks-palette-opt-' + state.activeIndex : '';
        return {
            open: open,
            title: paletteTitle(),
            placeholder: palettePlaceholder(),
            query: open ? String(state.query || '') : '',
            scope: state.scope === 'create' ? 'create' : 'all',
            navigationTarget: state.navigationTarget,
            createMode: state.scope === 'create',
            activeIndex: state.activeIndex,
            activeDescendant: activeDescendant,
            rows: displayRows(rows),
            status: open ? statusText(rows) : '',
            statusQuiet: open && !!quietStatus(),
            count: counted ? T('palette.count', { count: rows.length }) : '',
            hints: open && openBangs() ? T('search.bang.keys') : '',
            orientation: showHints ? paletteOrientationText() : '',
            showHints: showHints,
            revision: state.viewRevision,
        };
    }

    function freezeView(view) {
        const rows = [];
        for (let i = 0; i < view.rows.length; i++) rows.push(Object.freeze(view.rows[i]));
        view.rows = Object.freeze(rows);
        return Object.freeze(view);
    }

    function publish(opts) {
        /* A blocked open still accepts a query: callers read the same result
         * list the dialog would have painted. Closing does not reassemble,
         * so the last list stays available and the view simply hides it. */
        if (!opts || opts.assemble !== false) {
            state.results = assembleResults();
            // Late catalogs may insert a better default above an explicit key choice.
            const index = state.keyboardRowId
                ? state.results.findIndex((row) => row.id === state.keyboardRowId)
                : -1;
            if (index < 0) state.keyboardRowId = null;
            state.activeIndex = Math.max(0, index);
        }
        state.viewRevision += 1;
        const view = freezeView(currentView());
        state.view = view;
        for (let i = 0; i < viewListeners.length; i++) viewListeners[i](view);
    }

    function setActive(index) {
        const n = state.results.length;
        if (!n) {
            state.activeIndex = 0;
            publish();
            return;
        }
        let i = index;
        if (i < 0) i = n - 1;
        if (i >= n) i = 0;
        state.activeIndex = i;
        state.keyboardRowId = state.results[i].id;
        publish({ assemble: false });
    }

    function executeRow(row, execOpts) {
        if (!row || row.unavailable) return;
        const kind = row.kind;
        if (kind === 'bang') {
            completeBangRow(row);
            return;
        }
        if (kind === 'navigate' || kind === 'search' || kind === 'open') {
            const hash = String(row.hash || '');
            if (!hash || hash.charAt(0) !== '#') return;
            const background = !!(execOpts && execOpts.backgroundTab);
            const newTabMode = state.navigationTarget === 'new-tab';
            const tileMode = state.navigationTarget === 'tile' || !!(execOpts && execOpts.tile);
            let target = 'current';
            if (background) target = 'new-tab';
            else if (tileMode) target = 'tile';
            else if (newTabMode) target = 'new-tab';
            const activate = newTabMode && !background && target === 'new-tab';
            /* Snapshot transient palette operation state before closePalette() clears it
             * (splitPlacement is ephemeral session state -- see openPalette). */
            const splitPlacement = state.splitPlacement;
            /* Only an 'open' row is labelled with the record's own title. */
            const title = kind === 'open' ? row.label : undefined;
            closePalette({ restoreFocus: false });
            if (target === 'tile') {
                executeTileSelection(row, hash, splitPlacement, title);
                return;
            }
            if (typeof root.prksNavigate === 'function') {
                if (target === 'new-tab') {
                    root.prksNavigate(hash, { target: 'new-tab', activate: activate, title: title });
                } else {
                    const focused =
                        typeof root.prksGetFocusedTabContext === 'function' ? root.prksGetFocusedTabContext() : null;
                    if (focused && focused.tabId) {
                        root.prksNavigate(hash, { target: 'current', tabId: focused.tabId });
                    } else {
                        root.prksNavigate(hash);
                    }
                }
            }
            return;
        }
        if (kind === 'identifier') {
            void root.prksIdentifierRows.run(row.actionId, function () { closePalette({ restoreFocus: false }); });
            return;
        }
        if (kind === 'modal') {
            const modalId = String(row.modalId || '');
            if (!ALLOWED_MODALS[modalId]) return;
            closePalette({ restoreFocus: false });
            if (typeof root.openModal === 'function') root.openModal(modalId);
            return;
        }
        if (kind === 'action') {
            closePalette({ restoreFocus: true });
            if (typeof root.prksRunPaletteAction === 'function') root.prksRunPaletteAction(row.id);
            return;
        }
        if (kind === 'workspace') {
            closePalette({ restoreFocus: false });
            if (typeof root.prksSwitchNamedWorkspace === 'function') void root.prksSwitchNamedWorkspace(String(row.workspaceId || ''));
            return;
        }
        if (kind === 'context') {
            const fn = CONTEXT_ACTIONS[row.actionId];
            closePalette({ restoreFocus: true });
            if (typeof fn === 'function') fn(row);
        }
    }

    function executeActive(execOpts) {
        if (!state.results.length) return;
        executeRow(state.results[state.activeIndex], execOpts);
    }

    function activateFromPointer(index, event) {
        if (!state.open) return;
        const idx = typeof index === 'number' ? index : parseInt(index, 10);
        if (!Number.isFinite(idx)) return;
        const e = event || {};
        state.activeIndex = idx;
        executeActive({
            backgroundTab:
                !!(e.ctrlKey || e.metaKey) &&
                !e.altKey &&
                state.navigationTarget !== 'new-tab' &&
                state.navigationTarget !== 'tile',
            tile: !!e.altKey && state.navigationTarget !== 'new-tab',
        });
    }

    function subscribeView(fn) {
        if (typeof fn !== 'function') return function () {};
        viewListeners.push(fn);
        return function () {
            const at = viewListeners.indexOf(fn);
            if (at >= 0) viewListeners.splice(at, 1);
        };
    }

    function clearCaches() {
        state.folderCache = null;
        state.personCache = null;
        state.groupCache = null;
        state.playlistCache = null;
        state.savedViewCache = null;
        state.conceptCache = null;
        state.positionCache = null;
        state.argumentCache = null;
        state.projectCache = null;
        state.noteCache = null;
        state.folderPromise = null;
        state.personPromise = null;
        state.groupPromise = null;
        state.playlistPromise = null;
        state.savedViewPromise = null;
        state.savedViewLoading = false;
        state.savedViewReloadDue = false;
        state.projectPromise = null;
        state.projectLoading = false;
        state.projectReloadDue = false;
        state.notePromise = null;
        state.noteLoading = false;
        state.noteReloadDue = false;
        state.conceptPromise = null;
        state.positionPromise = null;
        state.argumentPromise = null;
        state.failedSources = {};
        state.works = [];
        state.worksLoading = false;
    }

    function clearDebounce() {
        if (state.debounceTimer != null) {
            root.clearTimeout(state.debounceTimer);
            state.debounceTimer = null;
        }
    }

    /** One catalog read. `name` keys its failure, which its next read that succeeds clears. */
    function wrapCatalog(name, fn, assign) {
        const session = state.sessionGen;
        return Promise.resolve()
            .then(function () {
                return typeof fn === 'function' ? fn() : [];
            })
            .then(function (data) {
                if (!state.open || session !== state.sessionGen) return;
                const list = Array.isArray(data) ? data : [];
                delete state.failedSources[name];
                assign(list);
                publish();
                return list;
            })
            .catch(function (err) {
                if (!state.open || session !== state.sessionGen) return;
                state.failedSources[name] = true;
                // A catalog can name the records it still knows when the rest has no answer.
                const known = err && Array.isArray(err.known) ? err.known : [];
                assign(known);
                publish();
                return known;
            });
    }

    /* The catalogs a frontend-app records service owns. The palette shares
     * the service's query cache and hears its writes. */
    const WATCHED = {
        savedView: { records: 'prksSavedViewRecords', hears: 'onWrite' },
        project: { records: 'prksProjectRecords', hears: 'onChange' },
        note: { records: 'prksNoteRecords', hears: 'onChange' },
    };

    /** The list the palette holds is replaced when a read finishes, never cleared first. */
    function loadWatched(name) {
        const records = root[WATCHED[name].records];
        const list = records && typeof records.list === 'function'
            ? function () { return records.list(); }
            : null;
        const session = state.sessionGen;
        state[name + 'Loading'] = true;
        state[name + 'ReloadDue'] = false;
        state[name + 'Promise'] = wrapCatalog(name, list, function (v) { state[name + 'Cache'] = v; })
            .then(function (rows) {
                if (session !== state.sessionGen) return rows;
                state[name + 'Loading'] = false;
                if (state[name + 'ReloadDue'] && state.open) loadWatched(name);
                return rows;
            });
    }

    /**
     * A write anywhere on the page re-reads the open palette's list, so a
     * renamed or deleted record does not linger until it reopens. A write
     * during a read queues one more read after it settles; several such
     * writes still queue one.
     */
    function watchRecordWrites() {
        unwatchRecordWrites();
        Object.keys(WATCHED).forEach(function (name) {
            const records = root[WATCHED[name].records];
            const hear = records && records[WATCHED[name].hears];
            if (typeof hear !== 'function') return;
            state[name + 'Unwatch'] = hear.call(records, function () {
                if (!state.open || !state[name + 'Promise']) return;
                if (state[name + 'Loading']) state[name + 'ReloadDue'] = true;
                else loadWatched(name);
            });
        });
    }

    function unwatchRecordWrites() {
        Object.keys(WATCHED).forEach(function (name) {
            const stop = state[name + 'Unwatch'];
            state[name + 'Unwatch'] = null;
            if (typeof stop === 'function') stop();
        });
    }

    function ensureCatalogs() {
        if (state.scope === 'create') return;
        if (normalizeQuery(state.query).length < MIN_DYNAMIC_LEN) return;
        if (!state.folderPromise) {
            state.folderPromise = wrapCatalog('folder', root.fetchFolders, function (v) { state.folderCache = v; });
        }
        if (!state.personPromise) {
            state.personPromise = wrapCatalog('person', root.fetchPersons, function (v) { state.personCache = v; });
        }
        if (!state.groupPromise) {
            state.groupPromise = wrapCatalog('group', root.fetchPersonGroups, function (v) { state.groupCache = v; });
        }
        if (!state.playlistPromise) {
            const fetchPl = root.fetchPlaylists;
            state.playlistPromise = wrapCatalog('playlist', fetchPl, function (v) { state.playlistCache = v; });
        }
        if (!state.savedViewPromise) loadWatched('savedView');
        if (!state.projectPromise) loadWatched('project');
        if (!state.notePromise) loadWatched('note');
        if (!state.conceptPromise) {
            state.conceptPromise = wrapCatalog('concept', root.fetchConcepts, function (v) { state.conceptCache = v; });
        }
        if (!state.positionPromise) {
            state.positionPromise = wrapCatalog('position', root.fetchPositions, function (v) { state.positionCache = v; });
        }
        if (!state.argumentPromise) {
            state.argumentPromise = wrapCatalog('argument', root.fetchArguments, function (v) { state.argumentCache = v; });
        }
    }

    /** Whether the search also finds free Notes: `!n` with no limit for files. */
    function searchesNotes(query) {
        const codec = bangCodec();
        const clauses = codec ? codec.parseBangs(query).clauses : [];
        return clauses.length > 0 && clauses.every(function (clause) { return clause.kind === 'notes'; });
    }

    function noteRows(notes) {
        return notes.filter(function (note) { return note && note.id; }).slice(0, MAX_NOTES).map(function (note) {
            return {
                id: 'open-note-' + note.id,
                kind: 'open',
                entity: 'note',
                entityId: note.id,
                label: root.prksNoteName ? root.prksNoteName({ title: note.title, excerpt: note.excerpt }) : note.title,
                subtitle: '',
                icon: 'notebook-pen',
                hash: '#/notes/' + encodeURIComponent(note.id),
                section: 'open',
            };
        });
    }

    function loadWorks(query, gen) {
        const q = String(query || '').trim();
        if (state.scope === 'create' || normalizeQuery(q).length < MIN_DYNAMIC_LEN) {
            state.works = [];
            state.worksLoading = false;
            if (gen === state.queryGen) publish();
            return;
        }
        const fetchSearch = root.fetchSearch;
        if (typeof fetchSearch !== 'function') {
            state.works = [];
            state.worksLoading = false;
            if (gen === state.queryGen) publish();
            return;
        }
        state.worksLoading = true;
        if (gen === state.queryGen) publish();
        const errorOwner = {};
        Promise.all([
            fetchSearch(q, null, { any: '1', errorOwner: errorOwner }),
            searchesNotes(q) && root.fetchFoundFreeNotes ? root.fetchFoundFreeNotes(q, MAX_NOTES, { errorOwner: errorOwner }) : [],
        ])
            .then(function ([data, notes]) {
                if (gen !== state.queryGen) return;
                const error = root.prksConsumeApiError(errorOwner);
                if (error) throw new Error(error.message);
                const list = Array.isArray(data) ? data : [];
                const works = [];
                const found = recentFirst(list.filter(function (w) { return w && w.id; }), q);
                const n = Math.min(MAX_WORKS, found.length);
                for (let i = 0; i < n; i++) {
                    const w = found[i];
                    works.push({
                        id: 'open-work-' + w.id,
                        kind: 'open',
                        entity: 'work',
                        entityId: w.id,
                        label: String(w.title || 'Untitled'),
                        subtitle: workSubtitle(w),
                        icon: 'file-text',
                        hash: '#/works/' + encodeURIComponent(w.id),
                        section: 'open',
                    });
                }
                delete state.failedSources.works;
                state.works = works.concat(noteRows(notes));
                state.worksLoading = false;
                publish();
            })
            .catch(function () {
                if (gen !== state.queryGen) return;
                state.failedSources.works = true;
                state.works = [];
                state.worksLoading = false;
                publish();
            });
    }

    function scheduleWorks(query, gen) {
        clearDebounce();
        const wait = debounceMs();
        if (wait <= 0) {
            loadWorks(query, gen);
            return;
        }
        state.debounceTimer = root.setTimeout(function () {
            state.debounceTimer = null;
            loadWorks(query, gen);
        }, wait);
    }

    function applyQuery(raw) {
        state.query = String(raw || '');
        const codec = bangCodec();
        const found = codec && codec.bangChoices(state.query);
        if (!found || found.start !== state.bangDismissed) state.bangDismissed = null;
        runQuery();
    }

    function runQuery() {
        state.keyboardRowId = null;
        state.queryGen += 1;
        const gen = state.queryGen;
        state.works = [];
        clearDebounce();
        if (openBangs()) {
            state.worksLoading = false;
            publish();
            return;
        }
        ensureCatalogs();
        if (root.prksIdentifierRows) root.prksIdentifierRows.setQuery(state.query);
        publish();
        scheduleWorks(state.query, gen);
    }

    /** Escape closes the list of bangs first, and shows the results for the text as typed. */
    function dismissBangs() {
        const found = openBangs();
        if (!found) return false;
        state.bangDismissed = found.start;
        runQuery();
        return true;
    }

    function isMacPlatform() {
        try {
            const nav = root.navigator || {};
            const p = String(nav.platform || nav.userAgent || '');
            return /Mac|iPhone|iPad|iPod/.test(p);
        } catch (_e) {
            return false;
        }
    }

    function paletteOrientationText() {
        try {
            if (typeof root.prksWorkspaceSnapshot !== 'function') return '';
            const snap = root.prksWorkspaceSnapshot();
            if (!snap || !Array.isArray(snap.tabs)) return '';
            const focused = snap.tabs.find(function (t) {
                return t && String(t.id) === String(snap.focusedTabId);
            });
            const title = focused && (focused.title || focused.route);
            if (!title) return '';
            return T('palette.here', { title: String(title) });
        } catch (_e) {
            return '';
        }
    }

    function onPaletteKeydown(e) {
        if (e.isComposing || e.keyCode === 229) return;
        if (!state.open) return;
        const key = e.key;
        if (key === 'ArrowDown') {
            e.preventDefault();
            setActive(state.activeIndex + 1);
            return;
        }
        if (key === 'ArrowUp') {
            e.preventDefault();
            setActive(state.activeIndex - 1);
            return;
        }
        if (key === 'Home') {
            e.preventDefault();
            setActive(0);
            return;
        }
        if (key === 'End') {
            e.preventDefault();
            setActive(state.results.length - 1);
            return;
        }
        if (key === 'Tab' && !e.shiftKey && openBangs()) {
            e.preventDefault();
            executeActive();
            return;
        }
        if (key === 'Enter') {
            e.preventDefault();
            executeActive({
                backgroundTab: (e.ctrlKey || e.metaKey) && !e.altKey && state.navigationTarget !== 'new-tab',
                tile: (!e.ctrlKey && !e.metaKey && !!e.altKey) || (state.navigationTarget === 'tile' && !(e.ctrlKey || e.metaKey)),
            });
            return;
        }
        if (key === 'Escape') {
            if (confirmLayerOpen()) return;
            e.preventDefault();
            e.stopPropagation();
            if (!dismissBangs()) closePalette({ restoreFocus: true });
        }
    }

    function onDocumentKeydown(e) {
        if (e.isComposing || e.keyCode === 229) return;
        if (state.open) {
            if (e.key === 'Escape') {
                if (confirmLayerOpen()) return;
                e.preventDefault();
                e.stopPropagation();
                if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
                if (!dismissBangs()) closePalette({ restoreFocus: true });
                return;
            }
            if (isOpenShortcut(e)) {
                e.preventDefault();
            }
            return;
        }
        if (!isOpenShortcut(e)) return;
        if (shouldIgnoreShortcut(e)) return;
        if (isBlockingDialogOpen()) return;
        e.preventDefault();
        openPalette({ scope: 'all' });
    }

    function openPalette(options) {
        if (state.open && options && options.scope && options.scope !== state.scope) {
            closePalette({ restoreFocus: false });
        }
        if (isBlockingDialogOpen()) return false;
        const d = doc();
        if (!state.open) {
            state.prevFocus = d && d.activeElement ? d.activeElement : null;
        }
        state.open = true;
        state.sessionGen += 1;
        state.scope = options && options.scope === 'create' ? 'create' : 'all';
        state.navigationTarget =
            options && (options.navigationTarget === 'new-tab' || options.navigationTarget === 'tile') && state.scope !== 'create'
                ? options.navigationTarget
                : 'current';
        /* Split right/down from a specific focused Secondary leaf: {targetLeafTabId, axis,
         * placement}. Only meaningful together with navigationTarget 'tile'; ephemeral, never
         * persisted, cleared on close like every other palette session field. */
        state.splitPlacement =
            state.navigationTarget === 'tile' && options && options.splitPlacement && options.splitPlacement.targetLeafTabId
                ? options.splitPlacement
                : null;
        state.query = '';
        state.bangDismissed = null;
        state.keyboardRowId = null;
        state.activeIndex = 0;
        state.queryGen += 1;
        clearDebounce();
        clearCaches();
        watchRecordWrites();
        if (root.prksIdentifierRows) root.prksIdentifierRows.subscribe(function () { if (state.open) publish(); });
        watchActivity();
        publish();
        return true;
    }

    /** The copy of this browser shows at once; the list of the server takes its place when it comes. */
    function watchActivity() {
        const own = root.prksActivity;
        const pins = root.prksPins;
        if (state.activityUnwatch) return;
        const again = function () {
            if (state.open && !state.query.trim()) publish();
        };
        const stops = [own, pins].filter(Boolean).map(function (list) { return list.subscribe(again); });
        state.activityUnwatch = function () { stops.forEach(function (stop) { stop(); }); };
        if (own) void own.refresh();
    }

    function unwatchActivity() {
        if (state.activityUnwatch) state.activityUnwatch();
        state.activityUnwatch = null;
    }

    function closePalette(opts) {
        const restore = !opts || opts.restoreFocus !== false;
        const prev = state.prevFocus;
        state.sessionGen += 1;
        state.open = false;
        state.scope = 'all';
        state.navigationTarget = 'current';
        state.splitPlacement = null;
        state.query = '';
        state.bangDismissed = null;
        state.keyboardRowId = null;
        state.activeIndex = 0;
        state.prevFocus = null;
        state.emptyCreate = false;
        clearDebounce();
        clearCaches();
        unwatchRecordWrites();
        if (root.prksIdentifierRows) root.prksIdentifierRows.setQuery('');
        unwatchActivity();
        publish({ assemble: false });
        if (restore && prev && typeof prev.focus === 'function') {
            try {
                const d = doc();
                if (!d || !prev) return;
                if (typeof d.contains === 'function' && !d.contains(prev) && prev !== d.body) return;
                prev.focus();
            } catch (_e) {}
        }
    }

    function bindChrome() {
        const d = doc();
        if (!d) return;
        const launch = d.getElementById('prks-command-palette-launch');
        if (launch && launch.getAttribute('data-palette-bound') !== '1') {
            launch.setAttribute('data-palette-bound', '1');
            launch.addEventListener('click', function () {
                openPalette({ scope: 'all' });
            });
        }
    }

    function init() {
        if (state.inited) return;
        state.inited = true;
        bindChrome();
        const d = doc();
        if (d && d.addEventListener) d.addEventListener('keydown', onDocumentKeydown, true);
    }

    function resetForTests() {
        closePalette({ restoreFocus: false });
        state.inited = false;
        state.queryGen = 0;
        state.sessionGen = 0;
        state.results = [];
        state.navigationTarget = 'current';
        state.splitPlacement = null;
    }

    const api = {
        PRKS_PALETTE_COMMANDS: COMMANDS,
        PRKS_PALETTE_MAX_OPTIONS: MAX_OPTIONS,
        PRKS_PALETTE_MAX_WORKS: MAX_WORKS,
        PRKS_PALETTE_MAX_FOLDERS: MAX_FOLDERS,
        PRKS_PALETTE_MAX_SAVED_VIEWS: MAX_SAVED_VIEWS,
        prksPaletteNormalizeQuery: normalizeQuery,
        prksPaletteScoreCommand: scoreCommand,
        prksPaletteFilterCommands: filterCommands,
        prksPaletteSearchHash: searchHash,
        prksPaletteSearchCommands: searchCommands,
        prksPaletteShouldIgnoreShortcut: shouldIgnoreShortcut,
        prksPaletteIsBlockedByDialog: isBlockingDialogOpen,
        prksPaletteSplitEmptyMessage: splitPaletteEmptyMessage,
        prksPaletteFindNonTileableMatch: findMatchedNonTileableDestination,
        prksOpenCommandPalette: openPalette,
        prksCloseCommandPalette: function () {
            closePalette({ restoreFocus: true });
        },
        prksCommandPaletteView: function () {
            return state.view || freezeView(currentView());
        },
        prksCommandPaletteSubscribe: subscribeView,
        prksCommandPaletteActivateFromPointer: activateFromPointer,
        prksCommandPaletteIsOpen: function () {
            return !!state.open;
        },
        prksCommandPaletteScope: function () {
            return state.scope;
        },
        prksCommandPaletteSplitPlacement: function () {
            return state.splitPlacement;
        },
        prksCommandPaletteGetResults: function () {
            return state.results.slice();
        },
        prksCommandPaletteGetActiveIndex: function () {
            return state.activeIndex;
        },
        prksCommandPaletteSetQuery: applyQuery,
        prksCommandPaletteExecuteActive: executeActive,
        prksCommandPaletteClearSearches: function () {
            if (root.prksActivity) root.prksActivity.clearSearches();
        },
        prksCommandPaletteHandleKey: onPaletteKeydown,
        prksCommandPaletteHandleDocumentKey: onDocumentKeydown,
        prksInitCommandPalette: init,
        prksCommandPaletteResetForTests: resetForTests,
    };

    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : typeof global !== 'undefined' ? global : this);
