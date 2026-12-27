/**
 * What a Details editor says while it has no base to edit against: nothing at
 * first, that it is loading when the read takes longer, then why there is
 * none. It says "offline" only when PRKS cannot be reached.
 */
(function (root) {
    'use strict';

    const SAY_LOADING_AFTER_MS = 300;

    /** Runs `read` as the editor's base read; `repaint` shows a slow one. The newest read owns `state.loading`. */
    async function reading(state, repaint, read) {
        const own = state.loading = { shown: !!(state.loading && state.loading.shown) };
        const timer = setTimeout(function () {
            if (state.loading !== own || own.shown) return;
            own.shown = true;
            repaint();
        }, SAY_LOADING_AFTER_MS);
        try {
            return await read();
        } finally {
            clearTimeout(timer);
            if (state.loading === own) state.loading = null;
        }
    }

    /** The text now, of the message keys `loading`, `loadFailed` and `unavailable` (offline). */
    function missingText(state, keys) {
        const t = root.prksI18n.t;
        if (state.loading && !state.loading.shown) return '';
        if (typeof root.prksOfflineRuntimeState !== 'function' || root.prksOfflineRuntimeState() !== 'online') return t(keys.unavailable);
        return t(state.loading ? keys.loading : keys.loadFailed);
    }

    const api = { reading, missingText };
    root.prksEditorBase = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window === 'undefined' ? globalThis : window);
