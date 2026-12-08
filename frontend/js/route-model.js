var prksRouteModel = (function(exports) {
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
	// src/i18n/source.ts
	var englishPlural = new Intl.PluralRules("en");
	var englishNumber = (value) => new Intl.NumberFormat("en").format(value);
	/**
	* The English message for `key` in `tree`, with its parameters, or null when the tree lacks it.
	* Numbers go through `formatNumber`: the wording is English, the digits follow the device.
	*/
	function sourceMessage(tree, key, params, formatNumber = englishNumber) {
		const parts = key.split(".");
		const leaf = parts.pop();
		let node = tree;
		for (const part of parts) {
			if (!node || typeof node === "string") return null;
			node = node[part];
		}
		if (!node || typeof node === "string") return null;
		const count = params?.count;
		let text = node[leaf];
		if (typeof text !== "string" && typeof count === "number") text = node[`${leaf}_${englishPlural.select(count)}`] ?? node[`${leaf}_other`];
		if (typeof text !== "string") return null;
		return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name) => {
			if (!params || !Object.prototype.hasOwnProperty.call(params, name)) return match;
			const value = params[name];
			return typeof value === "number" ? formatNumber(value) : String(value);
		});
	}
	function i18nRuntime() {
		const runtime = globalThis.prksI18n;
		if (!runtime) throw new Error("PRKS i18n: /js/i18n.js did not load before this module");
		return runtime;
	}
	var source = null;
	function lookup(key, params, tree) {
		const runtime = i18nRuntime();
		const text = runtime.t(key, params);
		if (text !== key || !tree) return text;
		const format = runtime.format;
		return sourceMessage(tree, key, params, typeof format?.number === "function" ? (value) => format.number(value) : void 0) ?? text;
	}
	/** The message for `key` in the active locale, English when that locale lacks it. */
	function t$1(key, ...args) {
		return lookup(key, args[0], source);
	}
	/** `t` for a bundle that carries only the English catalog of one surface, such as a classic script. */
	function withSourceFallback(surface, english) {
		const own = { [surface]: english };
		return ((key, params) => {
			const text = lookup(key, params, source);
			return text === key ? lookup(key, params, own) : text;
		});
	}
	// src/domain/labels.ts
	var WORK_STATUS_KEYS = {
		"Not Started": "common.workStatus.notStarted",
		Planned: "common.workStatus.planned",
		"In Progress": "common.workStatus.inProgress",
		Completed: "common.workStatus.completed",
		Paused: "common.workStatus.paused"
	};
	/** The display label of a stored Work status. The stored value never changes with the language. */
	function workStatusLabel(status) {
		return t$1(WORK_STATUS_KEYS[status]);
	}
	var ROLE_KEYS = {
		Author: "common.role.author",
		Editor: "common.role.editor",
		Reviewer: "common.role.reviewer",
		Mentioned: "common.role.mentioned",
		Translator: "common.role.translator",
		Introduction: "common.role.introduction",
		Foreword: "common.role.foreword",
		Afterword: "common.role.afterword",
		Linked: "common.role.linked"
	};
	/** The display label of a stored role type. An unknown stored value shows as stored. */
	function roleLabel(role) {
		const key = Object.hasOwn(ROLE_KEYS, role) ? ROLE_KEYS[role] : void 0;
		return key ? t$1(key) : role;
	}
	// src/domain/people-roles.ts
	/**
	* The People/Processing bibliographic role subset. Intentionally excludes
	* Mentioned, which stays a Work-role-only type. Mirrors backend
	* role_rules.PEOPLE_ROLE_TYPES; pinned by tests/test_contract_parity.py.
	*
	* Domain owner: the route parser imports it to mark known `#/people/role/…`
	* roles; People and Processing code import it directly, not through routing.
	*/
	var PEOPLE_ROLES = [
		"Author",
		"Editor",
		"Reviewer",
		"Translator",
		"Introduction",
		"Foreword",
		"Afterword"
	];
	function isPeopleRole(value) {
		return PEOPLE_ROLES.indexOf(value) >= 0;
	}
	// src/domain/work-status.ts
	/**
	* Work progress status vocabulary. Mirrors the DB check and backend
	* metadata_rules.WORK_STATUSES; pinned by tests/test_contract_parity.py.
	*
	* Domain owner: the route parser imports it to validate `#/progress`, and
	* Work and Progress code import it directly, not through routing.
	*/
	var WORK_STATUSES = [
		"Not Started",
		"Planned",
		"In Progress",
		"Completed",
		"Paused"
	];
	function isWorkStatus(value) {
		return WORK_STATUSES.indexOf(value) >= 0;
	}
	var routes_default = {
		folders: { "title": "Folders" },
		folderDetail: { "title": "Folder" },
		recent: {
			"title": "Recent",
			"back": "Recently opened"
		},
		savedViews: { "title": "Saved Views" },
		savedViewDetail: { "title": "Saved View" },
		types: {
			"title": "File Types",
			"back": "File types"
		},
		typeDetail: {
			"title": "File Type",
			"back": "File type"
		},
		playlists: { "title": "Playlists" },
		playlistDetail: { "title": "Playlist" },
		tags: { "title": "Tags" },
		publishers: { "title": "Publishers" },
		people: { "title": "People" },
		person: { "title": "Person" },
		peopleRole: { "title": "People" },
		peopleGroups: {
			"title": "Groups",
			"loading": "People Groups"
		},
		personGroupDetail: { "title": "Group" },
		concepts: { "title": "Concepts" },
		conceptDetail: { "title": "Concept" },
		positions: { "title": "Positions" },
		positionDetail: { "title": "Position" },
		"arguments": { "title": "Arguments & Stances" },
		argumentDetail: { "title": "Argument" },
		projects: { "title": "Research Projects" },
		projectDetail: { "title": "Research Project" },
		researchGraph: { "title": "Research Graph" },
		progress: { "title": "Progress" },
		processingFiles: { "title": "Files for Processing" },
		search: {
			"title": "Search",
			"back": "Search results"
		},
		work: {
			"title": "File",
			"loading": "Work"
		},
		unknown: {
			"title": "Page not found",
			"loading": "Loading",
			"back": "Folders",
			"goToFolders": "Go to Folders",
			"noPage": "PRKS has no page at {{hash}}. Check the link, or go back.",
			"loadFailed": "Could not load this view.",
			"partialData": "Some data could not be loaded.",
			"notFound": "Not found",
			"loadFailedTitle": "Could not load this view"
		},
		loadingView: "Loading view..."
	};
	// src/routing/route-model.ts
	/**
	* Typed PRKS route model: the hash parser, the route registry, and
	* canonical hashes. This is the only hash parser. It is not a router:
	* the coordinator in `app.js` still loads and dispatches each route, and
	* `navigation.js` keeps session state, Back, titles, and sidebar matching.
	*
	* The maintainer build emits this module as the classic script
	* `frontend/js/route-model.js` (global `prksRouteModel`), loaded before
	* `navigation.js`, which publishes the same names on `window`. That script also
	* bundles the domain vocabularies the parser validates against (`src/domain/`),
	* which own those lists. Vue imports each module directly.
	*/
	var HOME_HASH = "#/folders";
	var t = withSourceFallback("routes", routes_default);
	var TAB_TITLE_KEYS = /* @__PURE__ */ new WeakMap();
	/** Labels resolve on each read, so they follow the active language. */
	function route([title, loading = title, back = title], meta) {
		const resolved = {
			...meta,
			get title() {
				return t(title);
			},
			get loadingTitle() {
				return t(loading);
			},
			get backLabel() {
				return t(back);
			}
		};
		TAB_TITLE_KEYS.set(resolved, {
			route: title,
			loading
		});
		return resolved;
	}
	var ROUTE_META = {
		folders: route(["routes.folders.title"], {
			navHref: "#/folders",
			fallbackBack: "#/folders",
			sectionHash: "#/folders",
			tabIcon: "folder"
		}),
		"folder-detail": route(["routes.folderDetail.title"], {
			navHref: "#/folders",
			fallbackBack: "#/folders",
			sectionHash: "#/folders",
			detail: true,
			tabIcon: "folder"
		}),
		recent: route([
			"routes.recent.title",
			void 0,
			"routes.recent.back"
		], {
			navHref: "#/recent",
			fallbackBack: "#/folders",
			sectionHash: "#/recent",
			tabIcon: "clock"
		}),
		"saved-views": route(["routes.savedViews.title"], {
			navHref: "#/views",
			fallbackBack: "#/views",
			sectionHash: "#/views",
			tabIcon: "bookmark"
		}),
		"saved-view-detail": route(["routes.savedViewDetail.title"], {
			navHref: "#/views",
			fallbackBack: "#/views",
			sectionHash: "#/views",
			detail: true,
			tabIcon: "bookmark"
		}),
		types: route([
			"routes.types.title",
			void 0,
			"routes.types.back"
		], {
			navHref: "#/types",
			fallbackBack: "#/types",
			sectionHash: "#/types",
			tabIcon: "library"
		}),
		"type-detail": route([
			"routes.typeDetail.title",
			void 0,
			"routes.typeDetail.back"
		], {
			navHref: "#/types",
			fallbackBack: "#/types",
			sectionHash: "#/types",
			detail: true,
			tabIcon: "library"
		}),
		playlists: route(["routes.playlists.title"], {
			navHref: "#/playlists",
			fallbackBack: "#/playlists",
			sectionHash: "#/playlists",
			tabIcon: "clapperboard"
		}),
		"playlist-detail": route(["routes.playlistDetail.title"], {
			navHref: "#/playlists",
			fallbackBack: "#/playlists",
			sectionHash: "#/playlists",
			detail: true,
			tabIcon: "clapperboard"
		}),
		tags: route(["routes.tags.title"], {
			navHref: "#/tags",
			fallbackBack: "#/folders",
			sectionHash: "#/tags",
			tabIcon: "tags"
		}),
		publishers: route(["routes.publishers.title"], {
			navHref: "#/publishers",
			fallbackBack: "#/folders",
			sectionHash: "#/publishers",
			tabIcon: "building-2"
		}),
		people: route(["routes.people.title"], {
			navHref: "#/people",
			fallbackBack: "#/people",
			sectionHash: "#/people",
			tabIcon: "users"
		}),
		person: route(["routes.person.title"], {
			navHref: "#/people",
			fallbackBack: "#/people",
			sectionHash: "#/people",
			detail: true,
			tabIcon: "user"
		}),
		"people-role": route(["routes.peopleRole.title"], {
			navHref: null,
			fallbackBack: "#/people",
			sectionHash: "#/people",
			tabIcon: "users"
		}),
		"people-groups": route(["routes.peopleGroups.title", "routes.peopleGroups.loading"], {
			navHref: "#/people/groups",
			fallbackBack: "#/people/groups",
			sectionHash: "#/people/groups",
			tabIcon: "folders"
		}),
		"person-group-detail": route(["routes.personGroupDetail.title"], {
			navHref: "#/people/groups",
			fallbackBack: "#/people/groups",
			sectionHash: "#/people/groups",
			detail: true,
			tabIcon: "folders"
		}),
		concepts: route(["routes.concepts.title"], {
			navHref: "#/concepts",
			fallbackBack: "#/concepts",
			sectionHash: "#/concepts",
			tabIcon: "network"
		}),
		"concept-detail": route(["routes.conceptDetail.title"], {
			navHref: "#/concepts",
			fallbackBack: "#/concepts",
			sectionHash: "#/concepts",
			detail: true,
			tabIcon: "network"
		}),
		positions: route(["routes.positions.title"], {
			navHref: "#/positions",
			fallbackBack: "#/positions",
			sectionHash: "#/positions",
			tabIcon: "flag"
		}),
		"position-detail": route(["routes.positionDetail.title"], {
			navHref: "#/positions",
			fallbackBack: "#/positions",
			sectionHash: "#/positions",
			detail: true,
			tabIcon: "flag"
		}),
		arguments: route(["routes.arguments.title"], {
			navHref: "#/arguments",
			fallbackBack: "#/arguments",
			sectionHash: "#/arguments",
			tabIcon: "messages-square"
		}),
		"argument-detail": route(["routes.argumentDetail.title"], {
			navHref: "#/arguments",
			fallbackBack: "#/arguments",
			sectionHash: "#/arguments",
			detail: true,
			tabIcon: "messages-square"
		}),
		projects: route(["routes.projects.title"], {
			navHref: "#/projects",
			fallbackBack: "#/projects",
			sectionHash: "#/projects",
			tabIcon: "telescope"
		}),
		"project-detail": route(["routes.projectDetail.title"], {
			navHref: "#/projects",
			fallbackBack: "#/projects",
			sectionHash: "#/projects",
			detail: true,
			tabIcon: "telescope"
		}),
		"research-graph": route(["routes.researchGraph.title"], {
			navHref: "#/graph",
			fallbackBack: "#/graph",
			sectionHash: "#/graph",
			tabIcon: "share-2"
		}),
		progress: route(["routes.progress.title"], {
			navHref: null,
			fallbackBack: "#/folders",
			sectionHash: "#/progress",
			tabIcon: "list"
		}),
		"processing-files": route(["routes.processingFiles.title"], {
			navHref: "#/processing-files",
			fallbackBack: "#/folders",
			sectionHash: "#/processing-files",
			tabIcon: "inbox"
		}),
		search: route([
			"routes.search.title",
			void 0,
			"routes.search.back"
		], {
			navHref: null,
			fallbackBack: "#/folders",
			sectionHash: "#/search",
			tabIcon: "search"
		}),
		work: route(["routes.work.title", "routes.work.loading"], {
			navHref: "#/folders",
			fallbackBack: "#/folders",
			sectionHash: "#/folders",
			detail: true,
			tabIcon: "file-text"
		}),
		unknown: route([
			"routes.unknown.title",
			"routes.unknown.loading",
			"routes.unknown.back"
		], {
			navHref: null,
			fallbackBack: "#/folders",
			sectionHash: null,
			tabIcon: "file"
		})
	};
	/** Every route name the parser can return, registry order. */
	var ROUTE_NAMES = Object.keys(ROUTE_META);
	function safeDecode(raw) {
		const s = String(raw == null ? "" : raw);
		if (!s) return "";
		try {
			return decodeURIComponent(s);
		} catch {
			return null;
		}
	}
	function encodePathSegment(raw) {
		return encodeURIComponent(String(raw == null ? "" : raw));
	}
	function unknownRoute(hash) {
		const h = String(hash || "");
		return {
			name: "unknown",
			hash: h,
			canonicalHash: h && h.charAt(0) === "#" ? h : h ? "#" + h : "#/unknown",
			params: {},
			parentSection: null,
			detail: false,
			canonicalize: false
		};
	}
	function routeRecord(name, hash, canonicalHash, params, extra) {
		const meta = ROUTE_META[name];
		return {
			name,
			hash,
			canonicalHash,
			params,
			parentSection: meta.sectionHash || null,
			detail: !!meta.detail,
			canonicalize: !!(extra && extra.canonicalize)
		};
	}
	/** Normalize raw address input. Null when it is not a safe in-app hash. */
	function normalizeHashInput(raw) {
		let s = String(raw == null ? "" : raw).trim();
		if (!s || s === "#") return HOME_HASH;
		if (s.charAt(0) === "/") s = "#" + s;
		if (s.charAt(0) !== "#") return null;
		if (/[\0\r\n]/.test(s)) return null;
		const rest = s.slice(1);
		if (/^(javascript:|data:|vbscript:)/i.test(rest)) return null;
		return s;
	}
	function splitHash(raw) {
		const normalized = normalizeHashInput(raw);
		if (normalized == null) return null;
		const q = normalized.indexOf("?");
		const pathPart = q < 0 ? normalized : normalized.slice(0, q);
		const query = q < 0 ? "" : normalized.slice(q + 1);
		const path = pathPart.replace(/^#\/?/, "");
		return {
			hash: normalized,
			query,
			segments: path ? path.split("/") : []
		};
	}
	function queryParams(query) {
		try {
			return new URLSearchParams(query);
		} catch {
			return null;
		}
	}
	function parseSearchParams(query) {
		const empty = {
			q: "",
			tag: "",
			author: "",
			publisher: "",
			any: ""
		};
		if (!query) return empty;
		const usp = queryParams(query);
		if (!usp) return empty;
		return {
			q: usp.get("q") || "",
			tag: usp.get("tag") || "",
			author: usp.get("author") || "",
			publisher: usp.get("publisher") || "",
			any: usp.get("any") || ""
		};
	}
	function parseProgressStatus(query) {
		if (!query) return null;
		const usp = queryParams(query);
		if (!usp) return null;
		const raw = usp.get("status");
		if (raw == null || String(raw).trim() === "") return null;
		const decoded = String(raw).trim();
		return isWorkStatus(decoded) ? decoded : null;
	}
	/** Canonical `#/progress` hash for a status. */
	function progressCanonicalHash(status) {
		return "#/progress?status=" + encodePathSegment(status);
	}
	var GRAPH_FOCUS_RE = /^(concept|position|argument|work|person|project):[A-Za-z0-9][A-Za-z0-9._-]*$/;
	/** Graph focus from a `#/graph` query, or '' when absent or malformed. */
	function parseGraphFocus(query) {
		if (!query) return "";
		const usp = queryParams(query);
		if (!usp) return "";
		const raw = usp.get("focus");
		if (raw == null) return "";
		const decoded = String(raw).trim();
		if (!GRAPH_FOCUS_RE.test(decoded)) return "";
		return decoded;
	}
	function graphCanonical(focus) {
		if (focus) return "#/graph?focus=" + encodePathSegment(focus);
		return "#/graph";
	}
	/** Canonical Research Graph hash focused on one node, or `#/graph`. */
	function graphFocusHash(nodeType, recordId) {
		const t = String(nodeType || "").trim();
		const id = String(recordId || "").trim();
		if (!t || !id) return "#/graph";
		const focus = t + ":" + id;
		if (!GRAPH_FOCUS_RE.test(focus)) return "#/graph";
		return graphCanonical(focus);
	}
	/** Decode one id segment. Null for a malformed or empty segment. */
	function idSegment(raw) {
		const id = safeDecode(raw);
		return id ? id : null;
	}
	/** Parse one hash into a typed route. Unrecognized input is `unknown`. */
	function parseRoute(hash) {
		const split = splitHash(hash);
		if (!split) return unknownRoute(String(hash || ""));
		const segs = split.segments;
		const rawHash = split.hash;
		if (!segs.length) return routeRecord("folders", rawHash, HOME_HASH, {}, { canonicalize: rawHash !== HOME_HASH });
		const head = segs[0];
		if (head === "graph" && segs.length === 1) {
			const focus = parseGraphFocus(split.query);
			return routeRecord("research-graph", rawHash, graphCanonical(focus), { focus });
		}
		if (head === "folders" && segs.length === 1) return routeRecord("folders", rawHash, "#/folders", {});
		if (head === "folders" && segs.length === 2) {
			const folderId = idSegment(segs[1]);
			if (folderId == null) return unknownRoute(rawHash);
			return routeRecord("folder-detail", rawHash, "#/folders/" + encodePathSegment(folderId), { folderId });
		}
		if (head === "recent" && segs.length === 1) return routeRecord("recent", rawHash, "#/recent", {});
		if (head === "views" && segs.length === 1) return routeRecord("saved-views", rawHash, "#/views", {});
		if (head === "views" && segs.length === 2) {
			const viewId = idSegment(segs[1]);
			if (viewId == null) return unknownRoute(rawHash);
			return routeRecord("saved-view-detail", rawHash, "#/views/" + encodePathSegment(viewId), { viewId });
		}
		if (head === "types" && segs.length === 1) return routeRecord("types", rawHash, "#/types", {});
		if (head === "types" && segs.length >= 2) {
			const docType = idSegment(segs.slice(1).join("/"));
			if (docType == null) return unknownRoute(rawHash);
			return routeRecord("type-detail", rawHash, "#/types/" + encodePathSegment(docType), { docType });
		}
		if (head === "playlists" && segs.length === 1) return routeRecord("playlists", rawHash, "#/playlists", {});
		if (head === "playlists" && segs.length === 2) {
			const playlistId = idSegment(segs[1]);
			if (playlistId == null) return unknownRoute(rawHash);
			return routeRecord("playlist-detail", rawHash, "#/playlists/" + encodePathSegment(playlistId), { playlistId });
		}
		if (head === "tags" && segs.length === 1) return routeRecord("tags", rawHash, "#/tags", {});
		if (head === "publishers" && segs.length === 1) return routeRecord("publishers", rawHash, "#/publishers", {});
		if (head === "concepts" && segs.length === 1) return routeRecord("concepts", rawHash, "#/concepts", {});
		if (head === "concepts" && segs.length === 2) {
			const conceptId = idSegment(segs[1]);
			if (conceptId == null) return unknownRoute(rawHash);
			return routeRecord("concept-detail", rawHash, "#/concepts/" + encodePathSegment(conceptId), { conceptId });
		}
		if (head === "projects" && segs.length === 1) return routeRecord("projects", rawHash, "#/projects", {});
		if (head === "projects" && segs.length === 2) {
			const projectId = idSegment(segs[1]);
			if (projectId == null) return unknownRoute(rawHash);
			return routeRecord("project-detail", rawHash, "#/projects/" + encodePathSegment(projectId), { projectId });
		}
		if (head === "positions" && segs.length === 1) return routeRecord("positions", rawHash, "#/positions", {});
		if (head === "positions" && segs.length === 2) {
			const positionId = idSegment(segs[1]);
			if (positionId == null) return unknownRoute(rawHash);
			return routeRecord("position-detail", rawHash, "#/positions/" + encodePathSegment(positionId), { positionId });
		}
		if (head === "arguments" && segs.length === 1) {
			const usp = queryParams(split.query);
			const kind = usp ? String(usp.get("kind") || "").trim() : "";
			return routeRecord("arguments", rawHash, kind ? "#/arguments?kind=" + encodePathSegment(kind) : "#/arguments", { kind });
		}
		if (head === "arguments" && segs.length === 2) {
			const argumentId = idSegment(segs[1]);
			if (argumentId == null) return unknownRoute(rawHash);
			return routeRecord("argument-detail", rawHash, "#/arguments/" + encodePathSegment(argumentId), { argumentId });
		}
		if (head === "processing-files" && segs.length === 1) return routeRecord("processing-files", rawHash, "#/processing-files", {});
		if (head === "search" && segs.length === 1) return routeRecord("search", rawHash, split.query ? "#/search?" + split.query : "#/search", parseSearchParams(split.query));
		if (head === "progress" && segs.length === 1) {
			const parsed = parseProgressStatus(split.query);
			const status = parsed || WORK_STATUSES[0];
			return routeRecord("progress", rawHash, progressCanonicalHash(status), { status }, { canonicalize: !parsed });
		}
		if (head === "works" && segs.length === 2) {
			const workId = idSegment(segs[1]);
			if (workId == null) return unknownRoute(rawHash);
			return routeRecord("work", rawHash, "#/works/" + encodePathSegment(workId), { workId });
		}
		if (head === "people") {
			if (segs.length === 1) return routeRecord("people", rawHash, "#/people", {});
			if (segs[1] === "role" && segs.length >= 3) {
				const role = safeDecode(segs.slice(2).join("/"));
				if (role == null) return unknownRoute(rawHash);
				const knownRole = isPeopleRole(role);
				return routeRecord("people-role", rawHash, "#/people/role/" + encodePathSegment(role), {
					role,
					knownRole
				});
			}
			if (segs[1] === "groups" && segs.length === 2) return routeRecord("people-groups", rawHash, "#/people/groups", {});
			if (segs[1] === "groups" && segs.length === 3) {
				const groupId = idSegment(segs[2]);
				if (groupId == null) return unknownRoute(rawHash);
				return routeRecord("person-group-detail", rawHash, "#/people/groups/" + encodePathSegment(groupId), { groupId });
			}
			if (segs.length === 2 && segs[1] !== "role" && segs[1] !== "groups") {
				const personId = idSegment(segs[1]);
				if (personId == null) return unknownRoute(rawHash);
				return routeRecord("person", rawHash, "#/people/" + encodePathSegment(personId), { personId });
			}
		}
		return unknownRoute(rawHash);
	}
	/** True for every parsed route except `unknown`. */
	function isRecognizedRoute(route) {
		return !!(route && route.name && route.name !== "unknown");
	}
	/** Detail routes whose tab title is always the route's own title, never a Library record's name. */
	var ROUTE_TITLED_DETAIL = /* @__PURE__ */ new Set(["type-detail"]);
	/**
	* Which built-in tab title of `hash` the stored `label` is, in English or the
	* active language; null for a record title or another label. A layout saved
	* before tab titles followed the language holds these labels as plain text.
	* Detail routes that show a record's name answer null: a record may be named like the route.
	*/
	function defaultRouteLabelKind(hash, label) {
		const name = parseRoute(hash).name;
		const meta = ROUTE_META[name];
		const keys = TAB_TITLE_KEYS.get(meta);
		if (!keys || meta.detail && !ROUTE_TITLED_DETAIL.has(name) || !label) return null;
		const runtime = i18nRuntime();
		if (typeof runtime.english !== "function") return null;
		const matches = (key) => label === key || label === runtime.t(key) || label === runtime.english(key);
		if (matches(keys.route)) return "route";
		return matches(keys.loading) ? "loading" : null;
	}
	/** The route's own tab title in English, stored beside `titleKind` so a reader from an older build shows readable text. */
	function englishRouteTitle(hash) {
		const keys = TAB_TITLE_KEYS.get(ROUTE_META[parseRoute(hash).name]);
		return keys ? sourceMessage({ routes: routes_default }, keys.route, void 0) ?? "" : "";
	}
	exports.HOME_HASH = HOME_HASH;
	exports.PEOPLE_ROLES = PEOPLE_ROLES;
	exports.ROUTE_META = ROUTE_META;
	exports.ROUTE_NAMES = ROUTE_NAMES;
	exports.WORK_STATUSES = WORK_STATUSES;
	exports.defaultRouteLabelKind = defaultRouteLabelKind;
	exports.englishRouteTitle = englishRouteTitle;
	exports.graphFocusHash = graphFocusHash;
	exports.isRecognizedRoute = isRecognizedRoute;
	exports.normalizeHashInput = normalizeHashInput;
	exports.parseGraphFocus = parseGraphFocus;
	exports.parseRoute = parseRoute;
	exports.progressCanonicalHash = progressCanonicalHash;
	exports.roleLabel = roleLabel;
	exports.workStatusLabel = workStatusLabel;
	return exports;
})({});
if (typeof module === "object" && module != null && module.exports) module.exports = prksRouteModel;
