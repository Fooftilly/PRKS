/**
 * Research Graph: read-only Cytoscape projection of canonical research relations.
 * Graph projection snapshot may be cached. A workspace tab remembers its filters while
 * it is open; research-graph-layout.js keeps the layout and the records moved by hand.
 * Canonical graph state is never written by the Graph; edits happen on record pages.
 */
(function (root) {
    'use strict';

    const T = (key, params) => root.prksI18n.t(key, params);

    const NODE_FILTER_KEYS = ['concepts', 'positions', 'arguments', 'works', 'people', 'projects'];
    const EDGE_FILTER_KEYS = ['hierarchy', 'responds', 'sources', 'mentions'];
    /** Verdicts with an edge style of their own; the legend shows the same ones. */
    const VERDICTS = ['supports', 'opposes', 'qualifies', 'holds'];
    const LOOSE_ID = 'graph-loose';
    const DEFAULT_FILTERS = {
        concepts: true,
        positions: true,
        arguments: true,
        works: true,
        people: false,
        projects: false,
        hierarchy: true,
        responds: true,
        sources: true,
        mentions: true,
    };

    // One Cytoscape runtime per owner, stored on that owner's resource registry.

    /** Filters set by hand, for each TabContext. */
    const tabFilters = new WeakMap();

    const FOCUS_MAX_ZOOM = 1;
    const MIN_ZOOM = 0.15;
    /** Room at the edge of the canvas for the names of the outer records. */
    const VIEW_PADDING = 80;

    /** Names keep these sizes on the screen at every zoom. */
    const NAME_SIZE = 12;
    const NAME_LINES = 3;
    const NAME_CLASS_HIDDEN = 'graph-node--no-name';
    const NAME_CLASS_ABOVE = 'graph-node--name-above';

    function esc(s) {
        if (typeof root.prksEscapeHtml === 'function') return root.prksEscapeHtml(s);
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function peopleRequiredForFocus(focus) {
        return String(focus || '').startsWith('person:');
    }

    /** A Project, or a record that only the Projects bring into `snapshot`. */
    function projectsRequiredForFocus(focus, snapshot) {
        const id = String(focus || '');
        if (id.startsWith('project:')) return true;
        const nodes = snapshot && Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
        return nodes.some(n => n.id === id && !!n.via_projects);
    }

    const LAYER_ROUTES = { project: 'projects', work: 'works', person: 'people', concept: 'concepts',
        position: 'positions', argument: 'arguments' };
    const LINK_ROLES = ['related', 'supports', 'contrary', 'answer'];

    /** Whether `value` is the Research Projects layer the server gives (`GET /api/projects/graph`). */
    function isProjectsLayer(value) {
        const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
        if (!object(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges) || !object(value.meta) ||
            value.meta.node_count !== value.nodes.length || value.meta.edge_count !== value.edges.length) return false;
        const types = new Map();
        for (const n of value.nodes) {
            if (!object(n) || typeof n.record_id !== 'string' || typeof n.label !== 'string' ||
                !Object.prototype.hasOwnProperty.call(LAYER_ROUTES, n.type) ||
                !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n.record_id) || n.id !== n.type + ':' + n.record_id ||
                n.route !== '#/' + LAYER_ROUTES[n.type] + '/' + n.record_id || types.has(n.id)) return false;
            if (n.type === 'argument' && n.kind !== 'argument' && n.kind !== 'stance') return false;
            types.set(n.id, n.type);
        }
        const seen = new Set();
        for (const e of value.edges) {
            if (!object(e) || e.type !== 'project_link' || types.get(e.source) !== 'project' ||
                !types.has(e.target) || types.get(e.target) === 'project' ||
                e.id !== 'project_link:' + e.source + '>' + e.target || seen.has(e.id) ||
                !Number.isInteger(e.count) || e.count < 1 || !Array.isArray(e.roles) || !e.roles.length ||
                !e.roles.every(role => LINK_ROLES.indexOf(role) !== -1)) return false;
            seen.add(e.id);
        }
        return true;
    }

    /**
     * `snapshot` with the Research Projects layer. A record that only the
     * layer holds is marked `via_projects`: it shows with the Projects.
     * `limits` are the graph's node and edge bounds: a merge past them, or
     * no layer, leaves the snapshot without Projects.
     */
    function withProjectsLayer(snapshot, layer, limits) {
        const without = Object.assign({}, snapshot,
            { meta: Object.assign({}, snapshot.meta, { projects_included: false }) });
        if (!layer) return without;
        const held = new Set(snapshot.nodes.map(n => n.id));
        const nodes = snapshot.nodes.concat(layer.nodes.filter(n => !held.has(n.id)).map(n =>
            (n.type === 'project' ? n : Object.assign({}, n, { via_projects: true }))));
        const edges = snapshot.edges.concat(layer.edges);
        if (limits && (nodes.length > limits.nodes || edges.length > limits.edges)) return without;
        return Object.assign({}, snapshot, { nodes, edges, meta: Object.assign({}, snapshot.meta,
            { node_count: nodes.length, edge_count: edges.length, projects_included: true }) });
    }

    function token(name, fallback) {
        if (typeof document === 'undefined' || !document.documentElement) return fallback;
        try {
            const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
            return v || fallback;
        } catch (_e) {
            return fallback;
        }
    }

    function inspectorLabelForEdge(edge) {
        const t = edge && edge.type;
        if (t === 'concept_parent') return T('graph.edge.subconceptOf');
        if (t === 'argument_position' || t === 'argument_argument') {
            return String(edge.verdict_label || edge.verdict_id || T('graph.edge.respondsTo'));
        }
        if (t === 'argument_source') return T('graph.edge.madeIn');
        if (t === 'mentions_concept' || t === 'mentions_argument') {
            return T('graph.edge.mentionedInNotes');
        }
        if (t === 'work_author') return T('graph.relation.author');
        if (t === 'project_link') return T('graph.edge.linkedInProject');
        return t || '';
    }

    function canvasLabelForEdge(edge) {
        const t = edge && edge.type;
        if (t === 'concept_parent') return T('graph.edge.subconcept');
        if (t === 'argument_position' || t === 'argument_argument') {
            return String(edge.verdict_label || edge.verdict_id || T('graph.edge.respondsTo'));
        }
        if (t === 'argument_source') return T('graph.relation.source');
        if (t === 'mentions_concept' || t === 'mentions_argument') {
            const n = Number(edge.count) || 0;
            return n > 1 ? T('graph.edge.mentionCount', { count: n }) : T('graph.relation.mention');
        }
        if (t === 'work_author') return T('graph.relation.author');
        if (t === 'project_link') return T('graph.relation.project');
        return t || '';
    }

    function displayLabelForEdge(edge) {
        return inspectorLabelForEdge(edge);
    }

    function nodeClasses(node) {
        const type = node && node.type ? String(node.type) : '';
        const kind = node && node.kind ? String(node.kind) : '';
        const parts = ['graph-node', 'graph-node--' + type];
        if (type === 'argument' && kind === 'stance') parts.push('graph-node--stance');
        return parts.join(' ');
    }

    function edgeClasses(edge) {
        const t = edge && edge.type ? String(edge.type) : '';
        if (t === 'concept_parent') return 'graph-edge graph-edge--hierarchy';
        if (t === 'argument_position' || t === 'argument_argument') {
            const verdict = VERDICTS.includes(edge.verdict_id) ? ' graph-edge--' + edge.verdict_id : '';
            return 'graph-edge graph-edge--responds' + verdict;
        }
        if (t === 'argument_source') return 'graph-edge graph-edge--source';
        if (t === 'mentions_concept' || t === 'mentions_argument') return 'graph-edge graph-edge--mentions';
        if (t === 'work_author') return 'graph-edge graph-edge--author';
        if (t === 'project_link') return 'graph-edge graph-edge--project';
        return 'graph-edge';
    }

    function toCytoscapeElements(data) {
        const nodes = Array.isArray(data && data.nodes) ? data.nodes : [];
        const edges = Array.isArray(data && data.edges) ? data.edges : [];
        const out = [];
        const pairOf = e => [e.source, e.target].sort().join('\n');
        const pairs = new Map();
        for (const e of edges) pairs.set(pairOf(e), (pairs.get(pairOf(e)) || []).concat(e.id));
        for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            out.push({
                group: 'nodes',
                data: {
                    id: n.id,
                    record_id: n.record_id,
                    type: n.type,
                    kind: n.kind || '',
                    label: n.label || n.record_id || n.id,
                    route: n.route || '',
                    doc_type: n.doc_type || '',
                },
                classes: nodeClasses(n),
            });
        }
        for (let j = 0; j < edges.length; j++) {
            const e = edges[j];
            const pair = pairs.get(pairOf(e));
            out.push({
                group: 'edges',
                data: {
                    id: e.id,
                    source: e.source,
                    target: e.target,
                    type: e.type,
                    verdict_id: e.verdict_id || '',
                    verdict_label: e.verdict_label || '',
                    pages: e.pages || '',
                    count: e.count || 0,
                    roles: Array.isArray(e.roles) ? e.roles.join(',') : '',
                    canvasLabel: canvasLabelForEdge(e),
                    inspectorLabel: inspectorLabelForEdge(e),
                    displayLabel: inspectorLabelForEdge(e),
                    firstOfPair: pair[0] === e.id,
                    // The labels of parallel edges stand on lines of their own.
                    labelOffset: (pair.indexOf(e.id) - (pair.length - 1) / 2) * 20,
                },
                classes: edgeClasses(e),
            });
        }
        return out;
    }

    function nodeFilterKey(node) {
        const t = node && node.type;
        // A record that only a Project brings shows with the Projects choice alone.
        if (t === 'project' || (node && node.via_projects)) return 'projects';
        if (t === 'concept') return 'concepts';
        if (t === 'position') return 'positions';
        if (t === 'argument') return 'arguments';
        if (t === 'work') return 'works';
        if (t === 'person') return 'people';
        return '';
    }

    function nodeVisible(node, f) {
        const key = nodeFilterKey(node);
        return !key || !!f[key];
    }

    /** Zoom and pan that show `box`, with padding, in a `width` by `height` canvas. */
    function focusViewport(box, width, height) {
        const padX = Math.min(VIEW_PADDING, width / 6);
        const padY = Math.min(VIEW_PADDING, height / 6);
        const zoom = Math.max(MIN_ZOOM, Math.min(
            FOCUS_MAX_ZOOM,
            Math.max(1, width - 2 * padX) / Math.max(1, box.w),
            Math.max(1, height - 2 * padY) / Math.max(1, box.h)
        ));
        return {
            zoom: zoom,
            pan: { x: (width - zoom * (box.x1 + box.x2)) / 2, y: (height - zoom * (box.y1 + box.y2)) / 2 },
        };
    }

    function edgeVisible(edge, f, visibleIds) {
        if (!visibleIds.has(edge.source) || !visibleIds.has(edge.target)) return false;
        const t = edge.type;
        if (t === 'concept_parent') return !!f.hierarchy;
        if (t === 'argument_position' || t === 'argument_argument') return !!f.responds;
        if (t === 'argument_source') return !!f.sources;
        if (t === 'mentions_concept' || t === 'mentions_argument') return !!f.mentions;
        if (t === 'work_author') return !!f.people;
        if (t === 'project_link') return !!f.projects;
        return true;
    }

    function visibleGraph(data, f) {
        const nodes = Array.isArray(data && data.nodes) ? data.nodes : [];
        const edges = Array.isArray(data && data.edges) ? data.edges : [];
        const shownNodes = nodes.filter(function (n) {
            return nodeVisible(n, f);
        });
        const ids = new Set(
            shownNodes.map(function (n) {
                return n.id;
            })
        );
        const shownEdges = edges.filter(function (e) {
            return edgeVisible(e, f, ids);
        });
        return { nodes: shownNodes, edges: shownEdges };
    }

    function applyGraphFilters(cy, data, f) {
        if (!cy || !data) return visibleGraph(data, f);
        const vis = visibleGraph(data, f);
        const keepNodes = new Set(
            vis.nodes.map(function (n) {
                return n.id;
            })
        );
        const keepEdges = new Set(
            vis.edges.map(function (e) {
                return e.id;
            })
        );
        cy.batch(function () {
            cy.nodes().forEach(function (n) {
                let shown = keepNodes.has(n.id());
                if (n.id() === LOOSE_ID) {
                    const count = n.data('ids').filter(function (id) { return keepNodes.has(id); }).length;
                    n.data('label', T('graph.loose', { count: count }));
                    shown = count > 0;
                }
                n.style('display', shown ? 'element' : 'none');
            });
            cy.edges().forEach(function (e) {
                e.style('display', keepEdges.has(e.id()) ? 'element' : 'none');
            });
        });
        return vis;
    }

    function findNodesByLabel(data, query) {
        const q = root.prksNameFilterKey(query);
        const nodes = Array.isArray(data && data.nodes) ? data.nodes : [];
        if (!q) return [];
        const out = [];
        for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            if (root.prksNameMatches(n.label || '', query)) out.push(n);
        }
        const rank = function (n) {
            const label = root.prksNameFilterKey(n.label || '');
            return root.prksKeyIs(label, q) ? 0 : root.prksKeyStarts(label, q) ? 1 : 2;
        };
        return root.prksSpelledFirst(out, query, function (n) { return n.label || ''; })
            .map(function (node) { return { node: node, rank: rank(node) }; })
            .sort(function (a, b) { return a.rank - b.rank; })
            .map(function (row) { return row.node; });
    }

    function nodeById(data, id) {
        const nodes = Array.isArray(data && data.nodes) ? data.nodes : [];
        for (let i = 0; i < nodes.length; i++) {
            if (nodes[i].id === id) return nodes[i];
        }
        return null;
    }

    function edgeById(data, id) {
        const edges = Array.isArray(data && data.edges) ? data.edges : [];
        for (let i = 0; i < edges.length; i++) {
            if (edges[i].id === id) return edges[i];
        }
        return null;
    }

    function selectionContextIds(data, nodeId, edgeId) {
        const nodeIds = {};
        const edgeIds = {};
        function addNode(id) {
            if (id) nodeIds[id] = true;
        }
        function addEdge(id) {
            if (id) edgeIds[id] = true;
        }
        if (edgeId) {
            const e = edgeById(data, edgeId);
            if (e) {
                addEdge(e.id);
                addNode(e.source);
                addNode(e.target);
            }
        }
        if (nodeId) {
            addNode(nodeId);
            const edges = Array.isArray(data && data.edges) ? data.edges : [];
            for (let i = 0; i < edges.length; i++) {
                const e = edges[i];
                if (e.source === nodeId || e.target === nodeId) {
                    addEdge(e.id);
                    addNode(e.source);
                    addNode(e.target);
                }
            }
        }
        return { nodeIds: nodeIds, edgeIds: edgeIds };
    }

    function edgeShouldShowCanvasLabel(edgeId, ctx) {
        if (!edgeId || !ctx) return false;
        if (ctx.hoverEdgeId && edgeId === ctx.hoverEdgeId) return true;
        if (ctx.selectedEdgeId && edgeId === ctx.selectedEdgeId) return true;
        return !!(ctx.selectedNodeEdgeIds && ctx.selectedNodeEdgeIds[edgeId]);
    }

    function neighborGroups(data, nodeId) {
        const edges = Array.isArray(data && data.edges) ? data.edges : [];
        const groups = {
            parents: [],
            subconcepts: [],
            respondsTo: [],
            responses: [],
            sources: [],
            citingArguments: [],
            mentionedConcepts: [],
            mentionedArguments: [],
            noteLinkedWorks: [],
            authors: [],
            authoredWorks: [],
            projects: [],
            projectRecords: [],
        };
        for (let i = 0; i < edges.length; i++) {
            const e = edges[i];
            if (e.type === 'concept_parent' && e.source === nodeId) {
                groups.parents.push({ id: e.target, edge: e });
            } else if (e.type === 'concept_parent' && e.target === nodeId) {
                groups.subconcepts.push({ id: e.source, edge: e });
            } else if (
                (e.type === 'argument_position' || e.type === 'argument_argument') &&
                e.source === nodeId
            ) {
                groups.respondsTo.push({ id: e.target, edge: e });
            } else if (
                (e.type === 'argument_position' || e.type === 'argument_argument') &&
                e.target === nodeId
            ) {
                groups.responses.push({ id: e.source, edge: e });
            } else if (e.type === 'argument_source' && e.source === nodeId) {
                groups.sources.push({ id: e.target, edge: e });
            } else if (e.type === 'argument_source' && e.target === nodeId) {
                groups.citingArguments.push({ id: e.source, edge: e });
            } else if (e.type === 'mentions_concept' && e.source === nodeId) {
                groups.mentionedConcepts.push({ id: e.target, edge: e });
            } else if (e.type === 'mentions_argument' && e.source === nodeId) {
                groups.mentionedArguments.push({ id: e.target, edge: e });
            } else if (
                (e.type === 'mentions_concept' || e.type === 'mentions_argument') &&
                e.target === nodeId
            ) {
                groups.noteLinkedWorks.push({ id: e.source, edge: e });
            } else if (e.type === 'work_author' && e.target === nodeId) {
                groups.authors.push({ id: e.source, edge: e });
            } else if (e.type === 'work_author' && e.source === nodeId) {
                groups.authoredWorks.push({ id: e.target, edge: e });
            } else if (e.type === 'project_link' && e.target === nodeId) {
                groups.projects.push({ id: e.source, edge: e });
            } else if (e.type === 'project_link' && e.source === nodeId) {
                groups.projectRecords.push({ id: e.target, edge: e });
            }
        }
        return groups;
    }

    function typeLabel(node) {
        if (!node) return T('graph.kind.record');
        if (node.type === 'argument' && node.kind === 'stance') return T('graph.kind.stance');
        if (node.type === 'concept') return T('graph.kind.concept');
        if (node.type === 'position') return T('graph.kind.position');
        if (node.type === 'argument') return T('graph.kind.argument');
        if (node.type === 'work') return T('graph.kind.work');
        if (node.type === 'person') return T('graph.kind.person');
        if (node.type === 'project') return T('graph.kind.project');
        return node.type || T('graph.kind.record');
    }

    /** The roles of a Project's links to one record, as the Project page names them. */
    function roleText(edge) {
        const roles = Array.isArray(edge && edge.roles) ? edge.roles : [];
        return roles.map(role => T('projects.role.' + role)).join(', ');
    }

    function openLabel(node) {
        return T('graph.open', { kind: typeLabel(node) });
    }

    function inspectorModel(data, nodeId) {
        const node = nodeById(data, nodeId);
        if (!node) return null;
        const g = neighborGroups(data, nodeId);
        const stats = [];
        if (node.type === 'concept') {
            stats.push({ label: T('graph.inspector.parents'), value: g.parents.length });
            stats.push({ label: T('graph.inspector.subconcepts'), value: g.subconcepts.length });
            stats.push({ label: T('graph.inspector.noteLinkedWorks'), value: g.noteLinkedWorks.length });
        } else if (node.type === 'argument') {
            stats.push({ label: T('graph.inspector.targets'), value: g.respondsTo.length });
            stats.push({ label: T('graph.inspector.sources'), value: g.sources.length });
            stats.push({ label: T('graph.inspector.responses'), value: g.responses.length });
        } else if (node.type === 'position') {
            stats.push({ label: T('graph.inspector.arguments'), value: g.responses.length });
        } else if (node.type === 'work') {
            const researchConnections =
                g.citingArguments.length +
                g.mentionedConcepts.length +
                g.mentionedArguments.length +
                g.authors.length +
                g.projects.length;
            stats.push({ label: T('graph.inspector.researchConnections'), value: researchConnections });
        } else if (node.type === 'person') {
            stats.push({ label: T('graph.inspector.authoredWorks'), value: g.authoredWorks.length });
        } else if (node.type === 'project') {
            stats.push({ label: T('graph.inspector.linkedRecords'), value: g.projectRecords.length });
        }
        const lists = [];
        function pushList(title, items) {
            if (!items.length) return;
            lists.push({
                title: title,
                items: items.map(function (row) {
                    const n = nodeById(data, row.id);
                    return {
                        id: row.id,
                        label: n ? n.label : row.id,
                        hint: row.edge.type === 'project_link' ? roleText(row.edge) : inspectorLabelForEdge(row.edge),
                    };
                }),
            });
        }
        pushList(T('graph.inspector.parents'), g.parents);
        pushList(T('graph.inspector.subconcepts'), g.subconcepts);
        pushList(T('graph.edge.respondsTo'), g.respondsTo);
        pushList(T('graph.inspector.sources'), g.sources);
        pushList(T('graph.inspector.citingArguments'), g.citingArguments);
        pushList(T('graph.inspector.mentionedConcepts'), g.mentionedConcepts);
        pushList(T('graph.inspector.mentionedArguments'), g.mentionedArguments);
        pushList(T('graph.inspector.responses'), g.responses);
        pushList(T('graph.edge.mentionedInNotes'), g.noteLinkedWorks);
        pushList(T('graph.inspector.authors'), g.authors);
        pushList(T('graph.inspector.authoredWorks'), g.authoredWorks);
        pushList(T('graph.inspector.projects'), g.projects);
        pushList(T('graph.inspector.linkedRecords'), g.projectRecords);
        return {
            id: node.id,
            type: node.type,
            kind: node.kind || '',
            typeLabel: typeLabel(node),
            label: node.label,
            route: node.route,
            openLabel: openLabel(node),
            stats: stats,
            lists: lists,
        };
    }

    function inspectorEdgeModel(data, edgeId) {
        const edge = edgeById(data, edgeId);
        if (!edge) return null;
        const source = nodeById(data, edge.source);
        const target = nodeById(data, edge.target);
        const relation = inspectorLabelForEdge(edge);
        let kicker = T('graph.inspector.relation');
        if (edge.type === 'argument_source') kicker = T('graph.relation.source');
        const stats = [];
        if (edge.type === 'mentions_concept' || edge.type === 'mentions_argument') {
            stats.push({ label: T('graph.inspector.occurrences'), value: Number(edge.count) || 1 });
        }
        if (edge.pages) {
            stats.push({ label: T('graph.inspector.pages'), value: edge.pages });
        }
        if (edge.type === 'project_link') {
            stats.push({ label: T('graph.inspector.roles'), value: roleText(edge) });
            stats.push({ label: T('graph.inspector.links'), value: Number(edge.count) || 1 });
        }
        return {
            id: edge.id,
            type: edge.type,
            kicker: kicker,
            relation: relation,
            source: source,
            target: target,
            stats: stats,
            openSourceLabel: source ? openLabel(source) : '',
            openTargetLabel: target ? openLabel(target) : '',
        };
    }

    function navigateToNode(node) {
        if (!node || !node.route) return false;
        if (typeof root.prksNavigate === 'function') {
            root.prksNavigate(node.route);
            return true;
        }
        return false;
    }

    function nodeIconStyle(lucideName, borderColor, extra) {
        const uri =
            typeof root.prksLucideSvgDataUri === 'function'
                ? root.prksLucideSvgDataUri(lucideName, borderColor)
                : '';
        const style = Object.assign(
            {
                shape: 'ellipse',
                width: 42,
                height: 42,
                'border-width': 2,
                'border-color': borderColor,
            },
            extra || {}
        );
        if (uri) {
            style['background-image'] = 'url("' + uri.replace(/"/g, '%22') + '")';
            style['background-fit'] = 'none';
            style['background-clip'] = 'none';
            style['background-width'] = '58%';
            style['background-height'] = '58%';
            style['background-position-x'] = '50%';
            style['background-position-y'] = '50%';
        }
        return style;
    }

    /** A length on the screen, whatever the zoom of the map. */
    function onScreen(pixels) {
        return function (element) {
            return pixels / element.cy().zoom();
        };
    }

    /** Names get narrower as the records come closer to each other. */
    function nameWidth(zoom) {
        return Math.min(170, Math.max(90, 150 * zoom - 10));
    }

    function shortName(node) {
        const name = String(node.data('label') || '');
        const letters = Math.floor(NAME_LINES * nameWidth(node.cy().zoom()) / (NAME_SIZE * 0.6));
        return name.length > letters ? name.slice(0, letters - 1).trimEnd() + '…' : name;
    }

    function cytoscapeStyle() {
        const text = token('--text-primary', '#1e293b');
        const secondary = token('--text-secondary', '#475569');
        const accent = token('--accent', '#6d6cf7');
        const accentSoft = token('--accent-soft', '#ececff');
        const surface = token('--surface', '#f8fafc');
        const muted = token('--surface-muted', '#f1f5f9');
        const border = token('--border', '#e2e8f0');
        const planned = token('--status-planned-border', '#7c3aed');
        const progress = token('--status-progress-border', '#ca8a04');
        const completed = token('--status-completed-border', '#16a34a');
        const paused = token('--status-paused-border', '#dc2626');
        return [
            {
                selector: 'node',
                style: {
                    label: shortName,
                    color: text,
                    'font-size': onScreen(NAME_SIZE),
                    'font-family': token('--font-family', 'Inter, sans-serif'),
                    'text-valign': 'bottom',
                    'text-halign': 'center',
                    'text-margin-y': onScreen(6),
                    'text-wrap': 'wrap',
                    'text-max-width': function (node) {
                        const zoom = node.cy().zoom();
                        return nameWidth(zoom) / zoom;
                    },
                    'text-background-color': surface,
                    'text-background-opacity': 0.85,
                    'text-background-padding': onScreen(2),
                    'background-color': surface,
                    'border-width': 2,
                    'border-color': border,
                    width: 28,
                    height: 28,
                    opacity: 1,
                    'overlay-opacity': 0,
                },
            },
            {
                selector: 'node.graph-node--concept',
                style: nodeIconStyle('network', accent),
            },
            {
                selector: 'node.graph-node--position',
                style: nodeIconStyle('flag', planned),
            },
            {
                selector: 'node.graph-node--argument',
                style: nodeIconStyle('messages-square', progress),
            },
            {
                selector: 'node.graph-node--stance',
                style: nodeIconStyle('messages-square', completed),
            },
            {
                selector: 'node.graph-node--work',
                style: nodeIconStyle('file-text', secondary, { 'background-color': muted }),
            },
            {
                selector: 'node.graph-node--person',
                style: nodeIconStyle('user', paused),
            },
            {
                selector: 'node.graph-node--project',
                style: nodeIconStyle('telescope', text, { shape: 'round-rectangle' }),
            },
            {
                selector: 'node:selected, node.graph-node--selected',
                style: {
                    // Cytoscape cannot parse CSS color-mix() tokens. Tint the
                    // body with its supported opacity instead, and keep the
                    // per-type border colour from the earlier node selectors.
                    'background-color': accent,
                    'background-opacity': 0.24,
                    'border-width': 4,
                    'underlay-color': accent,
                    'underlay-opacity': 0.24,
                    'underlay-padding': 7,
                    'underlay-shape': 'ellipse',
                    'font-weight': 'bold',
                },
            },
            {
                selector: 'node.' + NAME_CLASS_ABOVE,
                style: { 'text-valign': 'top', 'text-margin-y': onScreen(-6) },
            },
            {
                selector: 'node.' + NAME_CLASS_HIDDEN,
                style: { 'text-opacity': 0, 'text-background-opacity': 0 },
            },
            {
                selector: 'node.graph-node--selected, node.graph-node--named',
                style: {
                    // i18n-exempt: Cytoscape data mapper
                    label: 'data(label)',
                    'text-opacity': 1,
                    'text-max-width': onScreen(240),
                    'text-background-opacity': 0.95,
                    'z-index': 10,
                },
            },
            {
                selector: 'node.graph-loose',
                style: {
                    shape: 'round-rectangle',
                    // i18n-exempt: Cytoscape data mappers
                    width: 'data(width)',
                    height: 'data(height)',
                    'background-opacity': 0,
                    'border-style': 'dashed',
                    'border-width': 1,
                    'border-color': secondary,
                    color: secondary,
                    'text-valign': 'top',
                    'text-margin-y': onScreen(-6),
                    'text-max-width': 'data(width)',
                    'z-compound-depth': 'bottom',
                    events: 'no',
                },
            },
            {
                selector: 'node.graph-dim',
                style: { opacity: 0.3 },
            },
            {
                selector: 'edge',
                style: {
                    label: '',
                    color: text,
                    'font-size': onScreen(11),
                    'text-rotation': 'none',
                    'text-background-color': muted,
                    'text-background-opacity': 1,
                    'text-background-padding': onScreen(3),
                    'text-background-shape': 'roundrectangle',
                    'curve-style': 'bezier',
                    'control-point-step-size': 80,
                    'target-arrow-shape': 'triangle',
                    'arrow-scale': 0.8,
                    width: 1.5,
                    'line-color': secondary,
                    'target-arrow-color': secondary,
                    opacity: 1,
                    'overlay-opacity': 0,
                },
            },
            {
                selector: 'edge.graph-edge--hierarchy',
                style: { 'line-style': 'solid', width: 2, 'target-arrow-shape': 'vee' },
            },
            {
                selector: 'edge.graph-edge--responds',
                style: { 'line-style': 'solid', width: 2, 'arrow-scale': 1.1 },
            },
            {
                selector: 'edge.graph-edge--supports',
                style: { 'line-color': completed, 'target-arrow-color': completed },
            },
            {
                selector: 'edge.graph-edge--opposes',
                style: { 'line-color': paused, 'target-arrow-color': paused, 'target-arrow-shape': 'tee' },
            },
            {
                selector: 'edge.graph-edge--qualifies',
                style: { 'line-style': 'dashed', 'line-color': progress, 'target-arrow-color': progress, 'target-arrow-shape': 'diamond' },
            },
            {
                selector: 'edge.graph-edge--holds',
                style: { 'line-color': completed, 'target-arrow-color': completed, 'target-arrow-shape': 'circle' },
            },
            {
                selector: 'edge.graph-edge--source',
                style: { 'line-style': 'dashed', width: 2, 'line-color': accent, 'target-arrow-color': accent },
            },
            {
                selector: 'edge.graph-edge--mentions',
                style: {
                    'line-style': 'dotted',
                    width: 1.5,
                    'target-arrow-shape': 'vee',
                },
            },
            {
                selector: 'edge.graph-edge--author',
                style: { 'line-style': 'dashed', width: 1.5 },
            },
            {
                selector: 'edge.graph-edge--project',
                style: { 'line-style': 'dashed', width: 1.5, 'line-color': text, 'target-arrow-color': text },
            },
            {
                selector: 'edge.graph-edge--label-on',
                style: {
                    // i18n-exempt: Cytoscape data mapper
                    label: 'data(canvasLabel)',
                    'text-margin-y': function (edge) {
                        return edge.data('labelOffset') / edge.cy().zoom();
                    },
                    'z-index': 20,
                },
            },
            {
                selector: 'edge.graph-focus',
                style: { width: 2.75, opacity: 1 },
            },
            {
                selector: 'edge.graph-dim',
                style: { opacity: 0.15 },
            },
        ];
    }

    /** The force layout of one connected part. Nothing here may depend on fonts, canvas size or chance. */
    function coseLayoutOptions() {
        return {
            name: 'cose',
            animate: false,
            randomize: false,
            fit: false,
            nodeOverlap: 10,
            gravity: 0.35,
            numIter: 1400,
            nodeRepulsion: function () {
                return 100000;
            },
            idealEdgeLength: function () {
                return 90;
            },
        };
    }

    function inspectorStatsHtml(stats) {
        if (!stats || !stats.length) return '';
        let html = '<ul class="person-sidebar__stats">';
        for (let i = 0; i < stats.length; i++) {
            html +=
                '<li><span class="research-graph__stat-label">' +
                esc(stats[i].label) +
                '</span> ' +
                esc(String(stats[i].value)) +
                '</li>';
        }
        html += '</ul>';
        return html;
    }

    function inspectorHeadHtml(kicker) {
        return (
            '<div class="research-graph__inspector-head">' +
            '<p class="saved-view-detail__kicker">' +
            esc(kicker) +
            '</p>' +
            '<button type="button" class="prks-btn prks-btn--ghost prks-btn--sm research-graph__clear-selection" data-graph-clear-selection>' + esc(T('graph.inspector.clearSelection')) + '</button>' +
            '</div>'
        );
    }

    function inspectorNeighborHtml(item) {
        return (
            '<button type="button" class="prks-list-row prks-research-row research-graph__neighbor" data-graph-node="' +
            esc(item.id) +
            '"><span class="prks-research-row__body"><span class="prks-research-row__title">' +
            esc(item.label) +
            '</span>' +
            (item.hint
                ? '<span class="prks-research-row__meta"><span class="prks-research-row__meta-item">' +
                  esc(item.hint) +
                  '</span></span>'
                : '') +
            '</span></button>'
        );
    }

    function reloadGraphFailureMessage(err) {
        if (err && err.code === 'graph_too_large') {
            return T('graph.failure.tooLargeShort');
        }
        return T('graph.failure.load');
    }

    function queryGraphRole(scope, role) {
        if (!scope || typeof scope.querySelector !== 'function') return null;
        try {
            return scope.querySelector('[data-prks-role="' + role + '"]');
        } catch (_e) {
            return null;
        }
    }

    function inspectorEl(liveDom) {
        if (typeof document !== 'undefined' && document.getElementById) {
            const panel = document.getElementById('panel-content');
            if (panel && typeof panel.querySelector === 'function') {
                const fromPanel = panel.querySelector('#prks-graph-inspector');
                if (fromPanel) return fromPanel;
            }
        }
        if (liveDom && liveDom.querySelector) return liveDom.querySelector('#prks-graph-inspector');
        return null;
    }

    function resolveGraphCtx(opts) {
        if (opts && opts.ctx) return opts.ctx;
        if (typeof root.prksGetFocusedTabContext === 'function') {
            return root.prksGetFocusedTabContext() || null;
        }
        return null;
    }

    function readGraphRuntime(ctx) {
        if (!ctx) return null;
        if (ctx.resourceRegistry && typeof ctx.resourceRegistry.get === 'function') {
            const owned = ctx.resourceRegistry.get('researchGraph');
            if (owned) return owned;
        }
        if (typeof ctx.getResource === 'function') {
            const owned = ctx.getResource('researchGraph');
            if (owned) return owned;
        }
        return null;
    }

    function resolveActiveRuntime() {
        const ctx = typeof root.prksGetFocusedTabContext === 'function' ? root.prksGetFocusedTabContext() : null;
        return readGraphRuntime(ctx);
    }

    function createResearchGraphRuntime(ctx, container, options, binding) {
        options = options || {};
        binding = binding || {};
        const registry = binding.registry || null;
        const ticket = binding.ticket || null;
        let liveCy = null;
        let liveDom = null;
        let snapshot = null;
        let filters = Object.assign({}, DEFAULT_FILTERS);
        // A focus turns on the layers it needs; those are this route's defaults.
        let routeFilters = Object.assign({}, DEFAULT_FILTERS);
        let includePeople = false;
        let selectedId = '';
        let selectedEdgeId = '';
        let hoverEdgeId = '';
        let findQuery = '';
        let findHits = [];
        let findIndex = -1;
        let findOpen = false;
        let statusMessage = '';
        let pendingFocus = '';
        let boundKeyHandler = null;
        let reloadGeneration = 0;
        /* A reload without a People choice keeps the one still in flight. */
        let requestedPeople = null;
        let initialLoad = null;
        let graphRouteSignal = options.signal || null;
        let destroyed = false;
        let layoutMode = root.prksResearchGraphLayout.mode();
        /** Whether the current arrangement has the Research Projects layer. */
        let arrangedProjects = false;
        /** The block of records without relationships as arranged, before a person moved a record. */
        let arrangedLoose = null;
        let namesFrame = 0;
        let fitWaits = false;
        let resizeFrame = 0;
        let resizeObserver = null;
        const unbinders = [];

        function queryRole(role) {
            const fromLive = queryGraphRole(liveDom, role);
            if (fromLive) return fromLive;
            const fromContainer = queryGraphRole(container, role);
            if (fromContainer) return fromContainer;
            if (ctx && typeof ctx.query === 'function') {
                const fromCtx = ctx.query('[data-prks-role="' + role + '"]');
                if (fromCtx) return fromCtx;
            }
            if (ctx && ctx.root) return queryGraphRole(ctx.root, role);
            return null;
        }

        function listen(el, type, fn) {
            if (!el || typeof el.addEventListener !== 'function') return;
            el.addEventListener(type, fn);
            unbinders.push(function () {
                if (typeof el.removeEventListener === 'function') el.removeEventListener(type, fn);
            });
        }

        function unbindAll() {
            while (unbinders.length) {
                try {
                    unbinders.pop()();
                } catch (_e) {}
            }
            boundKeyHandler = null;
        }

        function graphReloadIsStale(gen, originDom) {
            return destroyed || gen !== reloadGeneration || liveDom !== originDom;
        }

        function retainLiveGraph() {
            root.__prksResearchGraphLiveCount = (Number(root.__prksResearchGraphLiveCount) || 0) + 1;
        }

        function releaseLiveGraph() {
            const next = (Number(root.__prksResearchGraphLiveCount) || 0) - 1;
            root.__prksResearchGraphLiveCount = next > 0 ? next : 0;
        }

        function cancelScheduledResize() {
            if (!resizeFrame) return;
            if (typeof root.cancelAnimationFrame === 'function') {
                try {
                    root.cancelAnimationFrame(resizeFrame);
                } catch (_e) {}
            }
            resizeFrame = 0;
        }

        function disconnectResizeObserver() {
            if (!resizeObserver) return;
            try {
                resizeObserver.disconnect();
            } catch (_e) {}
            resizeObserver = null;
        }

        function scheduleCyResize(cy) {
            if (!cy || typeof cy.resize !== 'function') return;
            cancelScheduledResize();
            if (typeof root.requestAnimationFrame === 'function') {
                resizeFrame = root.requestAnimationFrame(function () {
                    resizeFrame = 0;
                    if (destroyed || liveCy !== cy || typeof cy.resize !== 'function') return;
                    cy.resize();
                    if (fitWaits) fit();
                }) || 0;
                return;
            }
            cy.resize();
        }

        function scheduleNames() {
            if (namesFrame || typeof root.requestAnimationFrame !== 'function') return;
            namesFrame = root.requestAnimationFrame(function () {
                namesFrame = 0;
                if (!destroyed && liveCy) drawNames(liveCy);
            }) || 0;
        }

        function topEdge(block) {
            const { top, width } = block.data();
            const x = block.position('x');
            return { x1: x - width / 2, x2: x + width / 2, y1: top, y2: top };
        }

        /** The block of loose records reaches down to the end of their names. */
        function coverNames(block, names, zoom) {
            const { top, bottom } = block.data();
            const end = names.reduce(function (low, name) {
                return Math.max(low, name.box.y2 + 8 / zoom);
            }, bottom);
            block.data('height', end - top);
            block.position('y', (top + end) / 2);
        }

        /** Sizes the names for the zoom, and hides a name that would cover another name or record. */
        function drawNames(cy) {
            const zoom = cy.zoom();
            const shown = cy.nodes('.graph-node').filter(function (node) {
                return node.style('display') !== 'none';
            });
            // Each name is measured below its record.
            shown.removeClass(NAME_CLASS_ABOVE);
            cy.style().update();
            const block = cy.getElementById(LOOSE_ID);
            const nameBox = function (node) {
                return node.boundingBox({ includeNodes: false, includeEdges: false, includeOverlays: false, includeUnderlays: false });
            };
            const names = shown.map(function (node) {
                return {
                    id: node.id(),
                    box: nameBox(node),
                    record: Object.assign({ r: node.width() / 2 }, node.position()),
                    rank: [node.hasClass('graph-node--selected') ? 1 : 0, node.hasClass('graph-dim') ? 0 : 1, node.degree()],
                };
            });
            const readable = root.prksResearchGraphLayout.namesThatFit(names, 2 / zoom,
                block.length && block.style('display') !== 'none' ? [nameBox(block), topEdge(block)] : []);
            if (block.length) coverNames(block, names.filter(function (name) {
                return readable.get(name.id) === 'below' && block.data('ids').includes(name.id);
            }), zoom);
            cy.batch(function () {
                shown.forEach(function (node) {
                    node.toggleClass(NAME_CLASS_HIDDEN, !readable.has(node.id()));
                    node.toggleClass(NAME_CLASS_ABOVE, readable.get(node.id()) === 'above');
                });
            });
        }

        function observeCanvas(canvas) {
            disconnectResizeObserver();
            if (!canvas || typeof root.ResizeObserver !== 'function') return;
            try {
                resizeObserver = new root.ResizeObserver(function () {
                    if (destroyed || !liveCy) return;
                    scheduleCyResize(liveCy);
                });
                resizeObserver.observe(canvas);
            } catch (_e) {
                resizeObserver = null;
            }
        }

        function teardownCy() {
            cancelScheduledResize();
            if (namesFrame) root.cancelAnimationFrame(namesFrame);
            namesFrame = 0;
            disconnectResizeObserver();
            if (liveCy) {
                try {
                    liveCy.destroy();
                } catch (_e) {}
                liveCy = null;
                releaseLiveGraph();
            }
        }

        function destroy() {
            if (destroyed) return;
            destroyed = true;
            reloadGeneration += 1;
            unbindAll();
            teardownCy();
            liveDom = null;
            if (container && container.__prksGraphRuntime === runtime) {
                container.__prksGraphRuntime = null;
            }
            if (registry && typeof registry.get === 'function' && registry.get('researchGraph') === runtime) {
                registry.dispose('researchGraph');
            }
        }

        function ownerStillMounts() {
            if (destroyed) return false;
            if (options.stale && options.stale()) return false;
            if (!registry || !ticket || typeof registry.accepts !== 'function' || !registry.accepts(ticket)) return false;
            return registry.get('researchGraph') === runtime;
        }

        function claimMount() {
            if (ownerStillMounts()) return true;
            destroy();
            return false;
        }

        function debug() {
            return {
                cy: liveCy,
                liveCount: liveCy ? 1 : 0,
                resizeObserverLive: !!resizeObserver,
                chromeListenerCount: unbinders.length,
            };
        }

        function updateEdgeLabels(cy) {
            if (!cy) return;
            const labelCtx = {
                hoverEdgeId: hoverEdgeId,
                selectedEdgeId: selectedEdgeId,
                selectedNodeEdgeIds: selectionContextIds(snapshot, selectedId, '').edgeIds,
            };
            cy.edges().forEach(function (e) {
                if (edgeShouldShowCanvasLabel(e.id(), labelCtx)) e.addClass('graph-edge--label-on');
                else e.removeClass('graph-edge--label-on');
            });
        }

        function applySelectionContext(cy) {
            if (!cy) return;
            const hasFocus = !!(selectedId || selectedEdgeId);
            const selCtx = selectionContextIds(snapshot, selectedId, selectedEdgeId);
            cy.batch(function () {
                cy.nodes().forEach(function (n) {
                    const keep = !hasFocus || selCtx.nodeIds[n.id()];
                    if (keep) n.removeClass('graph-dim');
                    else n.addClass('graph-dim');
                    if (selectedId && n.id() === selectedId) n.addClass('graph-node--selected');
                    else n.removeClass('graph-node--selected');
                });
                cy.edges().forEach(function (e) {
                    const keep = !hasFocus || selCtx.edgeIds[e.id()];
                    if (keep) {
                        e.removeClass('graph-dim');
                        if (hasFocus) e.addClass('graph-focus');
                        else e.removeClass('graph-focus');
                    } else {
                        e.addClass('graph-dim');
                        e.removeClass('graph-focus');
                    }
                });
            });
            updateEdgeLabels(cy);
            scheduleNames();
        }

        function centerNode(cy, id) {
            if (!cy || !id) return false;
            const el = cy.getElementById(id);
            if (!el || !el.length || el.empty()) return false;
            const shown = el.closedNeighborhood().filter(function (part) {
                return part.style('display') !== 'none';
            });
            const viewport = focusViewport(shown.boundingBox({ includeLabels: false }), cy.width(), cy.height());
            if (window.prksAnimationsReduced?.()) {
                cy.stop();
                cy.viewport(viewport);
            } else {
                cy.animate(Object.assign(viewport, { duration: 180 }));
            }
            return true;
        }

        function selectNode(id, opts) {
            pendingFocus = '';
            selectedId = id || '';
            selectedEdgeId = '';
            hoverEdgeId = '';
            const cy = liveCy;
            if (cy) {
                cy.elements().unselect();
                if (id) {
                    const el = cy.getElementById(id);
                    if (el && el.length && !el.empty()) el.select();
                }
                applySelectionContext(cy);
            }
            renderInspector();
            syncInspectorVisibility();
            if (cy && (!opts || opts.center !== false)) {
                // The inspector takes width from the map.
                cy.resize();
                centerNode(cy, id);
            }
            return selectedId;
        }

        function selectEdge(id) {
            pendingFocus = '';
            selectedEdgeId = id || '';
            selectedId = '';
            const cy = liveCy;
            if (cy) {
                cy.elements().unselect();
                if (id) {
                    const el = cy.getElementById(id);
                    if (el && el.length && !el.empty()) el.select();
                }
                applySelectionContext(cy);
            }
            renderInspector();
            syncInspectorVisibility();
            return selectedEdgeId;
        }

        function clearGraphSelection() {
            pendingFocus = '';
            selectedId = '';
            selectedEdgeId = '';
            hoverEdgeId = '';
            const cy = liveCy;
            if (cy) {
                cy.elements().unselect();
                applySelectionContext(cy);
            }
            renderInspector();
            syncInspectorVisibility();
        }

        function inspectorClick(ev) {
            const t = ev.target;
            if (!t || !t.closest) return;
            const clearBtn = t.closest('[data-graph-clear-selection]');
            if (clearBtn) {
                ev.preventDefault();
                clearGraphSelection();
                return;
            }
            const hit = t.closest('[data-graph-node]');
            if (hit) {
                ev.preventDefault();
                chooseFindHit(hit.getAttribute('data-graph-node'));
                return;
            }
            if (t.id === 'prks-graph-open' || t.closest('#prks-graph-open')) {
                ev.preventDefault();
                openSelectedRecord(selectedId);
                return;
            }
            const openBtn = t.closest('[data-graph-open]');
            if (openBtn) {
                ev.preventDefault();
                openSelectedRecord(openBtn.getAttribute('data-graph-open'));
            }
        }

        function ensureInspectorBound(el) {
            if (!el || typeof el.addEventListener !== 'function') return;
            if (el.getAttribute && el.getAttribute('data-graph-inspector-bound') === '1') return;
            if (el.setAttribute) el.setAttribute('data-graph-inspector-bound', '1');
            listen(el, 'click', inspectorClick);
            unbinders.push(function () {
                if (el.removeAttribute) el.removeAttribute('data-graph-inspector-bound');
            });
        }

        function ownsFocusedInspector() {
            if (typeof root.prksGetFocusedTabContext !== 'function') return true;
            return root.prksGetFocusedTabContext() === ctx;
        }

        function paintInspector(html) {
            if (!ownsFocusedInspector()) return;
            const el = inspectorEl(liveDom);
            if (!el) return;
            el.innerHTML = html;
            ensureInspectorBound(el);
        }

        function renderStatusMessage() {
            const el = queryRole('graph-status');
            if (!el) return;
            if (statusMessage) {
                el.textContent = statusMessage;
                el.hidden = false;
            } else {
                el.textContent = '';
                el.hidden = true;
            }
        }

        function syncInspectorVisibility() {
            if (ownsFocusedInspector() && typeof root.prksRefreshFocusedRightPanelVisibility === 'function') {
                root.prksRefreshFocusedRightPanelVisibility();
            }
            const cy = liveCy;
            scheduleCyResize(cy);
        }

        function renderInspector() {
            const edgeModel = selectedEdgeId ? inspectorEdgeModel(snapshot, selectedEdgeId) : null;
            const model = !edgeModel ? inspectorModel(snapshot, selectedId) : null;
            let html = '';
            if (edgeModel) {
                html +=
                    inspectorHeadHtml(edgeModel.kicker) +
                    '<p class="card-title" id="prks-graph-inspector-title">' +
                    esc(edgeModel.relation) +
                    '</p>' +
                    '<p class="meta-row meta-row--compact research-graph__edge-ends">' +
                    '<span class="research-graph__edge-end">' +
                    esc(edgeModel.source ? edgeModel.source.label : '') +
                    '</span>' +
                    '<span class="research-graph__edge-arrow" aria-hidden="true"> → </span>' +
                    '<span class="research-graph__edge-end">' +
                    esc(edgeModel.target ? edgeModel.target.label : '') +
                    '</span></p>' +
                    inspectorStatsHtml(edgeModel.stats) +
                    '<div class="research-graph__inspector-actions">';
                if (edgeModel.source) {
                    html +=
                        '<button type="button" class="prks-btn prks-btn--secondary" data-graph-open="' +
                        esc(edgeModel.source.id) +
                        '">' +
                        esc(edgeModel.openSourceLabel) +
                        '</button>';
                }
                if (edgeModel.target) {
                    html +=
                        '<button type="button" class="prks-btn prks-btn--secondary" data-graph-open="' +
                        esc(edgeModel.target.id) +
                        '">' +
                        esc(edgeModel.openTargetLabel) +
                        '</button>';
                }
                html += '</div>';
                paintInspector(html);
                return edgeModel;
            }
            if (!model) {
                paintInspector('');
                return model;
            }
            html +=
                inspectorHeadHtml(model.typeLabel) +
                '<p class="card-title" id="prks-graph-inspector-title">' +
                esc(model.label) +
                '</p>' +
                inspectorStatsHtml(model.stats) +
                '<div class="research-graph__inspector-actions">' +
                '<button type="button" class="prks-btn prks-btn--primary" id="prks-graph-open">' +
                esc(model.openLabel) +
                '</button></div>';
            for (let g = 0; g < model.lists.length; g++) {
                const list = model.lists[g];
                html +=
                    '<p class="person-sidebar__section-label">' +
                    esc(list.title) +
                    '</p><div class="research-graph__neighbors">';
                for (let j = 0; j < list.items.length; j++) {
                    html += inspectorNeighborHtml(list.items[j]);
                }
                html += '</div>';
            }
            paintInspector(html);
            return model;
        }

        function renderFindResults() {
            if (!liveDom) return;
            const box = queryRole('graph-find-results');
            if (!box) return;
            const shown = findOpen && !!findQuery;
            const input = queryRole('graph-find');
            const optionId = function (i) { return (box.id || 'prks-graph-find-results') + '-option-' + i; };
            if (input && typeof input.setAttribute === 'function') {
                input.setAttribute('aria-expanded', shown ? 'true' : 'false');
                if (shown && findHits[findIndex]) input.setAttribute('aria-activedescendant', optionId(findIndex));
                else if (typeof input.removeAttribute === 'function') input.removeAttribute('aria-activedescendant');
            }
            box.hidden = !shown;
            if (!findQuery || !findHits.length) {
                box.innerHTML = findQuery ? '<p class="meta-row">' + esc(T('graph.noMatches')) + '</p>' : '';
                return;
            }
            box.innerHTML = findHits
                .map(function (n, i) {
                    return (
                        '<button type="button" id="' +
                        esc(optionId(i)) +
                        '" class="prks-list-row research-graph__find-hit' +
                        (i === findIndex ? ' is-active' : '') +
                        '" role="option" aria-selected="' +
                        (i === findIndex ? 'true' : 'false') +
                        '" data-graph-node="' +
                        esc(n.id) +
                        '">' +
                        esc(n.label) +
                        ' <span class="meta-row">' +
                        esc(typeLabel(n)) +
                        '</span></button>'
                    );
                })
                .join('');
            const active = box.querySelector && box.querySelector('.is-active');
            if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
        }

        function closeFind() {
            findOpen = false;
            renderFindResults();
        }

        function runFind(query) {
            findQuery = String(query || '');
            findHits = findNodesByLabel(snapshot, findQuery);
            findIndex = findHits.length ? 0 : -1;
            findOpen = true;
            renderFindResults();
            return findHits;
        }

        function chooseFindHit(id, refocusFind) {
            closeFind();
            // The pick removes the result button that held focus.
            if (refocusFind) focusRole('graph-find');
            const vis = visibleGraph(snapshot, filters);
            const allowed = vis.nodes.some(function (n) {
                return n.id === id;
            });
            if (!allowed) {
                statusMessage = 'That node is hidden by the current filters.';
                renderStatusMessage();
                return;
            }
            statusMessage = '';
            renderStatusMessage();
            selectNode(id);
        }

        function openSelectedRecord(nodeOrId) {
            const node = typeof nodeOrId === 'string' ? nodeById(snapshot, nodeOrId) : nodeOrId;
            return navigateToNode(node);
        }

        /**
         * Shows the map as large as it can be with one row of the loose records. The rest of their block shows
         * where the canvas has room for it.
         */
        function fit() {
            const cy = liveCy;
            if (!cy) return;
            // Connections can stand in front of the map, which then has no size yet.
            fitWaits = !cy.width();
            if (fitWaits) return;
            const shown = cy.nodes('.graph-node').filter(function (node) {
                return node.style('display') !== 'none';
            });
            if (!shown.length) return;
            const loose = new Set(cy.getElementById(LOOSE_ID).data('ids') || []);
            const boxes = root.prksResearchGraphLayout.overviewBoxes(shown.map(function (node) {
                return Object.assign({ loose: loose.has(node.id()) }, node.position());
            }));
            const all = focusViewport(boxes.all, cy.width(), cy.height());
            const main = focusViewport(boxes.main, cy.width(), cy.height());
            cy.stop();
            cy.viewport(all.zoom < main.zoom ? main : all);
        }

        /** Runs the force layout on one connected part, from `start`. */
        function forcePart(cy, ids, start) {
            // Cytoscape pulls towards this point, so the canvas size moves the result but does not change it.
            const center = { x: cy.height() / 2, y: cy.width() / 2 };
            const part = cy.collection();
            ids.forEach(function (id) {
                const node = cy.getElementById(id);
                const place = start.get(id);
                node.position({ x: center.x + place.x, y: center.y + place.y });
                part.merge(node);
            });
            // One pull for each pair: parallel edges need the room between their records.
            part.merge(part.edgesWith(part).filter(function (edge) {
                return edge.data('firstOfPair');
            }));
            part.layout(coseLayoutOptions()).run();
            return new Map(ids.map(function (id) {
                const place = cy.getElementById(id).position();
                return [id, { x: place.x, y: place.y }];
            }));
        }

        function drawLoose(cy, loose) {
            cy.getElementById(LOOSE_ID).remove();
            if (!loose) return;
            cy.add({
                group: 'nodes',
                data: {
                    id: LOOSE_ID,
                    ids: loose.ids,
                    width: loose.width,
                    height: loose.height,
                    top: loose.y - loose.height / 2,
                    bottom: loose.y + loose.height / 2,
                },
                position: { x: loose.x, y: loose.y },
                classes: LOOSE_ID,
                selectable: false,
                grabbable: false,
            });
        }

        /** A record that a person took out of the block leaves it, and one put back returns. */
        function keepMove(node) {
            const cy = liveCy;
            const layout = root.prksResearchGraphLayout;
            layout.move(layoutMode, node.id(), node.position());
            scheduleNames();
            if (!arrangedLoose || !arrangedLoose.ids.includes(node.id())) return;
            const places = new Map(arrangedLoose.ids.map(function (id) {
                return [id, Object.assign({}, cy.getElementById(id).position())];
            }));
            const moved = layout.moved(layoutMode).set(node.id(), places.get(node.id()));
            cy.batch(function () {
                drawLoose(cy, layout.blockAt(arrangedLoose, places, moved));
            });
            applyGraphFilters(cy, snapshot, filters);
        }

        /**
         * Places every record. The type filters hide records in the arrangement and do not change it;
         * the Research Projects layer is part of it only while it shows.
         */
        function arrange() {
            const cy = liveCy;
            if (!cy) return;
            arrangedProjects = !!filters.projects;
            const shown = visibleGraph(snapshot, Object.assign({}, DEFAULT_FILTERS,
                { people: true, projects: arrangedProjects }));
            const layout = root.prksResearchGraphLayout;
            const arranged = layout.arrange(shown.nodes, shown.edges, layoutMode, function (ids, start) {
                return forcePart(cy, ids, start);
            });
            arrangedLoose = arranged.loose;
            const plan = layout.withMoved(arranged, layout.moved(layoutMode));
            cy.batch(function () {
                plan.places.forEach(function (place, id) {
                    cy.getElementById(id).position(place);
                });
                drawLoose(cy, plan.loose);
            });
            updateGraphSummary(applyGraphFilters(cy, snapshot, filters));
            applySelectionContext(cy);
            fit();
        }

        function resetLayout() {
            root.prksResearchGraphLayout.forgetMoved(layoutMode);
            arrange();
        }

        function syncLayoutButton() {
            const button = queryRole('graph-layout');
            if (button) button.setAttribute('aria-pressed', String(layoutMode === 'hierarchy'));
        }

        function toggleHierarchy() {
            layoutMode = layoutMode === 'hierarchy' ? 'network' : 'hierarchy';
            root.prksResearchGraphLayout.setMode(layoutMode);
            syncLayoutButton();
            arrange();
        }

        function focusRole(role) {
            const el = queryRole(role);
            if (el && typeof el.focus === 'function') el.focus();
        }

        function auxPanelEls() {
            return {
                filtersBtn: queryRole('graph-filters-toggle'),
                filtersPanel: queryRole('graph-filters-panel'),
                legendBtn: queryRole('graph-legend-toggle'),
                legendPanel: queryRole('graph-legend-panel'),
            };
        }

        function setAuxPanelOpen(which, open) {
            const els = auxPanelEls();
            const btn = which === 'filters' ? els.filtersBtn : els.legendBtn;
            const panel = which === 'filters' ? els.filtersPanel : els.legendPanel;
            if (panel) panel.hidden = !open;
            if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        }

        function toggleAuxPanel(which) {
            const els = auxPanelEls();
            const panel = which === 'filters' ? els.filtersPanel : els.legendPanel;
            const isOpen = !!(panel && !panel.hidden);
            setAuxPanelOpen('filters', false);
            setAuxPanelOpen('legend', false);
            if (!isOpen) setAuxPanelOpen(which, true);
        }

        function bindShell(host) {
            liveDom = host && host.querySelector ? host.querySelector('.research-graph') : null;
            if (!liveDom) return;
            syncLayoutButton();
            const repaint = function () {
                if (!liveCy) return;
                liveCy.style(cytoscapeStyle());
                applySelectionContext(liveCy);
            };
            listen(root.matchMedia && root.matchMedia('(prefers-color-scheme: dark)'), 'change', repaint);
            if (typeof MutationObserver === 'function') {
                const theme = new MutationObserver(repaint);
                theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
                unbinders.push(function () { theme.disconnect(); });
            }
            listen(liveDom, 'click', function (ev) {
                const t = ev.target;
                if (!t || !t.closest) return;
                const hit = t.closest('[data-graph-node]');
                if (hit) {
                    ev.preventDefault();
                    chooseFindHit(hit.getAttribute('data-graph-node'),
                        !!hit.closest('[data-prks-role="graph-find-results"]'));
                    return;
                }
                if (t.id === 'prks-graph-open' || (t.closest && t.closest('#prks-graph-open'))) {
                    ev.preventDefault();
                    openSelectedRecord(selectedId);
                    return;
                }
                const openBtn = t.closest('[data-graph-open]');
                if (openBtn) {
                    ev.preventDefault();
                    openSelectedRecord(openBtn.getAttribute('data-graph-open'));
                    return;
                }
                if (t.closest('[data-prks-role="graph-fit"]')) {
                    fit();
                    return;
                }
                if (t.closest('[data-prks-role="graph-reset"]')) {
                    resetLayout();
                    return;
                }
                if (t.closest('[data-prks-role="graph-layout"]')) {
                    toggleHierarchy();
                    return;
                }
                if (t.closest('[data-prks-role="graph-filters-reset"]')) {
                    resetFilters();
                    // The button goes when nothing is left to reset.
                    focusRole('graph-filters-toggle');
                    return;
                }
                if (t.closest('[data-prks-role="graph-filters-toggle"]')) {
                    toggleAuxPanel('filters');
                    return;
                }
                if (t.closest('[data-prks-role="graph-legend-toggle"]')) {
                    toggleAuxPanel('legend');
                }
            });
            listen(liveDom, 'keydown', function (ev) {
                if (ev.key !== 'Escape') return;
                const t = ev.target;
                if (!t || !t.closest) return;
                const els = auxPanelEls();
                const partOfFilters = !!(
                    t.closest('[data-prks-role="graph-filters-panel"]') ||
                    t.closest('[data-prks-role="graph-filters-toggle"]')
                );
                const partOfLegend = !!(
                    t.closest('[data-prks-role="graph-legend-panel"]') ||
                    t.closest('[data-prks-role="graph-legend-toggle"]')
                );
                if (partOfFilters && els.filtersPanel && !els.filtersPanel.hidden) {
                    ev.stopPropagation();
                    setAuxPanelOpen('filters', false);
                    focusRole('graph-filters-toggle');
                } else if (partOfLegend && els.legendPanel && !els.legendPanel.hidden) {
                    ev.stopPropagation();
                    setAuxPanelOpen('legend', false);
                    focusRole('graph-legend-toggle');
                }
            });
            const findInput = queryRole('graph-find');
            if (findInput) {
                listen(findInput, 'input', function () {
                    runFind(findInput.value);
                });
                listen(findInput, 'keydown', function (ev) {
                    if (ev.key === 'ArrowDown') {
                        ev.preventDefault();
                        if (findHits.length) {
                            findIndex = findOpen ? Math.min(findHits.length - 1, findIndex + 1) : findIndex;
                            findOpen = true;
                            renderFindResults();
                        }
                    } else if (ev.key === 'ArrowUp') {
                        ev.preventDefault();
                        if (findHits.length) {
                            findIndex = findOpen ? Math.max(0, findIndex - 1) : findIndex;
                            findOpen = true;
                            renderFindResults();
                        }
                    } else if (ev.key === 'Enter') {
                        ev.preventDefault();
                        if (findOpen && findIndex >= 0 && findHits[findIndex]) chooseFindHit(findHits[findIndex].id);
                    } else if (ev.key === 'Escape') {
                        findInput.value = '';
                        runFind('');
                    }
                });
            }
            const findBox = queryRole('graph-find-box');
            if (findBox) {
                // A press keeps the focus in the field, so the list is still there for the click.
                listen(queryRole('graph-find-results'), 'mousedown', function (ev) { ev.preventDefault(); });
                listen(findBox, 'focusout', function (ev) {
                    if (findOpen && !findBox.contains(ev.relatedTarget)) closeFind();
                });
            }
            const filterRoot = liveDom.querySelectorAll ? liveDom : host;
            const filterEls =
                filterRoot && filterRoot.querySelectorAll
                    ? filterRoot.querySelectorAll('[data-graph-filter]')
                    : [];
            Array.prototype.forEach.call(filterEls, function (el) {
                listen(el, 'change', function () {
                    const key = el.getAttribute('data-graph-filter');
                    if (!key) return;
                    if (key === 'people') {
                        void reloadGraph(!!el.checked).then(function (shown) {
                            if (shown) rememberFilter('people');
                        });
                        return;
                    }
                    filters[key] = !!el.checked;
                    rememberFilter(key);
                    showFilteredGraph();
                });
            });
        }

        function rememberFilter(key) {
            if (ctx) tabFilters.set(ctx, Object.assign({}, tabFilters.get(ctx), { [key]: filters[key] }));
        }

        function showFilteredGraph() {
            const vis = applyGraphFilters(liveCy, snapshot, filters);
            scheduleNames();
            updateGraphSummary(vis);
            if (arrangedProjects !== !!filters.projects) arrange();
            const selectedNodeStillVisible =
                !selectedId ||
                vis.nodes.some(function (n) {
                    return n.id === selectedId;
                });
            const selectedEdgeStillVisible =
                !selectedEdgeId ||
                vis.edges.some(function (e) {
                    return e.id === selectedEdgeId;
                });
            if (!selectedNodeStillVisible || !selectedEdgeStillVisible) {
                clearGraphSelection();
            } else if (selectedId || selectedEdgeId) {
                applySelectionContext(liveCy);
            }
        }

        function resetFilters() {
            tabFilters.delete(ctx);
            filters = Object.assign({}, routeFilters, { people: filters.people });
            syncFilterInputs();
            showFilteredGraph();
            const people = requestedPeople !== null ? requestedPeople : filters.people;
            if (people !== routeFilters.people) void reloadGraph(routeFilters.people);
        }

        function graphStageMarkup() {
            return (
                '<div class="research-graph__stage" data-prks-role="graph-stage">' +
                '<div class="prks-panel research-graph__canvas-wrap"><div class="research-graph__canvas" data-prks-role="graph-canvas" role="img" aria-label="' + esc(T('graph.canvas')) + '"></div></div>' +
                '</div>'
            );
        }

        function graphDerivedMarkup() {
            return '<p class="meta-row" role="status" data-prks-role="graph-derived-off">' + esc(T('graph.derivedOff')) + '</p>';
        }

        /** Vue shows the failure in place of the graph. */
        function publishGraphFailure(host, opts) {
            const target = liveDom || host;
            if (!target || !target.dispatchEvent || typeof CustomEvent !== 'function') return;
            const offline = opts.offlineUnavailable;
            target.dispatchEvent(new CustomEvent('prks-graph-failure', {
                bubbles: true,
                detail: {
                    kind: opts.tooLarge ? 'too-large' : offline ? 'offline' : 'failed',
                    message: T(opts.tooLarge
                        ? 'graph.failure.tooLarge'
                        : !offline ? 'graph.failure.load' : includePeople ? 'graph.failure.variantOffline' : 'graph.failure.offline'),
                },
            }));
        }

        function usesAdoptedShell(host) {
            const scope = host || container;
            if (!scope || typeof scope.querySelector !== 'function') return false;
            if (scope.getAttribute && scope.hasAttribute && scope.hasAttribute('data-prks-research-graph')) return true;
            return !!scope.querySelector('[data-prks-research-graph]');
        }

        function graphBodyEl(host) {
            return queryGraphRole(host, 'graph-body') || (liveDom && queryGraphRole(liveDom, 'graph-body'));
        }

        function setDerivedNote(host, on) {
            const note = queryGraphRole(host, 'graph-derived-off') || (liveDom && queryGraphRole(liveDom, 'graph-derived-off'));
            if (!note) return;
            note.hidden = !on;
        }

        function updateGraphSummary(visible) {
            // One filtered projection for both presentations, scoped to this pane.
            if (liveDom && liveDom.dispatchEvent && typeof CustomEvent === 'function') {
                liveDom.dispatchEvent(new CustomEvent('prks-connections', {
                    detail: visible && {
                        changes: NODE_FILTER_KEYS.concat(EDGE_FILTER_KEYS).filter(function (key) {
                            return !!filters[key] !== !!routeFilters[key];
                        }).length,
                        total: snapshot && Array.isArray(snapshot.nodes) ? snapshot.nodes.length : 0,
                        nodes: visible.nodes,
                        edges: visible.edges.map(function (edge) {
                            return { id: edge.id, source: edge.source, target: edge.target, label: canvasLabelForEdge(edge) };
                        }),
                    },
                }));
            }
            const summary = queryRole('graph-summary');
            if (!summary) return;
            const ready = visible && snapshot && Array.isArray(snapshot.nodes);
            const showSummary = ready && snapshot.nodes.length > 0 && visible.nodes.length <= 5;
            summary.hidden = !showSummary;
            if (!showSummary) summary.textContent = '';
            else if (!visible.nodes.length) summary.textContent = T('graph.filteredEmpty');
            else summary.textContent = T('graph.sparseSummary', {
                nodes: visible.nodes.length,
                edges: visible.edges.length,
            });
        }

        function paintAdoptedBody(host, htmlOpts) {
            const body = graphBodyEl(host);
            if (!body) return false;
            const failed = htmlOpts && (htmlOpts.tooLarge || htmlOpts.offlineUnavailable || htmlOpts.loadError);
            if (failed) {
                updateGraphSummary(null);
                body.innerHTML = '';
                publishGraphFailure(host, htmlOpts);
                return true;
            }
            if (!queryGraphRole(host, 'graph-canvas') && !(liveDom && queryGraphRole(liveDom, 'graph-canvas'))) {
                body.innerHTML = graphStageMarkup() + (htmlOpts && htmlOpts.derivedOff ? graphDerivedMarkup() : '');
            }
            setDerivedNote(host, !!(htmlOpts && htmlOpts.derivedOff));
            return true;
        }

        function applyFocusAfterLayout() {
            const focus = pendingFocus;
            pendingFocus = '';
            if (!focus) {
                if (selectedEdgeId && edgeById(snapshot, selectedEdgeId)) selectEdge(selectedEdgeId);
                else {
                    selectedEdgeId = '';
                    renderInspector();
                }
                return;
            }
            const node = nodeById(snapshot, focus);
            if (!node) {
                if (!statusMessage) statusMessage = 'Requested node is not present in this graph.';
                renderStatusMessage();
                renderInspector();
                return;
            }
            // The first load can fall back after a failed variant request. Its status stays.
            renderStatusMessage();
            selectNode(focus);
        }

        function mountCytoscape(host) {
            const canvas = queryGraphRole(host, 'graph-canvas') || queryRole('graph-canvas');
            if (!canvas || typeof root.cytoscape !== 'function') return;
            teardownCy();
            liveDom = host && host.querySelector ? host.querySelector('.research-graph') : liveDom;
            liveCy = root.cytoscape({
                container: canvas,
                elements: toCytoscapeElements(snapshot),
                style: cytoscapeStyle(),
                layout: { name: 'preset' },
                wheelSensitivity: 0.35,
                minZoom: MIN_ZOOM,
                maxZoom: 3,
                boxSelectionEnabled: false,
                autoungrabify: false,
                autounselectify: false,
            });
            retainLiveGraph();
            observeCanvas(canvas);
            liveCy.on('tap', 'node', function (evt) {
                const id = evt.target.id();
                selectNode(id, { center: false });
            });
            liveCy.on('tap', 'edge', function (evt) {
                selectEdge(evt.target.id());
            });
            liveCy.on('tap', function (evt) {
                if (evt.target === liveCy) {
                    clearGraphSelection();
                }
            });
            liveCy.on('mouseover', 'edge', function (evt) {
                hoverEdgeId = evt.target.id();
                updateEdgeLabels(liveCy);
            });
            liveCy.on('mouseout', 'edge', function () {
                hoverEdgeId = '';
                updateEdgeLabels(liveCy);
            });
            liveCy.on('dbltap', 'node', function (evt) {
                openSelectedRecord(evt.target.id());
            });
            liveCy.on('mouseover', 'node', function (evt) {
                evt.target.addClass('graph-node--named');
            });
            liveCy.on('mouseout', 'node', function (evt) {
                evt.target.removeClass('graph-node--named');
            });
            liveCy.on('zoom', scheduleNames);
            liveCy.on('dragfree', 'node', function (evt) {
                keepMove(evt.target);
            });
            arrange();
            applyFocusAfterLayout();
        }

        function syncFilterInputs() {
            if (!liveDom || !liveDom.querySelectorAll) return;
            Array.prototype.forEach.call(liveDom.querySelectorAll('[data-graph-filter]'), function (el) {
                el.checked = !!filters[el.getAttribute('data-graph-filter')];
            });
        }

        /* The Projects choice is a filter of this page. It needs the layer in the snapshot. */
        function syncProjectsCheckbox() {
            const el = liveDom && liveDom.querySelector ? liveDom.querySelector('[data-graph-filter="projects"]') : null;
            const held = !!(snapshot && snapshot.meta && snapshot.meta.projects_included);
            if (!held) filters.projects = false;
            if (!el) return;
            el.checked = !!filters.projects;
            el.disabled = !held;
            if (held) el.removeAttribute('title');
            else el.setAttribute('title', T('graph.projectsUnavailable'));
        }

        async function loadSnapshot(people, signal) {
            const result = typeof options.loadSnapshot === 'function'
                ? await options.loadSnapshot(people, signal)
                : { snapshot: await root.fetchResearchGraph({ people: people, signal: signal }), source: 'server', cachedAt: null };
            if (result.source === 'unavailable') {
                const err = new Error('Research Graph not available offline');
                err.code = 'graph_offline_unavailable';
                throw err;
            }
            return result;
        }

        function applyProvenance(result) {
            if (typeof options.onSnapshot === 'function') options.onSnapshot(result);
        }

        async function reloadGraph(nextPeople) {
            // A reload that supersedes the first load and then fails would leave no graph.
            if (initialLoad) await initialLoad.catch(function () {});
            if (destroyed || !liveDom) return false;
            const wantPeople = nextPeople !== undefined ? !!nextPeople
                : requestedPeople !== null ? requestedPeople : includePeople;
            requestedPeople = wantPeople;
            const prevPeople = includePeople;
            const originDom = liveDom;
            const host = originDom.parentNode;
            const gen = (reloadGeneration += 1);
            try {
                const result = await loadSnapshot(wantPeople, graphRouteSignal);
                const data = result.snapshot;
                if (graphReloadIsStale(gen, originDom)) return false;
                requestedPeople = null;
                if (!ownerStillMounts()) {
                    destroy();
                    return false;
                }
                includePeople = wantPeople;
                filters.people = wantPeople;
                const keep = selectedId || pendingFocus;
                snapshot = data;
                statusMessage = '';
                renderStatusMessage();
                const kept = keep ? nodeById(snapshot, keep) : null;
                if (kept && nodeVisible(kept, filters)) pendingFocus = keep;
                else {
                    pendingFocus = '';
                    selectedId = '';
                }
                if (!host || !usesAdoptedShell(host)) return false;
                const htmlOpts = {
                    derivedOff: data.meta && data.meta.derived_note_edges_available === false,
                };
                teardownCy();
                unbindAll();
                paintAdoptedBody(host, htmlOpts);
                bindShell(host);
                syncFilterInputs();
                syncProjectsCheckbox();
                mountCytoscape(host);
                applyProvenance(result);
                if (typeof root.prksRefreshIcons === 'function') root.prksRefreshIcons(host);
                return true;
            } catch (e) {
                if (graphReloadIsStale(gen, originDom)) return false;
                requestedPeople = null;
                if (typeof root.prksIsAbortError === 'function' && root.prksIsAbortError(e)) return false;
                includePeople = prevPeople;
                filters.people = prevPeople;
                syncFilterInputs();
                statusMessage = variantFailureMessage(e, wantPeople);
                renderStatusMessage();
                return false;
            }
        }

        function variantFailureMessage(e, people) {
            return e && e.code === 'graph_offline_unavailable'
                ? T(people ? 'graph.failure.peopleOffline' : 'graph.failure.coreOffline')
                : reloadGraphFailureMessage(e);
        }

        /** The first snapshot. People that only an earlier choice asks for are left out when they cannot be read. */
        async function loadFirstSnapshot(people, required) {
            try {
                return await loadSnapshot(people, options.signal);
            } catch (e) {
                if (!people || required || (typeof root.prksIsAbortError === 'function' && root.prksIsAbortError(e))) throw e;
                const result = await loadSnapshot(false, options.signal);
                statusMessage = variantFailureMessage(e, true);
                includePeople = false;
                filters.people = false;
                return result;
            }
        }

        function start() {
            initialLoad = startOnce();
            const settled = function () {
                initialLoad = null;
            };
            initialLoad.then(settled, settled);
            return initialLoad;
        }

        async function startOnce() {
            if (destroyed) return;
            const focus = String(options.focus || '');
            const peopleRequired = peopleRequiredForFocus(focus);
            const chosen = tabFilters.get(ctx) || {};
            routeFilters = Object.assign({}, DEFAULT_FILTERS, {
                people: peopleRequired,
                projects: projectsRequiredForFocus(focus),
            });
            includePeople = peopleRequired || !!chosen.people;
            filters = Object.assign({}, routeFilters, chosen, { people: includePeople });
            pendingFocus = focus;
            statusMessage = '';
            selectedId = '';
            selectedEdgeId = '';
            hoverEdgeId = '';
            findQuery = '';
            findHits = [];
            findIndex = -1;
            findOpen = false;
            graphRouteSignal = options.signal || graphRouteSignal;
            if (!container || !usesAdoptedShell(container)) {
                destroy();
                return;
            }
            if (!ownerStillMounts()) {
                destroy();
                return;
            }
            const gen = (reloadGeneration += 1);
            requestedPeople = null;
            const originHost = container;
            bindShell(container);
            updateGraphSummary(null);
            syncFilterInputs();
            try {
                const result = await loadFirstSnapshot(includePeople, peopleRequired);
                const data = result.snapshot;
                if (destroyed || gen !== reloadGeneration) return;
                if (!claimMount()) return;
                snapshot = data;
                routeFilters.projects = projectsRequiredForFocus(focus, data);
                filters.projects = routeFilters.projects || !!chosen.projects;
                // A focus shows its record, also when an earlier choice hides that kind.
                const focusKey = nodeFilterKey(nodeById(data, focus));
                if (focusKey) filters[focusKey] = true;
                const htmlOpts = {
                    derivedOff: data.meta && data.meta.derived_note_edges_available === false,
                };
                paintAdoptedBody(originHost, htmlOpts);
                syncFilterInputs();
                syncProjectsCheckbox();
                mountCytoscape(originHost);
                renderStatusMessage();
                applyProvenance(result);
            } catch (e) {
                if (destroyed || gen !== reloadGeneration) return;
                if (!claimMount()) return;
                if (typeof root.prksIsAbortError === 'function' && root.prksIsAbortError(e)) return;
                const tooLarge = e && e.code === 'graph_too_large';
                const htmlOpts = {
                    tooLarge: tooLarge,
                    loadError: !tooLarge,
                    offlineUnavailable: e && e.code === 'graph_offline_unavailable',
                };
                paintAdoptedBody(originHost, htmlOpts);
            }
        }

        const runtime = {
            start: start,
            reload: reloadGraph,
            fit: fit,
            resetLayout: resetLayout,
            destroy: destroy,
            debug: debug,
            selectNode: selectNode,
            selectEdge: selectEdge,
            clearSelection: clearGraphSelection,
            renderInspector: renderInspector,
            openSelectedRecord: openSelectedRecord,
            getSelectedId: function () {
                return selectedId;
            },
            getSelectedEdgeId: function () {
                return selectedEdgeId;
            },
            hasSelection: function () {
                return !!(selectedId || selectedEdgeId);
            },
        };
        return runtime;
    }

    function renderResearchGraph(container, opts) {
        const options = opts || {};
        const ctx = resolveGraphCtx(options);
        if (container && container.__prksGraphRuntime && typeof container.__prksGraphRuntime.destroy === 'function') {
            container.__prksGraphRuntime.destroy();
        }
        const registry = ctx && ctx.resourceRegistry ? ctx.resourceRegistry : null;
        const ticket = ctx && typeof ctx.resourceTicket === 'function'
            ? ctx.resourceTicket(typeof options.routeGen === 'number' ? options.routeGen : undefined)
            : null;
        const runtime = createResearchGraphRuntime(ctx, container, options, {
            registry: registry,
            ticket: ticket,
        });
        let attached = 'rejected';
        if (registry && ticket && typeof registry.register === 'function') {
            attached = registry.register(ticket, {
                kind: 'researchGraph',
                value: runtime,
                suspendable: false,
                dispose: function () {
                    runtime.destroy();
                },
            });
        }
        if (attached === 'rejected') {
            runtime.destroy();
            return Promise.resolve();
        }
        if (container) container.__prksGraphRuntime = runtime;
        return runtime.start();
    }

    function prksReleaseResearchGraph(ctx) {
        if (!ctx || !ctx.resourceRegistry || typeof ctx.resourceRegistry.dispose !== 'function') return;
        ctx.resourceRegistry.dispose('researchGraph');
    }

    function destroyResearchGraph(container) {
        if (container && container.__prksGraphRuntime && typeof container.__prksGraphRuntime.destroy === 'function') {
            container.__prksGraphRuntime.destroy();
            return;
        }
        const ctx = typeof root.prksGetFocusedTabContext === 'function' ? root.prksGetFocusedTabContext() : null;
        if (ctx && ctx.resourceRegistry && typeof ctx.resourceRegistry.dispose === 'function') {
            ctx.resourceRegistry.dispose('researchGraph');
        }
    }

    function prksGetResearchGraphDebug(tabId) {
        const ctx = tabId && root.prksGetTabContext
            ? root.prksGetTabContext(tabId)
            : root.prksGetFocusedTabContext && root.prksGetFocusedTabContext();
        const rt = readGraphRuntime(ctx);
        if (rt && rt.debug) return rt.debug();
        return null;
    }

    function openSelectedRecord(nodeOrId) {
        if (typeof nodeOrId !== 'string') return navigateToNode(nodeOrId);
        const rt = resolveActiveRuntime();
        if (rt && typeof rt.openSelectedRecord === 'function') return rt.openSelectedRecord(nodeOrId);
        return false;
    }

    function reloadGraph(nextPeople) {
        const rt = resolveActiveRuntime();
        if (rt && typeof rt.reload === 'function') return rt.reload(nextPeople);
        return Promise.resolve(false);
    }

    function selectGraphNode(id, opts) {
        const rt = resolveActiveRuntime();
        if (rt && typeof rt.selectNode === 'function') return rt.selectNode(id, opts);
        return '';
    }

    function selectGraphEdge(id) {
        const rt = resolveActiveRuntime();
        if (rt && typeof rt.selectEdge === 'function') return rt.selectEdge(id);
        return '';
    }

    function clearGraphSelection() {
        const rt = resolveActiveRuntime();
        if (rt && typeof rt.clearSelection === 'function') return rt.clearSelection();
    }

    function renderGraphInspector() {
        const rt = resolveActiveRuntime();
        if (rt && typeof rt.renderInspector === 'function') return rt.renderInspector();
        return null;
    }

    function researchGraphHasInspectorSelection() {
        const rt = resolveActiveRuntime();
        return !!(rt && typeof rt.hasSelection === 'function' && rt.hasSelection());
    }

    const api = {
        renderResearchGraph: renderResearchGraph,
        destroyResearchGraph: destroyResearchGraph,
        prksReleaseResearchGraph: prksReleaseResearchGraph,
        createResearchGraphRuntime: createResearchGraphRuntime,
        prksGetResearchGraphDebug: prksGetResearchGraphDebug,
        reloadGraph: reloadGraph,
        peopleRequiredForFocus: peopleRequiredForFocus,
        focusViewport: focusViewport,
        projectsRequiredForFocus: projectsRequiredForFocus,
        prksIsProjectsGraphLayer: isProjectsLayer,
        prksWithProjectsGraphLayer: withProjectsLayer,
        prksResearchGraphHasInspectorSelection: researchGraphHasInspectorSelection,
        getSelectedGraphNodeId: function () {
            const rt = resolveActiveRuntime();
            return rt && typeof rt.getSelectedId === 'function' ? rt.getSelectedId() : '';
        },
        getSelectedGraphEdgeId: function () {
            const rt = resolveActiveRuntime();
            return rt && typeof rt.getSelectedEdgeId === 'function' ? rt.getSelectedEdgeId() : '';
        },
        toCytoscapeElements: toCytoscapeElements,
        displayLabelForEdge: displayLabelForEdge,
        canvasLabelForEdge: canvasLabelForEdge,
        inspectorLabelForEdge: inspectorLabelForEdge,
        cytoscapeStyle: cytoscapeStyle,
        edgeShouldShowCanvasLabel: edgeShouldShowCanvasLabel,
        selectionContextIds: selectionContextIds,
        inspectorEdgeModel: inspectorEdgeModel,
        nodeClasses: nodeClasses,
        edgeClasses: edgeClasses,
        visibleGraph: visibleGraph,
        applyGraphFilters: applyGraphFilters,
        findNodesByLabel: findNodesByLabel,
        inspectorModel: inspectorModel,
        neighborGroups: neighborGroups,
        openSelectedRecord: openSelectedRecord,
        selectGraphNode: selectGraphNode,
        selectGraphEdge: selectGraphEdge,
        clearGraphSelection: clearGraphSelection,
        renderGraphInspector: renderGraphInspector,
        defaultGraphFilters: function () {
            return Object.assign({}, DEFAULT_FILTERS);
        },
    };
    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : typeof global !== 'undefined' ? global : this);
