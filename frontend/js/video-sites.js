var prksVideoSites = (function(exports) {
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
	var VIMEO_CODE = /^[0-9a-f]{6,20}$/;
	var SITES = {
		youtube: {
			name: "YouTube",
			hosts: [
				"youtube.com",
				"www.youtube.com",
				"m.youtube.com",
				"youtu.be"
			],
			read: ({ host, part, value }) => host === "youtu.be" ? part(0) : value("v") || ([
				"embed",
				"shorts",
				"live"
			].includes(part(0)) ? part(1) : ""),
			pattern: new RegExp(`^[A-Za-z0-9_-]{1,512}$`),
			page: (id) => `https://www.youtube.com/watch?v=${id}`,
			origin: "https://www.youtube.com",
			player: (id, autoplay, start) => `/embed/${id}${query({
				start,
				autoplay
			})}`
		},
		vimeo: {
			name: "Vimeo",
			hosts: [
				"vimeo.com",
				"www.vimeo.com",
				"player.vimeo.com"
			],
			read: ({ host, part, value }) => {
				let code = value("h");
				let number;
				if (host === "player.vimeo.com") number = part(0) === "video" ? part(1) : "";
				else if ([
					"album",
					"showcase",
					"groups"
				].includes(part(0)) && ["video", "videos"].includes(part(2))) number = part(3);
				else if (part(0) === "channels") number = part(2);
				else {
					number = part(0);
					code ||= part(1);
				}
				return VIMEO_CODE.test(code) ? `${number}-${code}` : number;
			},
			pattern: /^[0-9]{1,20}(?:-[0-9a-f]{6,20})?$/,
			page: (id) => `https://vimeo.com/${id.replace("-", "/")}`,
			origin: "https://player.vimeo.com",
			player: (id, autoplay, start) => {
				const [number, h] = id.split("-");
				return `/video/${number}${query({
					h,
					autoplay
				})}${start ? `#t=${start}s` : ""}`;
			}
		},
		dailymotion: {
			name: "Dailymotion",
			hosts: [
				"dailymotion.com",
				"www.dailymotion.com",
				"geo.dailymotion.com",
				"dai.ly"
			],
			read: ({ host, part, value }) => {
				const start = part(0) === "embed" ? 1 : 0;
				return (host === "dai.ly" ? part(0) : host === "geo.dailymotion.com" ? part(0).startsWith("player") ? value("video") : "" : part(start) === "video" ? part(start + 1) : "").split("_")[0];
			},
			pattern: /^[A-Za-z0-9]{1,40}$/,
			page: (id) => `https://www.dailymotion.com/video/${id}`,
			origin: "https://geo.dailymotion.com",
			player: (id, _autoplay, startTime) => `/player.html${query({
				video: id,
				startTime
			})}`
		},
		ted: {
			name: "TED",
			hosts: [
				"ted.com",
				"www.ted.com",
				"embed.ted.com"
			],
			read: ({ part }) => part(0) === "talks" ? part(part(1) === "lang" ? 3 : 1).toLowerCase() : "",
			pattern: /^[a-z0-9_-]{1,200}$/,
			page: (id) => `https://www.ted.com/talks/${id}`,
			origin: "https://embed.ted.com",
			player: (id) => `/talks/${id}`
		},
		archive: {
			name: "Internet Archive",
			hosts: ["archive.org", "www.archive.org"],
			read: ({ parts, part }) => {
				if (![
					"details",
					"embed",
					"download",
					"stream"
				].includes(part(0))) return "";
				const names = parts.slice(2).map(name);
				if (!names.length || names[0] === "page" || ["download", "stream"].includes(part(0))) return part(1);
				return names.every(Boolean) ? [part(1), ...names].join("/") : "";
			},
			pattern: new RegExp(`^(?=.{1,512}$)(?!.*/\\.{1,2}(?:/|$))[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+)*$`),
			page: (id) => `https://archive.org/details/${id}`,
			origin: "https://archive.org",
			player: (id, autoplay, start) => `/embed/${id}${query({
				playlist: !id.includes("/"),
				autoplay,
				start
			})}`
		}
	};
	/** The parts that say something, as a query. */
	function query(parts) {
		const said = Object.entries(parts).filter(([, value]) => value).map(([key, value]) => [key, value === true ? "1" : String(value)]);
		return said.length ? `?${new URLSearchParams(said)}` : "";
	}
	/** One part of a path in the one spelling both parsers use, or ''. */
	function name(part) {
		try {
			return encodeURIComponent(decodeURIComponent(part)).replace(/[!'()*]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`);
		} catch {
			return "";
		}
	}
	var siteOf = (provider) => typeof provider === "string" && Object.hasOwn(SITES, provider) ? SITES[provider] : void 0;
	/** Whether `id` is an identifier of a video on the site `provider`. */
	function isVideoId(provider, id) {
		return typeof id === "string" && !!siteOf(provider)?.pattern.test(id);
	}
	/** The video an http(s) address names, or null. Hosts are compared whole: `notyoutube.com` is another site. */
	function readVideo(address) {
		let url;
		try {
			url = new URL(String(address ?? "").trim());
		} catch {
			return null;
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		const parts = url.pathname.split("/").filter(Boolean);
		const at = {
			host: url.hostname,
			parts,
			part: (index) => (parts[index] ?? "").trim(),
			value: (name) => (url.searchParams.get(name) ?? "").trim()
		};
		for (const provider of VIDEO_PROVIDERS) {
			if (!SITES[provider].hosts.includes(at.host)) continue;
			const id = SITES[provider].read(at);
			return isVideoId(provider, id) ? {
				provider,
				id
			} : null;
		}
		return null;
	}
	var VIDEO_PROVIDERS = Object.keys(SITES);
	exports.isVideoId = isVideoId;
	exports.readVideo = readVideo;
	return exports;
})({});
if (typeof module === "object" && module != null && module.exports) module.exports = prksVideoSites;
