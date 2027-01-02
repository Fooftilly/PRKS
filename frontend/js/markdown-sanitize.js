/**
 * Research-notes Markdown preview sanitizer.
 *
 * Last HTML-producing transform before the notes editor shows preview markup.
 * Raw Markdown stays canonical storage; this module only sanitizes rendered HTML.
 */
(function () {
    'use strict';

    var PRKS_PREVIEW_UNAVAILABLE_HTML =
        '<p class="prks-inline-message prks-inline-message--error">Markdown preview unavailable.</p>';

    var PRKS_WIKI_CLASS_A = Object.freeze({
        'wiki-link-internal': true,
        'wiki-link-pdf-ann': true,
        'prks-place': true,
        'prks-place--page': true,
        'prks-place--region': true,
        'prks-place--time': true,
        'prks-place--file': true,
        'prks-place--text': true,
        'prks-place--tour': true,
    });
    var PRKS_WIKI_CLASS_SPAN = Object.freeze({
        'wiki-link-unresolved': true,
    });
    var PRKS_SAFE_SCHEMES_A = Object.freeze({ http: true, https: true, mailto: true });
    var PRKS_SAFE_SCHEMES_IMG = Object.freeze({ http: true, https: true });

    var PRKS_PREVIEW_SANITIZE_CONFIG = Object.freeze({
        ALLOWED_TAGS: Object.freeze([
            'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span',
            'blockquote', 'pre', 'code', 'em', 'strong', 'del', 'mark', 'ul', 'ol', 'li', 'a', 'img',
            'table', 'thead', 'tbody', 'tr', 'th', 'td',
        ]),
        ALLOWED_ATTR: Object.freeze([
            'href', 'title', 'src', 'alt', 'target', 'rel', 'align', 'start',
            'class', 'data-pdf-ann-id', 'data-passage-id', 'data-prks-place',
        ]),
        ALLOWED_NAMESPACES: Object.freeze(['http://www.w3.org/1999/xhtml']),
        ALLOW_DATA_ATTR: false,
        ALLOW_ARIA_ATTR: false,
        ALLOW_UNKNOWN_PROTOCOLS: false,
        FORBID_TAGS: Object.freeze([
            'style', 'form', 'input', 'button', 'textarea', 'select', 'option', 'template',
        ]),
        FORBID_ATTR: Object.freeze(['style', 'id', 'name', 'srcdoc', 'formaction']),
        SANITIZE_DOM: true,
        RETURN_DOM_FRAGMENT: false,
        IN_PLACE: false,
    });

    function prksTrimUriControls(value) {
        var s = String(value == null ? '' : value);
        var start = 0;
        var end = s.length;
        while (start < end && s.charCodeAt(start) <= 32) start += 1;
        while (end > start && s.charCodeAt(end - 1) <= 32) end -= 1;
        return s.slice(start, end);
    }

    function prksStripControls(value) {
        var out = '';
        for (var i = 0; i < value.length; i += 1) {
            if (value.charCodeAt(i) > 32) out += value.charAt(i);
        }
        return out;
    }

    function prksIsAuthorityForm(trimmed) {
        return (
            trimmed.indexOf('//') === 0 ||
            trimmed.indexOf('\\\\') === 0 ||
            trimmed.indexOf('/\\') === 0 ||
            trimmed.indexOf('\\/') === 0
        );
    }

    function prksUriScheme(trimmed) {
        var colon = trimmed.indexOf(':');
        if (colon <= 0) return '';
        var scheme = prksStripControls(trimmed.slice(0, colon)).toLowerCase();
        if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) return '';
        return scheme;
    }

    function prksUriIsAllowed(value, allowedSchemes) {
        var trimmed = prksTrimUriControls(value);
        if (!trimmed) return false;
        if (prksIsAuthorityForm(trimmed)) return false;
        var scheme = prksUriScheme(trimmed);
        if (!scheme) return true;
        return allowedSchemes[scheme] === true;
    }

    /*
     * PRKS serves every image itself (CSP img-src 'self'): an http(s) image is
     * loaded as the Library's saved copy (GET /api/remote-images, #1351), never
     * from the other site. Returns that route for a public-looking http(s)
     * URL, the URL itself when it is this page's own origin, else ''. The
     * server decides what it serves and fetches (only https).
     */
    var PRKS_REMOTE_IMAGE_ROUTE = '/api/remote-images?url=';

    // The server bounds a source URL in UTF-8 bytes, not UTF-16 units.
    function prksUtf8Length(text) {
        if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
        return unescape(encodeURIComponent(text)).length;
    }

    function prksPageOrigin() {
        try {
            var loc = typeof window !== 'undefined' && window.location;
            return loc && loc.origin && loc.origin !== 'null' ? loc.origin : '';
        } catch (_err) {
            return '';
        }
    }

    function prksRemoteImageSrc(value) {
        var trimmed = prksTrimUriControls(value);
        if (!trimmed || prksUtf8Length(trimmed) > 2048) return '';
        var parsed;
        try {
            parsed = new URL(trimmed);
        } catch (_err) {
            return '';
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        if (parsed.username || parsed.password || !parsed.hostname) return '';
        if (prksPageOrigin() && parsed.origin === prksPageOrigin()) return trimmed;
        // A browser never sends a fragment when it loads an image, and the
        // server saves the copy under the URL without one.
        var hash = trimmed.indexOf('#');
        var source = hash === -1 ? trimmed : trimmed.slice(0, hash);
        // `figure=1` lets the service worker keep this copy for offline
        // reading (a Work thumbnail, mapped elsewhere, has none).
        return PRKS_REMOTE_IMAGE_ROUTE + encodeURIComponent(source) + '&figure=1';
    }

    function prksClassTokens(node) {
        var raw = node.getAttribute('class');
        if (!raw) return [];
        return String(raw).split(/\s+/).filter(Boolean);
    }

    function prksHasClass(node, token) {
        var tokens = prksClassTokens(node);
        for (var i = 0; i < tokens.length; i += 1) {
            if (tokens[i] === token) return true;
        }
        return false;
    }

    function prksAfterSanitizeAttributesHook(node) {
        if (!node || node.nodeType !== 1) return;
        var tag = String(node.nodeName || '').toLowerCase();

        if (tag !== 'a' && node.hasAttribute('href')) node.removeAttribute('href');
        if (tag !== 'img' && node.hasAttribute('src')) node.removeAttribute('src');
        if (tag !== 'a' && node.hasAttribute('target')) node.removeAttribute('target');
        if (tag !== 'a' && node.hasAttribute('rel')) node.removeAttribute('rel');

        if (tag === 'a' && node.hasAttribute('href')) {
            if (!prksUriIsAllowed(node.getAttribute('href'), PRKS_SAFE_SCHEMES_A)) {
                node.removeAttribute('href');
            }
        }
        if (tag === 'img' && node.hasAttribute('src')) {
            var imgSrc = node.getAttribute('src');
            if (!prksUriIsAllowed(imgSrc, PRKS_SAFE_SCHEMES_IMG)) {
                node.removeAttribute('src');
            } else if (prksUriScheme(prksTrimUriControls(imgSrc))) {
                // An absolute http(s) figure: the saved copy, or nothing.
                var saved = prksRemoteImageSrc(imgSrc);
                if (saved) node.setAttribute('src', saved);
                else node.removeAttribute('src');
            }
        }
        /* The page shows it large (`openNotePicture`). A picture in a link opens the link. */
        if (tag === 'img' && node.hasAttribute('src') && !(node.closest && node.closest('a'))) {
            var name = node.getAttribute('alt');
            node.setAttribute('role', 'button');
            node.setAttribute('tabindex', '0');
            node.setAttribute('aria-label', name
                ? prksI18n.t('components.workPreview.enlargeNamed', { name: name })
                : prksI18n.t('components.workPreview.enlarge'));
        }

        var allowedClass = tag === 'a' ? PRKS_WIKI_CLASS_A : tag === 'span' ? PRKS_WIKI_CLASS_SPAN : null;
        if (node.hasAttribute('class')) {
            var kept = [];
            if (allowedClass) {
                var tokens = prksClassTokens(node);
                for (var i = 0; i < tokens.length; i += 1) {
                    if (allowedClass[tokens[i]]) kept.push(tokens[i]);
                }
            }
            if (kept.length) node.setAttribute('class', kept.join(' '));
            else node.removeAttribute('class');
            // The card of a link that leads nowhere opens from the keyboard too.
            if (tag === 'span' && kept.length) {
                node.setAttribute('role', 'button');
                node.setAttribute('tabindex', '0');
            }
        }

        if (!(tag === 'a' && prksHasClass(node, 'wiki-link-pdf-ann'))) {
            node.removeAttribute('data-pdf-ann-id');
            node.removeAttribute('data-passage-id');
        }

        if (node.hasAttribute('data-prks-place')) {
            if (!(tag === 'a' && prksHasClass(node, 'prks-place') && /^[\w=:.,&-]{1,64}$/.test(node.getAttribute('data-prks-place')))) {
                node.removeAttribute('data-prks-place');
            }
        }

        if (tag === 'a' && node.hasAttribute('target')) {
            if (node.getAttribute('target') !== '_blank') {
                node.removeAttribute('target');
            } else {
                node.setAttribute('rel', 'noopener noreferrer');
            }
        }
    }

    var purifier = null;
    if (
        typeof window !== 'undefined' &&
        window.DOMPurify &&
        window.DOMPurify.isSupported === true &&
        typeof window.DOMPurify.sanitize === 'function' &&
        typeof window.DOMPurify.addHook === 'function'
    ) {
        try {
            window.DOMPurify.addHook('afterSanitizeAttributes', prksAfterSanitizeAttributesHook);
            purifier = window.DOMPurify;
        } catch (_e) {
            purifier = null;
        }
    }

    window.prksRemoteImageSrc = prksRemoteImageSrc;

    window.prksSanitizeMarkdownPreviewHtml = function (html) {
        if (html == null || html === '') return '';
        if (!purifier) return PRKS_PREVIEW_UNAVAILABLE_HTML;
        try {
            return purifier.sanitize(html, PRKS_PREVIEW_SANITIZE_CONFIG);
        } catch (_e) {
            return PRKS_PREVIEW_UNAVAILABLE_HTML;
        }
    };
})();
