var prksSearchQueryCodec = (function(exports) {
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
	function t(key, ...args) {
		return lookup(key, args[0], source);
	}
	// src/features/search/codec.ts
	/**
	* Canonical Search / Saved View query codec.
	*
	* One implementation. Vue imports these functions. The maintainer build also
	* emits them as the classic script `frontend/js/search-query-codec.js`, whose
	* global `prksSearchQueryCodec` is the only legacy bridge.
	*
	* This module does not parse hashes. `parseRoute` in `routing/route-model.ts`
	* is the only hash parser. A search definition is already-parsed route params.
	*/
	var SEARCH_UNSAVABLE_MESSAGE = () => t("search.unsavable");
	function recordOf(value) {
		if (value && typeof value === "object") return value;
		return {};
	}
	function paramsFromRoute(route) {
		const record = recordOf(route);
		const params = record.params;
		if (params && typeof params === "object") return params;
		return record;
	}
	function truthyAny(raw) {
		const anyRaw = raw == null ? "" : raw;
		return anyRaw === "1" || String(anyRaw).trim().toLowerCase() === "true" || String(anyRaw).trim().toLowerCase() === "yes";
	}
	function trimmed(value) {
		return String(value || "").trim();
	}
	function unsavable(empty = false) {
		return empty ? {
			ok: false,
			empty: true,
			unsavable: true,
			message: SEARCH_UNSAVABLE_MESSAGE()
		} : {
			ok: false,
			unsavable: true,
			message: SEARCH_UNSAVABLE_MESSAGE()
		};
	}
	/** Route params → a savable definition, or the existing unsavable result. */
	function definitionFromRoute(route) {
		const params = paramsFromRoute(route);
		const q = trimmed(params.q);
		const tag = trimmed(params.tag);
		const author = trimmed(params.author);
		const publisher = trimmed(params.publisher);
		const any = truthyAny(params.any);
		if (!q && !tag && !author && !publisher) return unsavable(true);
		if (any && (tag || author || publisher)) return unsavable();
		if (tag && q) return unsavable();
		if (any) {
			if (!q) return unsavable();
			return {
				ok: true,
				definition: {
					mode: "all",
					q,
					tag: "",
					author: "",
					publisher: ""
				}
			};
		}
		if (tag) return {
			ok: true,
			definition: {
				mode: "tag",
				q: "",
				tag,
				author,
				publisher
			}
		};
		return {
			ok: true,
			definition: {
				mode: "advanced",
				q,
				tag: "",
				author,
				publisher
			}
		};
	}
	/** Definition → canonical `#/search?...`. Parameter order follows mode. */
	function hashFromDefinition(definition) {
		const d = recordOf(definition);
		const p = new URLSearchParams();
		const mode = String(d.mode || "");
		const q = trimmed(d.q);
		const tag = trimmed(d.tag);
		const author = trimmed(d.author);
		const publisher = trimmed(d.publisher);
		if (mode === "all") {
			p.set("any", "1");
			if (q) p.set("q", q);
		} else if (mode === "tag") {
			if (tag) p.set("tag", tag);
			if (author) p.set("author", author);
			if (publisher) p.set("publisher", publisher);
		} else {
			if (q) p.set("q", q);
			if (author) p.set("author", author);
			if (publisher) p.set("publisher", publisher);
		}
		return "#/search?" + p.toString();
	}
	/** Saved definition → the `fetchSearch` arguments the coordinator already uses. */
	function optionsFromDefinition(definition) {
		const d = recordOf(definition);
		const q = trimmed(d.q);
		const tag = trimmed(d.tag);
		const author = trimmed(d.author);
		const publisher = trimmed(d.publisher);
		if (d.mode === "all") return {
			q,
			tag: null,
			options: { any: "1" }
		};
		if (d.mode === "tag") return {
			q: "",
			tag,
			options: {
				author,
				publisher
			}
		};
		return {
			q,
			tag: null,
			options: {
				author,
				publisher
			}
		};
	}
	/** Saved View summary. Display text is not re-trimmed. */
	function summaryText(definition) {
		const d = recordOf(definition);
		const parts = [];
		if (d.mode === "all") return t("search.summary.all", { q: String(d.q || "") });
		if (d.mode === "tag") parts.push(t("search.summary.tag", { tag: String(d.tag || "") }));
		else if (d.q) parts.push(t("search.summary.keywords", { q: String(d.q) }));
		if (d.author) parts.push(t("search.summary.author", { author: String(d.author) }));
		if (d.publisher) parts.push(t("search.summary.publisher", { publisher: String(d.publisher) }));
		return parts.join(t("search.summary.separator"));
	}
	exports.definitionFromRoute = definitionFromRoute;
	exports.hashFromDefinition = hashFromDefinition;
	exports.optionsFromDefinition = optionsFromDefinition;
	exports.summaryText = summaryText;
	return exports;
})({});
if (typeof module === "object" && module != null && module.exports) module.exports = prksSearchQueryCodec;
