/**
 * Where the Research Graph draws its records: a deterministic arrangement, and
 * the records a person moved by hand, kept on this device for each account.
 */
(function (root) {
    'use strict';

    const STORE_PREFIX = 'prks.researchGraph.layout.v1:';
    const MODES = ['network', 'hierarchy'];
    const MAX_MOVED = 2000;

    const COLUMN = 150;
    const ROW = 130;
    const COMPONENT_GAP = 110;
    const LOOSE_ROW = 80;
    const LOOSE_PADDING = 40;

    function byText(a, b) {
        return a < b ? -1 : a > b ? 1 : 0;
    }

    /** [upper, lower] of an edge: what it is about stands above it. */
    function endsFromTop(edge) {
        return edge.type === 'argument_source' ? [edge.source, edge.target] : [edge.target, edge.source];
    }

    function neighbourMap(ids, edges) {
        const near = new Map(ids.map(id => [id, []]));
        for (const edge of edges) {
            if (edge.source === edge.target || !near.has(edge.source) || !near.has(edge.target)) continue;
            near.get(edge.source).push(edge.target);
            near.get(edge.target).push(edge.source);
        }
        return near;
    }

    /** The connected parts, each a list of node ids, in an order that depends on the ids alone. */
    function connectedParts(ids, near) {
        const seen = new Set();
        const parts = [];
        for (const start of ids) {
            if (seen.has(start)) continue;
            seen.add(start);
            const part = [start];
            for (let i = 0; i < part.length; i++) {
                for (const next of near.get(part[i])) {
                    if (seen.has(next)) continue;
                    seen.add(next);
                    part.push(next);
                }
            }
            parts.push(part.sort(byText));
        }
        return parts;
    }

    /** The longest way down from a node with nothing above it. An edge that closes a cycle does not count. */
    function levelsOf(part, edges) {
        const above = new Map(part.map(id => [id, []]));
        for (const edge of edges) {
            const [upper, lower] = endsFromTop(edge);
            if (upper !== lower && above.has(upper) && above.has(lower)) above.get(lower).push(upper);
        }
        above.forEach(list => list.sort(byText));
        const levels = new Map();
        const open = new Set();
        for (const start of part) {
            const stack = [start];
            while (stack.length) {
                const id = stack[stack.length - 1];
                if (levels.has(id)) {
                    stack.pop();
                    continue;
                }
                open.add(id);
                const waiting = above.get(id).filter(upper => !levels.has(upper) && !open.has(upper));
                if (waiting.length) {
                    stack.push(waiting[0]);
                    continue;
                }
                levels.set(id, above.get(id).reduce((level, upper) =>
                    (levels.has(upper) ? Math.max(level, levels.get(upper) + 1) : level), 0));
                open.delete(id);
                stack.pop();
            }
        }
        return levels;
    }

    function mean(values) {
        return values.reduce((sum, value) => sum + value, 0) / values.length;
    }

    /** Rows from top to bottom, each record as near as its row allows to the records it belongs to. */
    function hierarchyPart(part, edges, near) {
        const levels = levelsOf(part, edges);
        const rows = [];
        for (const id of part) (rows[levels.get(id)] = rows[levels.get(id)] || []).push(id);
        const x = new Map();
        rows.forEach(row => row.forEach((id, i) => x.set(id, (i - (row.length - 1) / 2) * COLUMN)));
        const place = function (row, isNear) {
            const wanted = new Map(row.map(id => {
                const others = near.get(id).filter(other => isNear(levels.get(other), levels.get(id)));
                return [id, others.length ? mean(others.map(other => x.get(other))) : x.get(id)];
            }));
            row.sort((a, b) => wanted.get(a) - wanted.get(b) || byText(a, b));
            let last = -Infinity;
            for (const id of row) {
                last = Math.max(wanted.get(id), last + COLUMN);
                x.set(id, last);
            }
            const shift = mean(row.map(id => wanted.get(id) - x.get(id)));
            row.forEach(id => x.set(id, x.get(id) + shift));
        };
        for (let sweep = 0; sweep < 4; sweep++) {
            rows.forEach(row => place(row, (other, own) => other < own));
            rows.slice().reverse().forEach(row => place(row, (other, own) => other > own));
        }
        return new Map(part.map(id => [id, { x: x.get(id), y: levels.get(id) * ROW }]));
    }

    /** Distinct start places, so the force layout needs no random ones. */
    function spiral(part) {
        return new Map(part.map((id, i) => [id, {
            x: 60 * Math.sqrt(i) * Math.cos(i * 2.399963),
            y: 60 * Math.sqrt(i) * Math.sin(i * 2.399963),
        }]));
    }

    function boxOf(places) {
        const xs = Array.from(places.values(), place => place.x);
        const ys = Array.from(places.values(), place => place.y);
        const x1 = xs.reduce((a, b) => Math.min(a, b));
        const y1 = ys.reduce((a, b) => Math.min(a, b));
        return { x1, y1, w: xs.reduce((a, b) => Math.max(a, b)) - x1, h: ys.reduce((a, b) => Math.max(a, b)) - y1 };
    }

    /**
     * Places for `nodes`: `{ places: Map(id -> {x, y}), loose }`. `loose` is the block next to the map that
     * holds the records without a relationship (`{ x, y, width, height, ids }`), or null.
     * `force(ids, start)` returns the places of one connected part for the network mode.
     */
    function arrange(nodes, edges, mode, force) {
        const labels = new Map(nodes.map(node => [node.id, String(node.type) + '\n' + String(node.label || '')]));
        const ids = Array.from(labels.keys()).sort(byText);
        const near = neighbourMap(ids, edges);
        const parts = connectedParts(ids.filter(id => near.get(id).length), near).map(part => {
            const places = mode === 'hierarchy' ? hierarchyPart(part, edges, near) : force(part, spiral(part));
            return { places, box: boxOf(places), first: part[0] };
        });
        parts.sort((a, b) => b.places.size - a.places.size || byText(a.first, b.first));

        const places = new Map();
        const area = parts.reduce((sum, part) =>
            sum + (part.box.w + COMPONENT_GAP) * (part.box.h + COMPONENT_GAP), 0);
        const shelf = Math.max(Math.sqrt(area) * 1.5, parts.length ? parts[0].box.w : 0);
        let left = 0;
        let top = 0;
        let height = 0;
        let width = 0;
        for (const part of parts) {
            if (left > 0 && left + part.box.w > shelf) {
                left = 0;
                top += height + COMPONENT_GAP;
                height = 0;
            }
            part.places.forEach((place, id) => {
                places.set(id, { x: left + place.x - part.box.x1, y: top + place.y - part.box.y1 });
            });
            width = Math.max(width, left + part.box.w);
            height = Math.max(height, part.box.h);
            left += part.box.w + COMPONENT_GAP;
        }

        const alone = ids.filter(id => !near.get(id).length)
            .sort((a, b) => byText(labels.get(a), labels.get(b)) || byText(a, b));
        if (!alone.length) return { places, loose: null };
        // Panes are wider than high, so a tall map gets the block at its side.
        const mapHeight = top + height;
        const beside = mapHeight > width;
        const square = Math.ceil(Math.sqrt(alone.length));
        const columns = beside ? square : Math.min(alone.length, Math.max(square, Math.floor(width / COLUMN) + 1));
        const rowsNeeded = Math.ceil(alone.length / columns);
        const spanX = (columns - 1) * COLUMN;
        const spanY = (rowsNeeded - 1) * LOOSE_ROW;
        const x1 = beside ? width + 2 * COLUMN : (width - spanX) / 2;
        const y1 = beside ? (mapHeight - spanY) / 2 : parts.length ? mapHeight + ROW + LOOSE_PADDING : 0;
        alone.forEach((id, i) => {
            places.set(id, { x: x1 + (i % columns) * COLUMN, y: y1 + Math.floor(i / columns) * LOOSE_ROW });
        });
        return {
            places,
            loose: {
                ids: alone,
                x: x1 + spanX / 2,
                y: y1 + spanY / 2 + 8,
                width: columns * COLUMN,
                height: spanY + 2 * LOOSE_PADDING,
            },
        };
    }

    function overlap(a, b) {
        return Math.abs(a.x - b.x) < COLUMN / 2 && Math.abs(a.y - b.y) < 60;
    }

    /** The nearest place around `place`, in whole columns and rows, that no record takes. */
    function freePlaceNear(place, taken) {
        for (let ring = 1; ; ring++) {
            for (let row = ring; row >= -ring; row--) {
                for (let column = 0; column <= ring; column++) {
                    if (Math.max(Math.abs(row), column) !== ring) continue;
                    for (const side of column ? [1, -1] : [1]) {
                        const next = { x: place.x + side * column * COLUMN, y: place.y + row * LOOSE_ROW };
                        if (!taken.some(other => overlap(next, other))) return next;
                    }
                }
            }
        }
    }

    /**
     * The block around its records at `places`. A record that a person took out of the block (`moved`) is not
     * one of them, because a block that follows it would reach over the records with relationships.
     */
    function blockAt(loose, places, moved) {
        const ids = loose ? loose.ids.filter(id => {
            const place = moved.get(id);
            return !place || (Math.abs(place.x - loose.x) <= loose.width / 2 &&
                Math.abs(place.y - loose.y) <= loose.height / 2);
        }) : [];
        if (!ids.length) return null;
        const xs = ids.map(id => places.get(id).x);
        const ys = ids.map(id => places.get(id).y);
        const [left, right] = [Math.min(...xs), Math.max(...xs)];
        const [top, bottom] = [Math.min(...ys), Math.max(...ys)];
        return {
            ids,
            x: (left + right) / 2,
            y: (top + bottom) / 2 + 8,
            width: right - left + COLUMN,
            height: bottom - top + 2 * LOOSE_PADDING,
        };
    }

    /**
     * Puts the records of `moved` (Map(id -> {x, y})) where a person left them. A record that the arrangement
     * put on one of those places goes to a free one near it.
     */
    function withMoved(plan, moved) {
        const places = new Map(plan.places);
        const held = [];
        moved.forEach((place, id) => {
            if (!places.has(id)) return;
            places.set(id, place);
            held.push(place);
        });
        plan.places.forEach((place, id) => {
            if (moved.has(id) || !held.some(other => overlap(place, other))) return;
            places.delete(id);
            places.set(id, freePlaceNear(place, Array.from(places.values())));
        });
        return { places, loose: blockAt(plan.loose, places, moved) };
    }

    /**
     * The names that can be drawn: Map(id -> 'below' | 'above'), the side of the record that has room. `names` is a
     * list of `{ id, box, record: {x, y, r}, rank }` with the box of the name below its record. A name with a higher rank (compared part by part) takes its place first. No name covers another one, a record or one
     * of the boxes in `held`.
     */
    function namesThatFit(names, gap, held) {
        const inOrder = names.slice().sort((a, b) => {
            const part = a.rank.findIndex((value, i) => value !== b.rank[i]);
            return part < 0 ? byText(a.id, b.id) : b.rank[part] - a.rank[part];
        });
        const taken = names.map(({ id, record: { x, y, r } }) => ({ id, x1: x - r, x2: x + r, y1: y - r, y2: y + r }))
            .concat(held);
        const fits = new Map();
        for (const { id, box: { x1, x2, y1, y2 }, record: { y } } of inOrder) {
            const sides = { below: { id, x1, x2, y1, y2 }, above: { id, x1, x2, y1: 2 * y - y2, y2: 2 * y - y1 } };
            const side = Object.keys(sides).find(name => !taken.some(other => other.id !== id &&
                sides[name].x1 < other.x2 + gap && sides[name].x2 > other.x1 - gap &&
                sides[name].y1 < other.y2 + gap && sides[name].y2 > other.y1 - gap));
            if (!side) continue;
            fits.set(id, side);
            taken.push(sides[side]);
        }
        return fits;
    }

    function boxAround(places) {
        const { x1, y1, w, h } = boxOf(new Map(places.map((place, i) => [i, place])));
        return { x1, y1, x2: x1 + w, y2: y1 + h, w, h };
    }

    /** `all` holds every place of `places` ({x, y, loose}); `main` only the first row or column of the loose ones. */
    function overviewBoxes(places) {
        const all = boxAround(places);
        const linked = places.filter(place => !place.loose);
        const loose = places.filter(place => place.loose);
        if (!linked.length || !loose.length) return { all, main: all };
        const map = boxAround(linked);
        const [side, step] = Math.min(...loose.map(place => place.x)) > map.x2 ? ['x', COLUMN] : ['y', LOOSE_ROW];
        const first = Math.min(...loose.map(place => place[side]));
        return { all, main: boxAround(linked.concat(loose.filter(place => place[side] < first + step / 2))) };
    }

    /** Each account's removal generation when this page first knew the account (`prksScopeRemovalGeneration`). */
    const startGenerations = new Map();

    function boundAccount() {
        const scope = root.prksBrowserScope && root.prksBrowserScope.current();
        const account = scope && scope.key ? scope.key : null;
        if (account && !startGenerations.has(account)) {
            startGenerations.set(account, root.prksScopeRemovalGeneration(account));
        }
        return account;
    }

    /** Another tab can remove the account's data before this page hears that the session ended. */
    function removed(account) {
        const generation = root.prksScopeRemovalGeneration(account);
        return generation === null || generation !== startGenerations.get(account);
    }

    /** The signed-in account's record, or null: without an account nothing is kept. */
    function storeKey() {
        const account = boundAccount();
        return account ? STORE_PREFIX + account : null;
    }

    function isPlace(value) {
        return Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);
    }

    function read() {
        const empty = { mode: MODES[0], moved: {} };
        try {
            const value = JSON.parse(root.localStorage.getItem(storeKey()) || 'null');
            if (!value || typeof value !== 'object') return empty;
            for (const mode of MODES) {
                const moved = value.moved && value.moved[mode];
                empty.moved[mode] = Object.entries(moved && typeof moved === 'object' ? moved : {})
                    .filter(entry => isPlace(entry[1]));
            }
            if (MODES.includes(value.mode)) empty.mode = value.mode;
        } catch (_e) { /* storage denied or a damaged record: the computed arrangement */ }
        return empty;
    }

    function write(change) {
        const account = boundAccount();
        if (!account || removed(account)) return;
        const key = STORE_PREFIX + account;
        const value = read();
        change(value);
        const moved = {};
        for (const mode of MODES) moved[mode] = Object.fromEntries((value.moved[mode] || []).slice(-MAX_MOVED));
        try {
            root.localStorage.setItem(key, JSON.stringify({ mode: value.mode, moved }));
            if (removed(account)) root.localStorage.removeItem(key);
        } catch (_e) { /* storage full or denied: the place lasts until the graph opens again */ }
    }

    if (root.prksBrowserScope) root.prksBrowserScope.resolve().then(boundAccount, function () {});

    root.prksResearchGraphLayout = {
        arrange: arrange,
        withMoved: withMoved,
        blockAt: blockAt,
        namesThatFit: namesThatFit,
        overviewBoxes: overviewBoxes,
        mode: function () {
            return read().mode;
        },
        setMode: function (mode) {
            write(function (value) { value.mode = mode; });
        },
        /** Map(id -> {x, y}) of the records moved by hand in `mode`. */
        moved: function (mode) {
            return new Map((read().moved[mode] || []).map(entry => [entry[0], { x: entry[1][0], y: entry[1][1] }]));
        },
        move: function (mode, id, place) {
            write(function (value) {
                value.moved[mode] = (value.moved[mode] || []).filter(entry => entry[0] !== id);
                value.moved[mode].push([id, [Math.round(place.x), Math.round(place.y)]]);
            });
        },
        forgetMoved: function (mode) {
            write(function (value) { value.moved[mode] = []; });
        },
    };
    root.prksResearchGraphStoredNames = function (key) {
        return { keys: [STORE_PREFIX + key] };
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = root.prksResearchGraphLayout;
})(typeof window !== 'undefined' ? window : typeof global !== 'undefined' ? global : this);
