/**
 * Lucide icon helpers for PRKS (vanilla JS + UMD lucide.createIcons).
 * Use prksIcon() in HTML strings; call prksRefreshIcons() after dynamic innerHTML.
 */
(function (global) {
    'use strict';

    /** Semantic aliases used across the app (value = Lucide icon name). */
    const PRKS_ICON = {
        search: 'search',
        plus: 'plus',
        folder: 'folder',
        folders: 'folders',
        inbox: 'inbox',
        clock: 'clock',
        library: 'library',
        clapperboard: 'clapperboard',
        users: 'users',
        user: 'user',
        penLine: 'pen-line',
        filePen: 'file-pen',
        clipboardList: 'clipboard-list',
        languages: 'languages',
        bookOpen: 'book-open',
        book: 'book',
        bookMarked: 'book-marked',
        link: 'link',
        filePlus: 'file-plus',
        settings: 'settings',
        menu: 'menu',
        info: 'info',
        fileText: 'file-text',
        play: 'play',
        chevronDown: 'chevron-down',
        chevronUp: 'chevron-up',
        chevronRight: 'chevron-right',
        chevronLeft: 'chevron-left',
        copy: 'copy',
        x: 'x',
        trash: 'trash-2',
        arrowRight: 'arrow-right',
        arrowUp: 'arrow-up',
        arrowDown: 'arrow-down',
        pencil: 'pencil',
        check: 'check',
        bookmark: 'bookmark',
    };

    function prksTagSearchIconHtml() {
        return `<span class="tag-add-shell__icon">${prksIcon('search')}</span>`;
    }

    function prksTagPlusIconHtml() {
        return `<span class="tag-add-shell__icon">${prksIcon('plus')}</span>`;
    }

    /** The icon of a folder or a Project in its own color and symbol, or `fallback`, the icon of its kind. */
    function prksRecordIcon(record, fallback, options) {
        const named = (value) => (/^[a-z-]+$/.test(value || '') ? value : '');
        const icon = prksIcon(named(record && record.symbol) || fallback, options);
        const color = named(record && record.color);
        return color ? `<span data-prks-color="${color}" aria-hidden="true">${icon}</span>` : icon;
    }

    function prksPageHeaderIconHtml(name, record) {
        return prksRecordIcon(record, name, { size: 22, className: 'prks-page-header-icon' });
    }

    /** Same Lucide keys as sidebar People role filters (app-shell catalog). */
    const PRKS_ROLE_TYPE_ICON = {
        Author: 'penLine',
        Editor: 'filePen',
        Reviewer: 'clipboardList',
        Translator: 'languages',
        Introduction: 'bookMarked',
        Foreword: 'bookOpen',
        Afterword: 'book',
        Interviewee: 'mic',
        Interviewer: 'messagesSquare',
        Recipient: 'mail',
        Mentioned: 'user',
    };

    /** Progress/status icon mapping used in sidebar, badges, segmented controls. */
    const PRKS_PROGRESS_STATUS_ICON = {
        'Not Started': 'circle',
        Planned: 'clipboard-list',
        'In Progress': 'play',
        Paused: 'pause',
        Completed: 'check',
    };

    function prksRoleTypeIconHtml(roleType, opts) {
        const key = PRKS_ROLE_TYPE_ICON[String(roleType || '').trim()];
        return key ? prksIcon(key, opts) : '';
    }

    function prksRoleTypeShortLabel(roleType) {
        return String(roleType || '').trim();
    }

    function prksProgressStatusIconHtml(status, opts) {
        const key = String(status || '').trim();
        const iconName = PRKS_PROGRESS_STATUS_ICON[key];
        if (!iconName) return '';
        return prksIcon(iconName, opts);
    }

    function prksResolveIconName(name) {
        if (!name) return '';
        if (PRKS_ICON[name] != null) return PRKS_ICON[name];
        return String(name);
    }

    /**
     * @param {string} name Lucide icon name or PRKS_ICON key
     * @param {{ className?: string, size?: number|'sm'|'md'|'lg'|'ribbon'|'nav' }} [opts]
     * @returns {string}
     */
    function prksIcon(name, opts) {
        const o = opts && typeof opts === 'object' ? opts : {};
        const lucideName = prksResolveIconName(name);
        if (!lucideName) return '';
        const parts = ['prks-icon'];
        if (o.className) parts.push(String(o.className));
        if (o.size === 'sm') parts.push('prks-icon--sm');
        else if (o.size === 'md') parts.push('prks-icon--md');
        else if (o.size === 'lg') parts.push('prks-icon--lg');
        else if (o.size === 'ribbon') parts.push('prks-icon--ribbon');
        else if (o.size === 'nav') parts.push('prks-icon--nav');
        else if (o.size === 'navSub') parts.push('prks-icon--nav-sub');
        if (typeof o.size === 'number' && o.size > 0) {
            parts.push(prksCssVarClass('--prks-icon-size', o.size + 'px'));
        }
        const cls = parts.join(' ');
        return (
            `<i data-lucide="${lucideName}" class="${cls}" aria-hidden="true"></i>`
        );
    }

    /**
     * SVG data URI for Cytoscape background-image. Empty when Lucide/DOM missing.
     * @param {string} name Lucide icon name or PRKS_ICON key
     * @param {string} [stroke] CSS color
     * @returns {string}
     */
    function prksLucideSvgDataUri(name, stroke) {
        const lucide = global.lucide;
        if (typeof document === 'undefined' || !lucide || typeof lucide.createElement !== 'function') {
            return '';
        }
        const lucideName = prksResolveIconName(name);
        const pascal = String(lucideName)
            .split('-')
            .map(function (part) {
                return part ? part.charAt(0).toUpperCase() + part.slice(1) : '';
            })
            .join('');
        const iconNode = (lucide.icons && lucide.icons[pascal]) || lucide[pascal];
        if (!iconNode) return '';
        let svg = null;
        try {
            svg = lucide.createElement(iconNode, {
                xmlns: 'http://www.w3.org/2000/svg',
                width: '64',
                height: '64',
                viewBox: '-3 -3 30 30',
                stroke: stroke || 'currentColor',
                fill: 'none',
                'stroke-width': '2.4',
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
            });
        } catch (_e) {
            return '';
        }
        if (!svg || !svg.outerHTML) return '';
        return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML); // i18n-exempt: data URI
    }

    /** Replace every data-lucide placeholder in the document with an SVG. */
    function prksRefreshIcons() {
        const lucide = global.lucide;
        if (!lucide || typeof lucide.createIcons !== 'function') return;
        // Lucide redraws every icon under its root, so give it each
        // placeholder's parent, not the document.
        const parents = new Set();
        document.querySelectorAll('[data-lucide]:not(svg)').forEach(function (el) {
            if (el.parentNode) parents.add(el.parentNode);
        });
        if (!parents.size) return;
        const attrs = {
            'stroke-width': 2,
            'aria-hidden': 'true',
        };
        /* Lucide copies every placeholder attribute onto the new <svg> with
         * setAttribute, and the CSP refuses a style attribute set that way.
         * A style the app gave the placeholder through CSSOM (a folder's
         * colour, say) is carried across through CSSOM instead. */
        const carried = [];
        document.querySelectorAll('[data-lucide][style]').forEach(function (el) {
            el.setAttribute('data-prks-icon-style', String(carried.length));
            carried.push(el.style.cssText);
            el.removeAttribute('style');
        });
        try {
            parents.forEach(function (root) {
                if (root.isConnected) lucide.createIcons({ root, attrs });
            });
        } finally {
            if (carried.length) {
                document.querySelectorAll('[data-prks-icon-style]').forEach(function (el) {
                    const css = carried[Number(el.getAttribute('data-prks-icon-style'))];
                    el.removeAttribute('data-prks-icon-style');
                    if (css) el.style.cssText = css;
                });
            }
        }
    }


    /* PRKS's Content-Security-Policy refuses inline style attributes (#1305,
     * ZAP 10055). A per-element custom property therefore travels as a
     * generated class whose single rule lives in a constructable stylesheet:
     * CSSOM is not inline style. The value is set with setProperty and never
     * parsed as CSS text, and `important` keeps the precedence the inline
     * attribute had over ordinary rules. */
    const cssVarClasses = new Map();
    let cssVarSheet = null;
    function prksCssVarClass(name, value) {
        if (!/^--[a-z][a-z0-9-]*$/.test(String(name))) throw new Error('Invalid custom property name.');
        const v = String(value == null ? '' : value);
        const key = name + '\n' + v;
        const known = cssVarClasses.get(key);
        if (known) return known;
        // Without constructable stylesheets there is no CSP-safe way to set
        // the value: return no class, and the element keeps its CSS default.
        if (typeof document === 'undefined' || typeof CSSStyleSheet !== 'function' ||
            !Array.isArray(document.adoptedStyleSheets)) return '';
        const cls = 'prks-var-' + (cssVarClasses.size + 1);
        if (!cssVarSheet) {
            cssVarSheet = new CSSStyleSheet();
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, cssVarSheet];
        }
        const index = cssVarSheet.insertRule('.' + cls + '{}', cssVarSheet.cssRules.length);
        cssVarSheet.cssRules[index].style.setProperty(name, v, 'important');
        cssVarClasses.set(key, cls);
        return cls;
    }

    global.PRKS_ICON = PRKS_ICON;
    global.prksCssVarClass = prksCssVarClass;
    global.PRKS_ROLE_TYPE_ICON = PRKS_ROLE_TYPE_ICON;
    global.PRKS_PROGRESS_STATUS_ICON = PRKS_PROGRESS_STATUS_ICON;
    global.prksIcon = prksIcon;
    global.prksRoleTypeIconHtml = prksRoleTypeIconHtml;
    global.prksRoleTypeShortLabel = prksRoleTypeShortLabel;
    global.prksProgressStatusIconHtml = prksProgressStatusIconHtml;
    global.prksRefreshIcons = prksRefreshIcons;
    global.prksTagSearchIconHtml = prksTagSearchIconHtml;
    global.prksTagPlusIconHtml = prksTagPlusIconHtml;
    global.prksRecordIcon = prksRecordIcon;
    global.prksPageHeaderIconHtml = prksPageHeaderIconHtml;
    global.prksLucideSvgDataUri = prksLucideSvgDataUri;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => prksRefreshIcons());
    } else {
        prksRefreshIcons();
    }
})(typeof window !== 'undefined' ? window : globalThis);
