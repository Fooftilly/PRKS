/*! Bundles i18next. The MIT License (MIT)

Copyright (c) 2011-present i18next

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE. */
var prksI18nRuntime = (function() {
	// src/i18n/catalog.ts
	var files = /* #__PURE__ */ Object.assign({
		"./locales/en/aliases.json": {
			aliases: "Aliases",
			editFor: "Edit aliases for {{name}}",
			canonical: "Canonical name: {{name}}",
			none: "No aliases yet.",
			remove: "Remove alias",
			"new": "New alias",
			newPlaceholder: "New alias…",
			add: "Add alias",
			error: {
				"add": "Could not add alias.",
				"remove": "Could not remove alias."
			}
		},
		"./locales/en/arguments.json": {
			kind: {
				"argument": "Argument",
				"stance": "Stance",
				"position": "Position",
				"work": "Work"
			},
			index: {
				"title": "Arguments & Stances",
				"unavailable": "Arguments & Stances not available offline",
				"newArgument": "New Argument",
				"newStance": "New Stance",
				"kindTabs": "Argument kind",
				"tabArguments": "Arguments",
				"tabStances": "Stances",
				"search": "Search arguments and stances…",
				"scope": {
					"all": "Arguments or Stances",
					"argument": "Arguments",
					"stance": "Stances"
				},
				"empty": {
					"all": "No Arguments or Stances yet.",
					"argument": "No Arguments yet.",
					"stance": "No Stances yet."
				},
				"noMatch": {
					"all": "No Arguments or Stances match “{{query}}”.",
					"argument": "No Arguments match “{{query}}”.",
					"stance": "No Stances match “{{query}}”."
				}
			},
			detail: {
				"unavailable": "Argument or Stance not available offline",
				"notFound": "Argument not found.",
				"back": "Back to Arguments & Stances",
				"newResponse": "New response",
				"mainText": "Main text",
				"noMainText": "No main text yet.",
				"respondsTo": "Responds to",
				"noTargets": "No targets.",
				"sources": "Sources",
				"sourcesHelp": "Works where this was made or taken.",
				"noSources": "No sources.",
				"responses": "Responses",
				"noResponses": "No responses.",
				"mentions": "Mentioned in notes",
				"noMentions": "Not mentioned in research notes.",
				"pagesShort": "pp. {{pages}}"
			},
			form: {
				"kind": "Kind",
				"choose": "Choose…",
				"verdict": "Verdict",
				"addTarget": "Add target",
				"chooseWork": "Choose a work…",
				"pagesPlaceholder": "pages",
				"pages": "Pages",
				"addSource": "Add source"
			},
			dialog: {
				"create": "Create",
				"newResponse": "New response argument",
				"deleteTitle": {
					"argument": "Delete Argument?",
					"stance": "Delete Stance?"
				},
				"deleteConfirm": {
					"argument": "Delete Argument",
					"stance": "Delete Stance"
				},
				"deleteMessage": "Remove note references and incoming responses first if deletion is blocked.",
				"couldNotCreate": {
					"argument": "Could not create Argument",
					"stance": "Could not create Stance"
				},
				"couldNotCreateFallback": {
					"argument": "Could not create this Argument.",
					"stance": "Could not create this Stance."
				},
				"couldNotCreateResponse": "Could not create response",
				"couldNotCreateResponseFallback": "Could not create this response.",
				"cannotDelete": "Cannot delete",
				"couldNotDelete": "Could not delete Argument.",
				"pickTarget": "Responds to",
				"pickSource": "Source work",
				"couldNotCreateAny": "Could not create"
			}
		},
		"./locales/en/bulk.json": {
			selected_one: "{{count}} selected",
			selected_other: "{{count}} selected",
			files_one: "{{count}} file",
			files_other: "{{count}} files",
			tagCount_one: "{{count}} tag",
			tagCount_other: "{{count}} tags",
			toolbar: "Bulk organization",
			status: "Status",
			folder: "Folder",
			tags: "Tags",
			tag: "Tag",
			organizeMenu: "Organize…",
			citeMenu: "Cite…",
			selectAll: "Select all visible",
			clear: "Clear",
			exit: "Exit selection",
			apply: "Apply",
			selectCard: "Select {{title}}",
			select: "Select",
			fileStatus: "File status",
			organize: "Organize",
			setProgress: "Set progress",
			moveToFolder: "Move to folder",
			setStatusFor: "Set status for {{files}}",
			updateFailed: "Could not update the selected files.",
			confirm: {
				"status": "Set {{files}} to {{status}}?",
				"chooseStatus": "Choose a status, then apply.",
				"foldersUnavailable": "Folder choices are not available yet.",
				"chooseFolder": "Choose a folder, then apply.",
				"removeFolder": "Remove {{files}} from their folders?",
				"move": "Move {{files}} to {{folder}}?",
				"moveSelected": "Move {{files}} to the selected folder?",
				"tagsUnavailable": "Tag choices are not available yet.",
				"chooseTags": "Select one or more tags.",
				"removeTags": "Remove {{tags}} from {{files}}?",
				"addTags": "Add {{tags}} to {{files}}?"
			},
			cite: {
				"formatted": "Copy bibliography",
				"bibtex": "Copy BibTeX",
				"bibFile": "Download .bib",
				"cslJsonFile": "Download CSL-JSON",
				"style": "Bibliography style: {{style}} (the library default, set in Settings).",
				"downloaded": "Downloaded citations for {{files}}.",
				"copiedBibtex": "Copied BibTeX for {{files}}.",
				"copiedBibliography": "Copied the bibliography of {{files}}.",
				"missing_one": "{{count}} selected file no longer exists.",
				"missing_other": "{{count}} selected files no longer exist.",
				"unavailable": "Citations are not available yet. Try again in a moment.",
				"failed": "Could not cite the selected files. Citations need a connection to PRKS.",
				"title": "Cite {{files}}"
			},
			load: {
				"folders": "Loading folders…",
				"tags": "Loading tags…",
				"foldersFailed": "Could not load folders. No changes can be applied. Retry to load the choices.",
				"tagsFailed": "Could not load tags. No changes can be applied. Retry to load the choices.",
				"retryFolders": "Retry loading folders",
				"retryTags": "Retry loading tags",
				"cachedFolders": "Using cached folders.",
				"cachedTags": "Using cached tags."
			}
		},
		"./locales/en/citations.json": {
			heading: "Citation",
			copy: "Copy citation",
			failed: "The citation could not be shown. It needs a connection to PRKS.",
			formatting: "Formatting…",
			importedStyle: "Imported style",
			style: {
				"apa": "APA (7th edition)",
				"chicagoAuthorDate": "Chicago author-date (18th edition)",
				"chicagoNotes": "Chicago notes and bibliography (18th edition)",
				"mla": "MLA (9th edition)",
				"harvard": "Harvard (Cite Them Right, 12th edition)",
				"ieee": "IEEE",
				"vancouver": "Vancouver (NLM)"
			}
		},
		"./locales/en/common.json": {
			workStatus: {
				"notStarted": "Not Started",
				"planned": "Planned",
				"inProgress": "In Progress",
				"completed": "Completed",
				"paused": "Paused"
			},
			fileSize: {
				"bytes": "{{size}} B",
				"kilobytes": "{{size}} KB",
				"megabytes": "{{size}} MB",
				"gigabytes": "{{size}} GB",
				"terabytes": "{{size}} TB",
				"petabytes": "{{size}} PB"
			},
			action: {
				"close": "Close",
				"back": "Back",
				"cancel": "Cancel",
				"remove": "Remove",
				"done": "Done",
				"edit": "Edit",
				"delete": "Delete",
				"save": "Save",
				"import": "Import",
				"refresh": "Refresh",
				"loadMore": "Load more",
				"rename": "Rename",
				"viewGraph": "View in graph",
				"archive": "Archive",
				"restore": "Restore",
				"duplicate": "Duplicate",
				"update": "Update",
				"retry": "Retry"
			},
			status: {
				"loading": "Loading…",
				"copied": "Copied",
				"copyFailed": "Copy failed",
				"saving": "Saving…",
				"editing": "Editing…",
				"creating": "Creating…",
				"deleting": "Deleting…",
				"adding": "Adding…",
				"choosing": "Choosing…",
				"working": "Working…",
				"uploading": "Uploading…",
				"removing": "Removing…"
			},
			dialogTitle: {
				"error": "Error",
				"couldNotSave": "Could not save",
				"validation": "Validation",
				"notice": "Notice"
			},
			field: {
				"title": "Title",
				"name": "Name",
				"description": "Description",
				"optional": "Optional",
				"optionalDescription": "Optional description…"
			},
			role: {
				"author": "Author",
				"editor": "Editor",
				"reviewer": "Reviewer",
				"mentioned": "Mentioned",
				"translator": "Translator",
				"introduction": "Introduction",
				"foreword": "Foreword",
				"afterword": "Afterword",
				"linked": "Linked"
			},
			unnamed: "(Unnamed)",
			noResults: "No results found",
			countSet: "{{count}} set",
			required: "Required",
			unnamedPerson: "Unnamed person",
			offline: {
				"itemUnavailable": "This item is not available offline.",
				"listNotCached": "This list has not been cached on this device."
			},
			clearSearch: "Clear search",
			noneYet: "None yet.",
			filterAll: "All",
			untitled: "Untitled",
			kind: {
				"concept": "Concept",
				"position": "Position"
			},
			expandAll: "Expand all",
			collapseAll: "Collapse all",
			addTag: "Add a tag",
			noTags: "No tags yet.",
			requestFailed: "PRKS could not complete the request.",
			unreadableAnswer: "PRKS answered in a form this page cannot read."
		},
		"./locales/en/components.json": {
			editStatus: {
				"conflict": "Conflict",
				"error": "Error"
			},
			sectionHead: { "edit": "Edit" },
			dialog: {
				"close": "Close",
				"unsavedTitle": "Close without saving?",
				"unsavedBody": "Are you sure you want to close this window without saving the changes?",
				"cancel": "Cancel",
				"discard": "Close without saving"
			},
			palette: {
				"title": "Search or jump",
				"placeholder": "Search or jump…"
			},
			scopeLine: {
				"matching": "{{shown}} of {{total}} matching",
				"matchingOnly": "{{count}} matching",
				"total": "{{count}} {{label}}",
				"unavailable": "Not available offline"
			},
			workCard: {
				"untitled": "Untitled",
				"previewOffline": "Preview not available offline",
				"noVideoPreview": "No video preview",
				"noPreview": "No preview",
				"author": "Author: {{name}}",
				"editor": "Editor: {{name}}"
			},
			workspace: {
				"tabs": "Workspace tabs",
				"resizeSplitView": "Resize split view",
				"resizeSplitPane": "Resize split pane",
				"mainPane": "Main pane: {{title}}",
				"dragPane": "Drag to move or park this pane",
				"paneActions": "Pane actions",
				"close": "Close",
				"closeTab": "Close {{title}}",
				"openInSplit": "Open in split view",
				"openTabInSplit": "Open {{title}} in split view",
				"saveError": "Save error",
				"saving": "Saving",
				"drafting": "Drafting"
			},
			refusedChanges: {
				"notSaved": "Not saved",
				"more_one": "{{count}} more change was not saved.",
				"more_other": "{{count}} more changes were not saved.",
				"review": "Review in Diagnostics"
			}
		},
		"./locales/en/concepts.json": {
			index: {
				"unavailable": "Concepts not available offline",
				"title": "Concepts",
				"new": "New Concept",
				"search": "Search concepts…",
				"empty": "No Concepts yet.",
				"autoHint": "Concepts are also created automatically when you type {{syntax}} in research notes.",
				"noMatch": "No Concepts match “{{query}}”.",
				"couldNotCreate": "Could not create Concept",
				"couldNotCreateFallback": "Could not create Concept."
			},
			row: {
				"parent": "Parent: {{names}}",
				"topLevel": "Top-level concept",
				"subconcepts_one": "{{count}} subconcept",
				"subconcepts_other": "{{count}} subconcepts",
				"mentions_one": "{{count}} note mention",
				"mentions_other": "{{count}} note mentions"
			},
			detail: {
				"unavailable": "Concept not available offline",
				"notFound": "Concept not found.",
				"back": "Back to Concepts",
				"definition": "Definition",
				"noDefinition": "No definition yet.",
				"aliases": "Search keys / aliases",
				"aliasCount_one": "{{count}} alias",
				"aliasCount_other": "{{count}} aliases",
				"noAliases": "No aliases.",
				"parents": "Parent concepts",
				"parentCount_one": "{{count}} parent",
				"parentCount_other": "{{count}} parents",
				"topLevel": "Top-level concept.",
				"subconcepts": "Subconcepts",
				"noSubconcepts": "No subconcepts.",
				"mentions": "Mentioned in research notes",
				"noMentions": "No research-note references."
			},
			notice: {
				"definition": "Not saved: this definition changed in another tab or on another device after you started editing. It now reads: {{current}}. Your text is below. Save replaces the current definition with it; Cancel keeps the current definition.",
				"quoted": "“{{text}}”",
				"empty": "(empty)",
				"none": "(none)",
				"aliases": "Not saved: this concept name or its aliases changed in another tab or on another device after you started editing. The current name is “{{name}}”; current aliases: {{aliases}}. Your aliases are below. Save again deliberately replaces the current alias list; Cancel keeps the latest aliases, including any old-name alias added by Rename.",
				"nameAndAliases": "Not saved: this concept name and its aliases changed in another tab or on another device after you started editing. The current name is “{{name}}”; current aliases: {{aliases}}. Your name is below. Save renames the concept to it deliberately and keeps the current aliases; Cancel keeps the current name.",
				"aliasesOnly": "Not saved: this concept’s aliases changed in another tab or on another device after you started editing. The current name is “{{name}}”; current aliases: {{aliases}}. Your name is below. Save renames the concept to it deliberately and keeps the current aliases; Cancel keeps the current name.",
				"name": "Not saved: this concept name changed in another tab or on another device after you started editing. The current name is “{{name}}”. Your name is below. Save renames the concept to it deliberately; Cancel keeps the current name.",
				"other": "Not saved: this concept changed in another tab or on another device after you started editing. The current name is “{{name}}”. Your name is below. Save renames the concept to it deliberately; Cancel keeps the current name."
			},
			dialog: {
				"couldNotRename": "Could not rename",
				"renameTitle": "Rename Concept",
				"deleteTitle": "Delete Concept?",
				"deleteMessage": "Delete this Concept? Notes that still mention it will recreate a similarly named Concept on save.",
				"stillReferenced": "This Concept is still referenced in research notes. Remove or replace those references before deleting it.",
				"couldNotDelete": "Could not delete Concept.",
				"cannotDelete": "Cannot delete Concept",
				"couldNotEditDefinition": "Could not edit the definition",
				"markdown": "Markdown",
				"couldNotSaveDefinition": "Could not save the definition",
				"couldNotEditAliases": "Could not edit these aliases",
				"aliasHint": "One alias per line",
				"couldNotSaveAliases": "Could not save these aliases",
				"parentHint": "Parent Concept IDs, comma-separated",
				"couldNotSaveParents": "Could not save these parents",
				"offline": "This concept cannot be edited offline yet. Open it once while connected to PRKS so its synchronization state is prepared."
			}
		},
		"./locales/en/createForms.json": {
			title: {
				"newFile": "New File",
				"newFolder": "Add New Folder",
				"newPlaylist": "New playlist",
				"newGroup": "New people group",
				"newPerson": "Add New Person",
				"personTemplate": "Edit Profile Using Template",
				"roleLink": "Link Person to Work"
			},
			folder: {
				"intro": "Folders can nest. Pick a parent to create a subfolder, or leave blank for top-level.",
				"titlePlaceholder": "Folder title",
				"parent": "Parent folder (optional)",
				"parentHelp": "Search and choose a parent folder to create this one as a subfolder.",
				"parentPlaceholder": "Search parent folder…",
				"parentSearch": "Search parent folder",
				"noResults": "No folders found",
				"save": "Save Folder",
				"creating": "Creating…",
				"parentNotPicked": "Pick a parent folder from the list, or clear this field.",
				"fallbackName": "Folder",
				"titleConflict": "A folder with this name already exists in this location.",
				"createFailed": "Could not create folder",
				"assignFailed": "Folder created but could not assign this file."
			},
			group: {
				"intro": "Groups can nest (e.g. Philosophy → Frankfurt School). People can belong to multiple groups.",
				"namePlaceholder": "e.g. Frankfurt School",
				"parent": "Parent group (optional)",
				"parentHelp": "Search for an existing group, or type a new name and choose Create group to make it a top-level group when you save.",
				"parentPlaceholder": "Search or type new parent name…",
				"parentSearch": "Search or type parent group",
				"noResults": "No groups yet. Type a name to create the parent.",
				"createRow": "Create group \"{{name}}\"",
				"save": "Create group",
				"creating": "Creating…",
				"nameRequired": "Group name is required.",
				"parentNotPicked": "Pick a parent group from the list, or clear this field.",
				"createFailed": "Could not create group."
			},
			playlist: {
				"intro": "Playlists group related videos (e.g. course lectures) and keep an ordered sequence.",
				"titlePlaceholder": "e.g. Philosophy Lectures",
				"save": "Create playlist",
				"creating": "Creating…",
				"titleRequired": "Playlist title is required.",
				"createFailed": "Could not create playlist.",
				"field": "Playlist",
				"searchPlaceholder": "Search playlists…",
				"createRow": "Create playlist \"{{title}}\"",
				"noResults": "No playlists found",
				"fallbackName": "Playlist",
				"hint": "The video is added to this playlist when the file is created."
			},
			person: {
				"saveFailed": "Could not save this person locally. Please retry.",
				"birthInvalid": "Birth:\n{{help}}",
				"deathInvalid": "Date of death:\n{{help}}",
				"lastNameRequired": "Last name is required.",
				"firstName": "First name",
				"lastName": "Last name",
				"required": "Required",
				"aliases": "Aliases",
				"aliasesPlaceholder": "Filled from names as you type; edit anytime",
				"about": "About / expertise",
				"optional": "Optional…",
				"birthDate": "Birth date",
				"deathDate": "Date of death",
				"datePlaceholder": "dd/mm/yyyy, yyyy, or -428",
				"portrait": "Portrait image URL",
				"wikipedia": "Wikipedia",
				"sep": "Stanford Encyclopedia of Philosophy",
				"iep": "Internet Encyclopedia of Philosophy",
				"otherLinks": "Other links",
				"otherLinksPlaceholder": "One URL per line, or [Title](https://...)",
				"save": "Save Person",
				"saving": "Saving…",
				"anotherTitle": "Create another Person?",
				"anotherMessage_one": "People already has a Person named \"{{name}}\": {{matches}}. Create a separate Person anyway?",
				"anotherMessage_other": "People already has Persons named \"{{name}}\": {{matches}}. Create a separate Person anyway?",
				"anotherMore": "{{count}} more",
				"anotherConfirm": "Create anyway",
				"typeNameFirst": "Type a name in the Person field first.",
				"createFailed": "Could not create person."
			},
			template: {
				"intro": "Template uses strict JSON. Keep exact keys, string values only. Paste edited template then apply to open profile edit form.",
				"howTo": "How to fill template fields",
				"guideIntro": "Fill this template according to the provided rules:",
				"rule": {
					"names": "`first_name`, `last_name`, `aliases`: plain text strings. Middle names should be placed in `first_name` field.",
					"about": "`about`: MUST review and update when filling this template; DO NOT leave unchanged or empty if you are enriching other fields and reliable sources exist. Short encyclopedic biography for person cards and search (About / expertise). Include who they are, time period, field/domain, 2–4 main ideas/works/contributions, and why they are notable. DO NOT put birth year, death year, or lifespan dates in `about`; use `birth_date` and `death_date` only. Neutral third-person prose, complete sentences, plain text only (JSON string; optional blank line between paragraphs as `\\n\\n`). No Markdown, bullet lists, or URLs (use `link_*` and `links_other`). Target ~80–500 words (~400–2500 characters); avoid one-liners and essay-length dumps. Synthesize from Wikipedia, SEP, IEP, or provided links; do not invent facts. If existing text is present, improve or expand it rather than skipping this field.",
					"dates": "`birth_date`, `death_date`: plain date strings only — never prose, never `\"BC\"`, `\"BCE\"`, or `\"AD\"` suffixes. Allowed: (1) AD year-only positive `yyyy`, e.g. `\"1903\"`. (2) BC year-only: leading minus + BC year digits, e.g. source says 428 BC → `\"-428\"` (same for 384 BC → `\"-384\"`). (3) Full date `dd/mm/yyyy`; BC uses negative year in last segment, e.g. 15 March 384 BC → `\"15/03/-384\"`; AD e.g. `\"20/02/2001\"`. Wrong: `\"384 BC\"`, `\"428 BCE\"`, `\"-384 BC\"`, `\"born 428 BC\"`. Use day and month only if source states them; else year-only. Unknown date → `\"\"`.",
					"image": "`image_url`: direct public HTTP/HTTPS portrait URL only (`https://` preferred). Static JPEG/PNG/WebP/GIF raster only. The URL itself must return HTTP 200 with the image; PRKS does not follow redirects. Private/local network URLs are not accepted. MUST verify the link works before filling (use GET or HEAD, or open in browser). If 404, 403, login wall, HTML error page, redirect, or broken hotlink, set `image_url` to `\"\"`. Prefer current stable `upload.wikimedia.org` (or equivalent direct file) URLs from the person’s verified Wikimedia/Wikipedia file page — not guessed filenames, not old revision URLs, not search-result or temporary CDN/signed links. Do not invent URLs from memory. If no working portrait URL is confirmed, leave empty.",
					"links": "`link_wikipedia`, `link_stanford_encyclopedia`, `link_iep`: bare URL string only (starts with `https://`). Wrong: `[Title](https://...)`, Markdown, or labels — `[Title](url)` format is ONLY for `links_other`. One direct entry URL per field; prefer `https://`; not homepage/search URL. Do not repeat in `links_other`. Example `link_wikipedia`: `\"https://en.wikipedia.org/wiki/Example_Name\"`.",
					"linksOther": "`links_other`: one entry per line inside single JSON string. MUST USE `[Title](https://...)` Markdown link format per line (this is the only field that uses brackets). Only additional references not already in `link_wikipedia`, `link_stanford_encyclopedia`, or `link_iep`. DO NOT duplicate Wikipedia, Stanford Encyclopedia of Philosophy, or IEP links here. DO NOT add free-text notes, DOI links, paper links, or links by this person unless biographical.",
					"empty": "empty fields should stay empty strings; do not fill placeholders such as N/A, unknown, none, -, or TBD.",
					"aliases": "`aliases`: free text; comma-separated aliases recommended. Include Serbian Latin (not Cyrillic) variation if it exists. Include common spelling/transliteration variants and first+last version when middle name exists. Do not include titles/honorifics (Dr., Prof., Sir) as aliases.",
					"keys": "Keep exact keys; do not add/remove keys.",
					"strings": "Keep all values as JSON strings."
				},
				"field": "Profile template",
				"placeholder": "Use \"Reload template from profile\" to fill JSON from the open person’s current fields.",
				"reload": "Reload template from profile",
				"apply": "Apply template",
				"applying": "Applying…",
				"loaded": "Template loaded from current profile values.",
				"copyGuide": "Copy template field guide",
				"copyBoth": "Copy template and field guide",
				"guideCopied": "Template field guide copied.",
				"guideCopyFailed": "Could not copy guide. Copy manually.",
				"bothCopied": "Template + field guide copied.",
				"bothCopyFailed": "Could not copy template + guide. Copy manually.",
				"invalidJson": "Invalid JSON. Paste valid JSON object template.",
				"notObject": "Template must be JSON object.",
				"unknownFields": "Unknown field(s): {{fields}}",
				"missingFields": "Missing field(s): {{fields}}",
				"notString": "Field \"{{field}}\" must be string.",
				"fieldMissing": "Could not find field \"{{field}}\" in edit form."
			},
			roleLink: {
				"intro": "Search for someone already in your library, or type a name and choose {{quickCreate}} in the list. Then click Create Link.",
				"quickCreateName": "Quick-create person",
				"person": "Person",
				"personPlaceholder": "Search person…",
				"quickCreate": "Quick-create person \"{{name}}\"",
				"file": "File",
				"filePlaceholder": "Search file…",
				"role": "Role",
				"credit": "Name on this file",
				"creditEnable": "Use a different name on this file",
				"creditPlaceholder": "Uses profile name",
				"creditInput": "Name shown on this file",
				"aliases": "Known aliases",
				"creditHint": "Check the box to override; pick an alias or type a name.",
				"save": "Create Link",
				"linking": "Linking…",
				"failedTitle": "Could not link",
				"needsBoth": "Choose a person and a file.",
				"failure": {
					"unavailable": "This file’s linked people cannot be changed right now. Open it once while connected to PRKS so its link state is prepared.",
					"tooLong": "That name is too long for this file.",
					"busy": "This link is syncing or needs a decision. Try again shortly.",
					"dependencyFailed": "This person could not be created on PRKS, so they cannot be linked to a file. Discard that creation in Sync Diagnostics and add them again.",
					"other": "Could not create link."
				},
				"unavailableTitle": "Unavailable",
				"busyTitle": "Still syncing",
				"profileName": "Profile name: {{name}}",
				"updateFailed": "Could not update name on file.",
				"selectFirst": "Select a person and role first.",
				"add": "+ Link",
				"aliasesLabel": "Aliases"
			},
			newFile: {
				"moreVideo": "Playlist, tags, status & notes",
				"more": "Tags, status & notes",
				"today": "Today (date added)",
				"createFailed": "Could not create the file.",
				"basic": "Basic information",
				"title": "Title",
				"titlePlaceholder": "e.g. Capital Volume 1",
				"docType": "Document type",
				"docTypeDefault": "Article",
				"year": "Year",
				"publication": "Publication details",
				"optional": "Optional",
				"publicationHint": "What is included in publication details",
				"publishedDate": "Published date",
				"datePlaceholder": "dd/mm/yyyy",
				"edition": "Edition",
				"editionPlaceholder": "e.g. 2 or revised",
				"sourceUrl": "Original URL",
				"sourceUrlPlaceholder": "https://… (article or source page)",
				"sourceUrlHint": "If this PDF was saved from the web, keep the link for reference and BibTeX.",
				"publisher": "Publisher",
				"location": "Location (place of publication)",
				"locationPlaceholder": "e.g. Cambridge, UK or Paris; Berlin",
				"journal": "Journal",
				"volume": "Volume",
				"issue": "Issue",
				"pages": "Pages",
				"isbn": "ISBN",
				"doi": "DOI",
				"thumbPage": "Thumbnail page (PDF)",
				"channel": "Channel / author",
				"channelPlaceholder": "e.g. YaleCourses",
				"videoDate": "Date published",
				"urldate": "Accessed date (urldate)",
				"urldateHint": "BibLaTeX {{online}} expects {{url}} + {{urldate}}.",
				"status": "Status",
				"statusGroup": "File status",
				"privateNotes": "Private notes",
				"privateNotesPlaceholder": "Reminders for yourself; not shown in search index.",
				"abstract": "Abstract / Preface",
				"abstractPlaceholder": "Briefly describe why this document is relevant, or use paper abstract...",
				"save": "Create File",
				"saveTitle": "Create File (Ctrl+Enter)",
				"creating": "Creating…",
				"folder": "Folder",
				"uncategorized": "Uncategorized",
				"folderTitleFirst": "Please enter a folder title first",
				"newFolder": "Create New Folder",
				"folderNotPicked": "Choose a folder from the list, create this folder, or select Uncategorized.",
				"folderGone": "This folder no longer exists. Choose another folder.",
				"error": {
					"choosePdf": "Choose a PDF file.",
					"badPdfRead": "Could not read this PDF. Choose the file again.",
					"emptyPdf": "This file is empty. Choose another PDF.",
					"notPdf": "This file doesn't look like a PDF. Choose another file.",
					"badYoutubeUrl": "Enter a valid YouTube URL.",
					"badDate": "Use dd/mm/yyyy.",
					"nothingSaved": "Nothing was saved.",
					"pdfKept": "The PDF stays in Files for Processing. Press Create File again, or import it from there.",
					"personNotPicked": "Pick this person from the list or quick-create them, or clear the field.",
					"personNotAdded": "That person could not be added, so the file was not created. Try adding them again, then create.",
					"enrichmentNotAdded": "A tag or playlist could not be created, so the file was not created. Nothing was saved.",
					"peopleStillSaving": "A person on this file is still being saved. Nothing was saved; try again in a moment.",
					"pdfNeedsConnection": "Adding a PDF file requires a connection to PRKS.",
					"pdfUnconfirmed": "PRKS did not confirm the file. Press Create File again to finish. It will not add the PDF twice.",
					"tagsStillSaving": "A tag on this file is still being saved. Nothing was saved; try again in a moment.",
					"personGone": "A person on this file no longer exists. Remove them, then create.",
					"createdWithOtherDetails": "PRKS created this file without these details. Find it in the Library and edit it there."
				}
			},
			people: {
				"label": "People",
				"placeholder": "Add a person…",
				"pickPerson": "Choose a person from the list, or quick-create one.",
				"allRoles": "{{name}} already holds every role on this file.",
				"allRolesUnnamed": "This person already holds every role on this file.",
				"alreadyAs": "{{name}} is already on this file as {{role}}.",
				"alreadyAsUnnamed": "This person is already on this file as {{role}}.",
				"list": "People on this file",
				"creditAs": "as “{{name}}”",
				"roleFor": "Role for {{name}}",
				"creditFor": "Name on this file for {{name}}",
				"nameOnFile": "Name on file",
				"remove": "Remove {{name}} ({{role}})",
				"help": "Choosing a person adds them as Author. Change the role on their row."
			},
			source: {
				"heading": "Source",
				"type": "Source type",
				"pdf": "PDF",
				"youtube": "YouTube",
				"videoModeNotice": "In YouTube URL mode, paste the link in Source.",
				"drop": "Drop a PDF here {{sub}}",
				"dropSub": "or click to browse · PDF files only",
				"change": "Change",
				"changeTitle": "Choose a different PDF",
				"file": "PDF file",
				"youtubeUrl": "YouTube URL",
				"youtubeHint": "Title and channel are filled in from YouTube when possible.",
				"preview": "YouTube video preview"
			},
			tags: {
				"createFailed": "Could not create this tag.",
				"label": "Tags",
				"placeholder": "Search or create tag…",
				"search": "Add tag for new file",
				"createRow": "Create tag \"{{name}}\"",
				"none": "No tags selected",
				"remove": "Remove tag {{name}}"
			}
		},
		"./locales/en/dialogs.json": {
			notice: "Notice",
			ok: "OK",
			confirm: "Confirm",
			help: "Help",
			alreadyLinked: {
				"title": "Already linked",
				"message": "This person is already linked as {{role}}."
			},
			deleteAnnotation: {
				"title": "Delete annotation?",
				"message": "This annotation and any comment on it will be permanently deleted.",
				"fallback": "Delete this annotation and any comment on it?"
			},
			discard: {
				"title": "Discard unsaved changes?",
				"message": "Your unsaved changes will be discarded.",
				"confirm": "Discard changes",
				"keep": "Keep editing"
			}
		},
		"./locales/en/editorRecovery.json": {
			unknownTime: "Unknown time",
			characters_one: "{{count}} character",
			characters_other: "{{count}} characters",
			queuedChanges_one: "{{count}} change waiting to sync",
			queuedChanges_other: "{{count}} changes waiting to sync",
			queuedChangesAndUnsaved_one: "{{count}} change waiting to sync; this editor also has unsaved changes",
			queuedChangesAndUnsaved_other: "{{count}} changes waiting to sync; this editor also has unsaved changes",
			previewTruncated: "Showing the first {{limit}} characters. Copy or Download carries the whole text.",
			notice: {
				"researchNotes": {
					"one": "Unsaved Research Notes from an earlier session are available.",
					"oneIncomplete": "Incomplete unsaved Research Notes from an earlier session are available.",
					"many_one": "{{count}} unsaved Research Notes draft from earlier sessions is available.",
					"many_other": "{{count}} unsaved Research Notes drafts from earlier sessions are available."
				},
				"reminders": {
					"one": "Unsaved Reminders from an earlier session are available.",
					"oneIncomplete": "Incomplete unsaved Reminders from an earlier session are available.",
					"many_one": "{{count}} unsaved Reminders draft from earlier sessions is available.",
					"many_other": "{{count}} unsaved Reminders drafts from earlier sessions are available."
				},
				"someIncomplete_one": "{{count}} of them is incomplete.",
				"someIncomplete_other": "{{count}} of them are incomplete.",
				"allIncomplete": "All are incomplete.",
				"otherQueued": "Other changes to this note are waiting to sync.",
				"queueUnknown": "Changes waiting to sync could not be checked.",
				"unprotected": {
					"quota": "Not protected if the browser closes: recovery storage on this device is full. Keep this tab open until the note saves.",
					"unavailable": "Not protected if the browser closes: recovery storage on this device is unavailable. Keep this tab open until the note saves.",
					"writeFailed": "Not protected if the browser closes: the recovery copy could not be written. Keep this tab open until the note saves."
				},
				"review": "Review",
				"hide": "Hide"
			},
			origin: {
				"samePane": "This pane, before the page reloaded",
				"otherPane": "Another pane in this browser tab",
				"closedTab": "A browser tab that was closed",
				"live": "Open in another tab or pane",
				"unknown": "Another tab that may still be open"
			},
			completeness: {
				"tailMissing": "Incomplete: the newest changes were not captured",
				"beingEdited": "Being edited",
				"unreadable": "Unreadable",
				"complete": "Complete"
			},
			reason: {
				"multipleDrafts": "More than one unsaved draft exists, so none was restored automatically.",
				"baseAdvancedAt": "The note changed after this text was typed on revision {{revision}}.",
				"baseAdvanced": "The note changed after this text was typed.",
				"foreignQueue": "Other changes to this note are waiting to sync.",
				"baseUnverified": "The current note could not be checked with the server.",
				"libraryRestored": "It was typed before this library was restored, so it is kept for review only. Copy what is needed before discarding it.",
				"queueUnknown": "Changes waiting to sync could not be read, so nothing can be restored now.",
				"ownershipUnknown": "It may still be open in another tab. Close that tab, then review again.",
				"liveElsewhere": "It is open in another tab or pane. Continue there.",
				"otherDraftLive": "Another tab or pane is still editing this note, so nothing was restored automatically.",
				"tailMissing": "Only earlier text was captured. Copy what is needed before discarding it.",
				"bodyMissing": "Its text could not be read.",
				"dirtySessionWork": "This Work has unsaved changes in another pane. Finish there first.",
				"dirtySessionFolder": "This Folder has unsaved changes in another pane. Finish there first.",
				"editorDirty": "The editor already shows other text. Compare before choosing.",
				"saved": "This text is already the saved note.",
				"queued": "This text is already waiting to sync.",
				"restorable": "It can be restored as it is."
			},
			pipeline: {
				"queued": "Was waiting to sync",
				"blocked": "Was waiting behind an earlier save",
				"saving": "Was being saved",
				"error": "Its save had failed",
				"conflict": "Its save was in conflict",
				"none": "Not saved"
			},
			current: {
				"serverRevision": "revision {{revision}}, checked with the server",
				"cachedRevision": "revision {{revision}}, cached copy, not checked with the server",
				"serverNotLoaded": "not loaded, checked with the server",
				"cachedNotLoaded": "not loaded, cached copy, not checked with the server"
			},
			queue: {
				"unknown": "Changes waiting to sync could not be read",
				"unsaved": "This editor has unsaved changes",
				"none": "Nothing waiting to sync"
			},
			failure: {
				"changed": "This draft changed in another tab or pane. The list was refreshed.",
				"currentChanged": "The current note changed while you compared. Compare again.",
				"stale": "The editor this review was opened for has changed. Nothing was changed.",
				"other": "That did not work. Nothing was changed."
			},
			review: {
				"titleResearchNotes": "Unsaved Research Notes",
				"titleReminders": "Unsaved Reminders",
				"thisWork": "This Work",
				"thisFolder": "This Folder",
				"currentNote": "Current note: {{state}}",
				"leftover": "Your edited text to keep was not applied and is not saved anywhere.",
				"copyEdited": "Copy edited text",
				"unavailable": "This review is no longer connected to an open editor. Close it and open Review from the note again.",
				"empty": "No unsaved drafts are left for this note.",
				"drafts": "Drafts on this device ({{count}})",
				"lastTyped": "Last typed",
				"from": "From",
				"completeness": "Completeness",
				"length": "Length",
				"whenLeft": "When left",
				"whenLeftAt": "{{state}}, typed on revision {{revision}}",
				"why": "Why it is here",
				"currentNoteColumn": "Current note",
				"keepColumn": "Text to keep (recovered; edit to combine)",
				"recoveredText": "Recovered text",
				"replace": "Replace note with this text",
				"replacing": "Replacing…",
				"copyCurrent": "Copy current note",
				"keepCurrent": "Keep current note, discard draft",
				"restore": "Restore for editing",
				"restoring": "Restoring…",
				"compare": "Compare with current note",
				"copyText": "Copy text",
				"discard": "Discard draft",
				"discarding": "Discarding…",
				"dropTitle": "Discard the combined text?",
				"dropBody": "Your edits to the text to keep are not saved anywhere. The draft and the current note stay as they are.",
				"dropConfirm": "Discard text",
				"dropCancel": "Keep editing",
				"replaceTitleResearchNotes": "Replace Research Notes?",
				"replaceTitleReminders": "Replace Reminders?",
				"replaceBody": "The text in the right column replaces the current note and saves like an edit you typed. Copy the current note first if you still need it.",
				"replaceBodyAt": "The text in the right column replaces the current note (revision {{revision}}) and saves like an edit you typed. Copy the current note first if you still need it.",
				"replaceConfirm": "Replace note",
				"discardTitle": "Discard this draft?",
				"discardUnknown": "This draft may belong to another browser tab that is still open or temporarily unresponsive. Discarding it will permanently remove its recovery copy ({{length}}). If that tab contains unsaved changes, those changes could be lost. Only discard this draft if you are certain you no longer need it.",
				"discardUnknownEdited": "This draft may belong to another browser tab that is still open or temporarily unresponsive. Discarding it will permanently remove its recovery copy ({{length}}). If that tab contains unsaved changes, those changes could be lost. Only discard this draft if you are certain you no longer need it. Your edited text to keep is discarded with it.",
				"discardKnown": "Its {{length}} are removed from this device. The current note does not change.",
				"discardKnownEdited": "Its {{length}} are removed from this device, and so is your edited text to keep. The current note does not change."
			},
			diagnostics: {
				"kind": {
					"researchNotes": "Research Notes",
					"workReminders": "Work Reminders",
					"folderReminders": "Folder Reminders",
					"projectRecord": "Research Project draft",
					"folderDraft": "Folder draft",
					"editorDraft": "Editor draft"
				},
				"entity": {
					"work": "Work {{id}}",
					"folder": "Folder {{id}}",
					"project": "Research Project {{id}}",
					"projectUnknown": "Research Project unknown",
					"item": "Item {{id}}",
					"workUnknown": "Work unknown",
					"folderUnknown": "Folder unknown",
					"itemUnknown": "Item unknown"
				},
				"item": "{{kind}} · {{entity}}",
				"origin": {
					"live": "Open in an editor now",
					"closedEditor": "This browser tab, from an editor that is closed",
					"closedTab": "A browser tab that was closed",
					"unknown": "Another tab that may still be open"
				},
				"state": {
					"beingEdited": "Being edited",
					"tailMissing": "Incomplete: the newest changes were not captured",
					"complete": "Complete"
				},
				"flag": {
					"earlierLibrary": "Typed before this library was restored",
					"superseded": "A newer version is already on the server",
					"deletedHere": "Its Work was deleted from this browser",
					"fromEmergency": "Captured as the tab closed",
					"old": "Not changed for over 30 days"
				},
				"unreadable": {
					"newerVersion": "Written by a newer version of PRKS. It is kept unchanged for that version.",
					"damaged": "The recovery record is damaged. It is kept unchanged; its text may still be readable.",
					"readFailed": "This browser refused to read it just now. It is kept for a later try.",
					"damagedEmergency": "It is damaged and cannot be read as drafts. Its raw data can still be copied."
				},
				"emergency": {
					"textMissing": "Only a note that newer text existed was captured; the text itself is missing.",
					"held": "Held for a tab that is still open.",
					"captured": "Captured as a tab was hidden or closed, not yet moved into recovery storage."
				},
				"storage": {
					"unavailable": "Recovery storage is unavailable in this browser, so stored drafts cannot be listed right now. Copies held for closing tabs are still shown.",
					"failed": "Recovery storage could not be read. Nothing was changed. Refresh to try again.",
					"emergencyUnavailable": "Copies held for closing tabs could not be checked: this browser refused access to local storage."
				},
				"summary": {
					"none": "No editor drafts are kept in this browser.",
					"about_one": "{{count}} editor draft kept in this browser, about {{size}} ({{length}}).",
					"about_other": "{{count}} editor drafts kept in this browser, about {{size}} ({{length}}).",
					"atLeast_one": "{{count}} editor draft kept in this browser, at least about {{size}} ({{length}}).",
					"atLeast_other": "{{count}} editor drafts kept in this browser, at least about {{size}} ({{length}})."
				},
				"budget": "Recovery copies take more than 256 MB in this browser. Copy what you need and discard drafts you no longer want; nothing is removed automatically.",
				"textFailure": {
					"live": "It is open in an editor now. Continue there.",
					"changed": "This draft changed since the list was read.",
					"changedRefreshed": "This draft changed since the list was read. The list was refreshed.",
					"missing": "Its text could not be read.",
					"failed": "Reading it failed. Nothing was changed."
				},
				"discardFailure": {
					"live": "It is open in an editor now, so it was not discarded.",
					"unknownOwner": "Another tab may still be editing it now. Review it again before discarding.",
					"changed": "This draft changed since the list was read, so it was not discarded.",
					"changedRefreshed": "This draft changed since the list was read, so it was not discarded. The list was refreshed.",
					"failed": "Discarding failed. Nothing was changed."
				},
				"listFailed": "Editor drafts could not be listed in this browser.",
				"loading": "Loading editor drafts…",
				"idle": "Editor drafts are listed when Diagnostics opens.",
				"lastTyped": "Last typed {{time}}",
				"captured": "Captured {{time}}",
				"atRevision": "{{state}}, typed on revision {{revision}}",
				"emergencyCopy": "Emergency copy",
				"live": "It is open in an editor now. Continue there.",
				"viewText": "View text",
				"viewRaw": "View raw data",
				"hideText": "Hide text",
				"copyText": "Copy text",
				"copyRaw": "Copy raw data",
				"download": "Download",
				"copied": "Copied.",
				"copyFailed": "Copy failed. Use Download instead.",
				"downloadFailed": "Download failed. Nothing was changed.",
				"discarded": "Draft discarded.",
				"refresh": "Refresh drafts",
				"refreshing": "Refreshing…",
				"discardUnknown": "This draft may belong to another browser tab that is still open or temporarily unresponsive. Discarding it will permanently remove its recovery copy ({{length}}) of {{item}}. If that tab contains unsaved changes, those changes could be lost. Only discard this draft if you are certain you no longer need it.",
				"discardKnown": "This permanently removes the recovery copy ({{length}}) of {{item}} from this browser. It does not change anything on the server. Copy or download the text first if you may need it."
			}
		},
		"./locales/en/fieldLabel.json": {
			work: {
				"title": "Title",
				"status": "Progress",
				"docType": "Document type",
				"thumbPage": "Thumbnail page",
				"authorText": "Author",
				"year": "Year",
				"publishedDate": "Published date",
				"abstract": "Abstract",
				"publisher": "Publisher",
				"location": "Location",
				"edition": "Edition",
				"journal": "Journal",
				"volume": "Volume",
				"issue": "Issue",
				"pages": "Pages",
				"isbn": "ISBN",
				"doi": "DOI",
				"sourceUrl": "Original URL",
				"citationStyle": "Citation style"
			},
			folder: {
				"title": "Folder name",
				"description": "Description",
				"privateNotes": "Private notes",
				"parentId": "Parent folder"
			},
			playlist: {
				"title": "Playlist name",
				"description": "Description",
				"originalUrl": "Original URL"
			},
			concept: { "description": "Definition" },
			personGroup: {
				"name": "Group name",
				"description": "Description",
				"parentId": "Parent group"
			},
			position: {
				"name": "Position name",
				"description": "Description"
			},
			person: {
				"firstName": "First name",
				"lastName": "Last name",
				"aliases": "Also known as",
				"about": "Biography",
				"imageUrl": "Portrait URL",
				"linkWikipedia": "Wikipedia link",
				"linkStanfordEncyclopedia": "Stanford Encyclopedia link",
				"linkIep": "Internet Encyclopedia link",
				"linksOther": "Other links",
				"birthDate": "Born",
				"deathDate": "Died"
			},
			argument: {
				"name": "Title",
				"kind": "Kind",
				"mainText": "Body"
			}
		},
		"./locales/en/folders.json": {
			library: {
				"unavailable": "Folders not available offline",
				"title": "Folder Library",
				"glance": "Library at a glance",
				"views": "Folder library views",
				"tabFolders": "Folders",
				"tabRecent": "Recently added",
				"searchFolders": "Search folders…",
				"filterFolders": "Filter folders",
				"searchFiles": "Search files…",
				"filterFiles": "Filter recently added files"
			},
			tree: {
				"empty": "No folders yet.",
				"new": "New folder",
				"noMatch": "No folders match your search.",
				"create": "Create folder \"{{name}}\"",
				"hierarchy": "Folder hierarchy",
				"expand": "Expand subfolders",
				"collapse": "Collapse subfolders",
				"fallbackTitle": "Folder",
				"files_one": "{{count}} file",
				"files_other": "{{count}} files",
				"subfolders_one": "{{count}} subfolder",
				"subfolders_other": "{{count}} subfolders"
			},
			recent: {
				"unavailable": "Recently added is not available offline.",
				"noMatch": "No files match your search.",
				"empty": "No files in the library yet.",
				"hint": "Add a PDF or a reference with New File. PDFs to sort later can wait in Processing.",
				"newFile": "New File",
				"added": "Added {{date}}"
			},
			detail: {
				"unavailable": "Folder not available offline",
				"notFound": "Folder not found.",
				"allFolders": "All Folders",
				"loading": "Loading folders…",
				"loadFailed": "Could not load folders.",
				"delete": "Delete Folder",
				"files": "Files",
				"subfolders": "Subfolders",
				"navigation": "Folder navigation",
				"noDescription": "No description provided.",
				"deleteBlocked": {
					"both": "To delete this folder, first move or delete its {{subfolders}} and {{files}}.",
					"subfolders": "To delete this folder, first move or delete its {{subfolders}}.",
					"files": "To delete this folder, first move or delete its {{files}}."
				}
			},
			panel: {
				"notFound": "Folder not found",
				"noDescription": "No description.",
				"parent": "Parent: {{folder}}",
				"topLevel": "Top-level folder",
				"subfolders": "Subfolders: {{folders}}",
				"noSubfolders": "No subfolders.",
				"done": "Done",
				"editFolder": "Edit folder",
				"searchFiles": "Search library files…",
				"searchFilesLabel": "Search files to add",
				"searchHelp": "Search library files and add or move them into this folder.",
				"heading": "Folder",
				"hierarchy": "Hierarchy",
				"moveFolder": "Move folder",
				"searchDestination": "Search destination folder…",
				"searchDestinationLabel": "Search destination folder",
				"moveHere": "Move here",
				"makeTopLevel": "Make top-level",
				"files": "Folder files",
				"filesHelp": "Add existing files from your library.",
				"tags": "Tags",
				"tagSearch": "Search tags or type a new name…",
				"noMatchingFolders": "No matching folders",
				"pickDestination": "Pick destination folder first.",
				"moveFailed": "Could not move folder.",
				"typeToSearch": "Type to search your library…",
				"noFiles": "No files found",
				"add": "Add",
				"added": "Added.",
				"addFailed": "Could not add.",
				"inFolder": "In this folder",
				"moved": "Moved.",
				"moveFileFailed": "Could not move."
			},
			nav: {
				"untitled": "Folder",
				"library": "Library",
				"location": "Location",
				"browse": "Browse hierarchy",
				"open": "Open folder navigation",
				"loadingNearby": "Loading nearby folders…",
				"browsePath": "Browse hierarchy — {{path}}",
				"locationLabel": "Folder location: {{path}}",
				"hierarchy": "Folder hierarchy",
				"current": "Current",
				"notCached": "This folder is not in the cached hierarchy.",
				"openLibrary": "Open folder library",
				"parent": "Parent",
				"ancestor": "Ancestor",
				"path": "Path",
				"topLevel": "Top-level folder",
				"thisLevel": "This level",
				"emptyLevel": "No folders at this level.",
				"sibling": "Sibling",
				"inside": "Inside",
				"noSubfolders": "No subfolders.",
				"subfolders_one": "{{count}} subfolder",
				"subfolders_other": "{{count}} subfolders",
				"child": "Child",
				"matching": "Matching folders",
				"noMatch": "No folders match.",
				"filter": "Filter folders",
				"filterPlaceholder": "Filter folders…",
				"folders": "Folders",
				"loadFailed": "Could not load folders.",
				"retry": "Retry",
				"loading": "Loading folders…"
			},
			glance: {
				"moreRecent": "More recent",
				"inProgress": "{{count}} in progress",
				"recentlyAdded": "{{count}} recently added",
				"processing": "{{count}} for processing"
			},
			tagRemoveFailed: "Could not remove tag.",
			"delete": {
				"empty": "This folder has no files or subfolders.",
				"remindersLength_one": "Its Reminders ({{count}} character) will be permanently deleted.",
				"remindersLength_other": "Its Reminders ({{count}} characters) will be permanently deleted.",
				"reminders": "Its Reminders will be permanently deleted.",
				"anyReminders": "Any Reminders it has will be permanently deleted.",
				"tags_one": "Its tag will be removed from it.",
				"tags_other": "Its {{count}} tags will be removed from it.",
				"anyTags": "Any tags will be removed from it.",
				"final": "This cannot be undone.",
				"title": "Delete folder?",
				"confirm": "Delete folder",
				"failed": "Error deleting folder: {{reason}}",
				"unknownError": "unknown error"
			},
			attach: {
				"folderLabel": "Folder:",
				"none": "Not in a folder",
				"nowIn": "Now in {{link}}. Choose another folder below or clear.",
				"searchHint": "Search for a folder, then set or leave cleared.",
				"searchPlaceholder": "Search folders…",
				"search": "Search folders",
				"set": "Set folder",
				"new": "New...",
				"setDone": "Folder set.",
				"createNamed": "Create folder \"{{name}}\"",
				"createdAndSet": "Folder created and set.",
				"createFailed": "Could not create folder.",
				"updated": "Folder updated.",
				"setFailed": "Could not set folder.",
				"removed": "Removed from folder.",
				"clearFailed": "Could not clear."
			}
		},
		"./locales/en/graph.json": {
			title: "Research Graph",
			find: "Find node",
			findPlaceholder: "Find node…",
			fit: "Fit",
			reset: "Reset layout",
			filters: "Filters",
			legend: "Legend",
			nodes: "Nodes",
			relations: "Relations",
			filter: {
				"concepts": "Concepts",
				"positions": "Positions",
				"arguments": "Arguments",
				"works": "Works",
				"people": "People",
				"projects": "Research Projects",
				"hierarchy": "Hierarchy",
				"responses": "Responses",
				"sources": "Sources",
				"mentions": "Note mentions"
			},
			kind: {
				"concept": "Concept",
				"position": "Position",
				"argument": "Argument",
				"stance": "Stance",
				"work": "Work",
				"person": "Person",
				"project": "Research Project",
				"record": "Record"
			},
			relation: {
				"hierarchy": "Hierarchy",
				"response": "Response",
				"source": "Source",
				"mention": "Note mention",
				"author": "Author",
				"project": "Project link"
			},
			legendLabel: "Graph legend",
			unavailable: "Graph UI unavailable.",
			canvas: "Research relationship graph",
			derivedOff: "Note-mention edges unavailable. Canonical relationships still shown.",
			projectsUnavailable: "Research Projects are not available for this graph on this device.",
			edge: {
				"subconceptOf": "Subconcept of",
				"respondsTo": "Responds to",
				"madeIn": "Made/taken in",
				"mentionedInNotes": "Mentioned in research notes",
				"linkedInProject": "Linked in Research Project",
				"subconcept": "Subconcept",
				"mentionCount": "Note mention ×{{count}}"
			},
			open: "Open {{kind}}",
			inspector: {
				"parents": "Parents",
				"subconcepts": "Subconcepts",
				"noteLinkedWorks": "Note-linked works",
				"targets": "Targets",
				"sources": "Sources",
				"responses": "Responses",
				"arguments": "Arguments",
				"researchConnections": "Research connections",
				"authoredWorks": "Authored works",
				"mentionedConcepts": "Mentioned concepts",
				"mentionedArguments": "Mentioned arguments",
				"authors": "Authors",
				"projects": "Research Projects",
				"linkedRecords": "Linked records",
				"relation": "Relation",
				"occurrences": "Occurrences",
				"pages": "Pages",
				"roles": "Roles",
				"links": "Links",
				"clearSelection": "Clear selection"
			},
			failure: {
				"tooLargeShort": "Graph is too large to render as a single snapshot.",
				"load": "Could not load Research Graph.",
				"tooLarge": "This graph is too large to render as a single snapshot.",
				"variantOffline": "Research Graph variant unavailable offline",
				"offline": "Research Graph not available offline",
				"offlineHint": "Open the Research Graph while connected to cache this snapshot."
			},
			noMatches: "No matching nodes."
		},
		"./locales/en/localSave.json": {
			dependencyFailed: "A change this one depends on could not be saved.",
			folder: {
				"scopeBusy": "Part of this folder is syncing or needs a decision. Try again shortly.",
				"deleted": "This folder is being deleted, so it cannot be changed.",
				"invalid": "That is not a valid folder change.",
				"failed": {
					"moveFile": "Could not move this file locally. Please retry.",
					"create": "Could not create this folder locally. Please retry.",
					"save": "Could not save this folder locally. Please retry.",
					"delete": "Could not delete this folder locally. Please retry."
				}
			},
			concept: {
				"scopeBusy": "Part of this concept is syncing or needs a decision. Try again shortly.",
				"deleted": "This concept is being deleted, so it cannot be changed.",
				"invalid": "That is not a valid concept change.",
				"failed": {
					"create": "Could not create this concept locally. Please retry.",
					"save": "Could not save this concept locally. Please retry.",
					"rename": "Could not rename this concept locally. Please retry.",
					"delete": "Could not delete this concept locally. Please retry.",
					"reparent": "Could not reparent this concept locally. Please retry.",
					"aliases": "Could not save these aliases locally. Please retry."
				}
			},
			position: {
				"scopeBusy": "Part of this position is syncing or needs a decision. Try again shortly.",
				"deleted": "This position is being deleted, so it cannot be changed.",
				"invalid": "That is not a valid position change.",
				"failed": {
					"create": "Could not create this position locally. Please retry.",
					"save": "Could not save this position locally. Please retry.",
					"delete": "Could not delete this position locally. Please retry."
				}
			},
			argument: {
				"scopeBusy": "That part of this Argument is syncing or needs a decision. Try again shortly.",
				"deleted": "This Argument is being deleted, so it cannot be changed.",
				"invalid": "That is not a valid Argument change.",
				"workNotFound": "One source Work no longer exists on PRKS.",
				"positionNotFound": "One target Position no longer exists on PRKS.",
				"targetNotFound": "One target Argument no longer exists on PRKS.",
				"invalidVerdict": "One selected verdict is no longer available.",
				"cycle": "Those targets would create an Argument response cycle.",
				"inUse": "Research notes still mention this Argument.",
				"targeted": "Another Argument still targets this Argument.",
				"notFound": "This Argument no longer exists on PRKS.",
				"revisionConflict": "This part changed on another device and needs a decision.",
				"futureRevision": "This device has a newer revision than PRKS can accept.",
				"failed": {
					"create": "Could not create this Argument locally. Please retry.",
					"save": "Could not save this Argument locally. Please retry.",
					"delete": "Could not delete this Argument locally. Please retry.",
					"sources": "Could not save these sources locally. Please retry.",
					"targets": "Could not save these targets locally. Please retry."
				}
			},
			playlist: {
				"scopeBusy": "Part of this playlist is syncing or needs a decision. Try again shortly.",
				"deleted": "This playlist is being deleted, so it cannot be changed.",
				"invalid": "That is not a valid playlist change.",
				"notPrepared": "This playlist cannot be changed offline yet. Open it once while connected to PRKS so its synchronization state is prepared.",
				"videoNotPrepared": "This video cannot be added to a playlist offline yet. Open it once while connected to PRKS so its synchronization state is prepared.",
				"failed": {
					"save": "Could not save this playlist locally. Please retry.",
					"membership": "Could not change this video’s playlist locally. Please retry.",
					"reorder": "Could not reorder this playlist locally. Please retry.",
					"delete": "Could not delete this playlist locally. Please retry."
				}
			},
			offlineRequired: "This change requires a connection to PRKS."
		},
		"./locales/en/notes.json": { reminders: {
			"saved": "Saved",
			"busy": "Still syncing — wait or resolve the conflict in Diagnostics",
			"staleHandoff": "Reminder not saved — copy your text and reload this Work before retrying",
			"tooLong": "This reminder is too large to save",
			"changedElsewhere": "Reminders changed elsewhere — copy your text, then reopen this folder",
			"unavailable": "Local changes could not be read from browser storage",
			"failed": "Could not save",
			"unknownBaseWork": "Reminders cannot be saved yet — open this file while connected once",
			"unknownBaseFolder": "Reminders cannot be saved yet — open this folder while connected once",
			"conflict": "Not saved: this reminder changed elsewhere. Resolve it in Diagnostics.",
			"refused": "Not saved: the server refused this reminder. Resolve it in Diagnostics.",
			"drafting": "Drafting…",
			"restored": "Restored unsaved changes"
		} },
		"./locales/en/pageLabels.json": {
			title: "Page numbering",
			intro: "Give the pages of {{work}} the numbers printed on them. A range starts on a PDF page and numbers every page up to the next range. Page order does not change.",
			thisPdf: "this PDF",
			reading: "Reading the page numbering…",
			tryAgain: "Try again",
			here: "You are on PDF page {{page}} of {{count}}.",
			hereLabel: "Its label: {{label}}.",
			none: "none",
			numberFromHere: "Number from this page",
			labelThisPage: "Label only this page",
			addRange: "Add range",
			noRanges: "No ranges. The reader shows PDF page numbers.",
			fromPage: "From PDF page",
			numbers: "Numbers",
			text: "Text",
			prefix: "Prefix",
			startAt: "Start at",
			startHint: "A number from 1 to {{max}}",
			removeRange: "Remove the range from PDF page {{page}}",
			preview: "Preview",
			fixRanges: "Correct the ranges to see the labels.",
			duplicates: "Some labels are on more than one page. The reader asks which page you mean.",
			usePdf: "Use the labels of the uploaded PDF",
			removeAll: "Remove all ranges",
			writeNote: "PRKS writes the saved labels into the PDF file, so other PDF readers show the same page numbers. The uploaded file stays unchanged.",
			pending: "PRKS is still updating the page labels in the PDF file.",
			tooMany: "A PDF has at most {{max}} ranges. Remove a range.",
			save: "Save page numbering",
			page: "PDF page {{from}}",
			pages: "PDF pages {{from}} to {{to}}",
			noLabel: "{{where}}: no label",
			oneLabel: "{{where}}: {{label}}",
			labelRange: "{{where}}: {{first}} to {{last}}",
			duplicate: "{{label}}: PDF pages {{pages}}",
			duplicateMore: "{{label}}: PDF pages {{pages}}, …",
			stale: "The page numbering changed in another window. This is the current numbering. Make your change again.",
			notPdf: "PRKS cannot read this file as a PDF.",
			needsConnection: "Page numbering needs a connection to PRKS.",
			noAnswer: "PRKS did not answer. Open the page numbering again to see what is saved.",
			notSaved: "{{message}} Nothing was saved.",
			textOnly: "Text only",
			refPage: "Page {{page}}",
			refLabel: "Page {{label}} (PDF {{page}})",
			refPdf: "PDF page {{page}}",
			error: {
				"page": "Enter a PDF page from 1 to {{max}}.",
				"taken": "Another range starts on PDF page {{page}}.",
				"first": "Enter a start number from 1 to {{max}}.",
				"prefixLong": "A prefix has at most {{max}} characters.",
				"prefixChars": "A prefix cannot hold line breaks or control characters."
			}
		},
		"./locales/en/palette.json": {
			command: {
				"folders": "Folders",
				"recent": "Recent",
				"savedViews": "Saved Views",
				"types": "File Types",
				"playlists": "Playlists",
				"tags": "Tags",
				"publishers": "Publishers",
				"projects": "Research Projects",
				"people": "People",
				"peopleGroups": "People Groups",
				"concepts": "Concepts",
				"positions": "Positions",
				"arguments": "Arguments & Stances",
				"researchGraph": "Research Graph",
				"peopleAuthors": "Authors",
				"peopleEditors": "Editors",
				"peopleReviewers": "Reviewers",
				"peopleTranslators": "Translators",
				"peopleIntroduction": "Introduction writers",
				"peopleForeword": "Foreword writers",
				"peopleAfterword": "Afterword writers",
				"processing": "Files for Processing",
				"workspaces": "Saved workspaces",
				"workspaceNext": "Next saved workspace",
				"workspacePrevious": "Previous saved workspace",
				"workspaceOverview": "Workspace overview",
				"progressNotStarted": "Not Started",
				"progressPlanned": "Planned",
				"progressInProgress": "In Progress",
				"progressPaused": "Paused",
				"progressCompleted": "Completed",
				"newFile": "New File",
				"newFolder": "New Folder",
				"newPerson": "New Person",
				"newGroup": "New Group",
				"linkPerson": "Link Person to Work",
				"settings": "Settings"
			},
			search: {
				"all": "Search all for “{{query}}”",
				"keywords": "Search keywords for “{{query}}”",
				"people": "Search people for “{{query}}”",
				"publishers": "Search publishers for “{{query}}”"
			},
			savedWorkspace: "Saved workspace",
			context: {
				"selectFiles": "Select files on this page",
				"exitSelection": "Exit file selection",
				"saveSearch": "Save current search as view",
				"editSavedView": "Edit this Saved View",
				"viewInGraph": "View this record in graph"
			},
			section: {
				"goto": "Go to",
				"create": "Create",
				"progress": "Progress",
				"open": "Quick open",
				"search": "Search",
				"actions": "Actions",
				"openTabs": "Open tabs",
				"workspaces": "Workspaces"
			},
			split: {
				"empty": "Search for a detail page that supports split — Work, Person, Playlist, Concept, Position, Argument, or Folder.",
				"blocked": "{{label}} can’t open in split view. Search for a Work, Person, Playlist, Concept, Position, Argument, or Folder.",
				"noMatch": "No matching pages that can open in split view."
			},
			untitledPage: "Page",
			status: {
				"fetchFailed": "Some quick-open results could not be loaded.",
				"noCreate": "No create command matches.",
				"searching": "Searching library…"
			},
			createTitle: "Create…",
			newTabTitle: "Open in new tab",
			splitTitle: "Open in split view",
			newTabPlaceholder: "Open in new tab…",
			splitPlaceholder: "Open in split view…",
			keys: "Enter  Open   Ctrl+Enter  New tab   Alt+Enter  Split",
			keysMac: "Enter  Open   ⌘+Enter  New tab   Alt+Enter  Split",
			here: "Here · {{title}}"
		},
		"./locales/en/panel.json": {
			folderAbove: "Folder details and tags are above.",
			useDetails: "Use the Details tab.",
			personUnavailable: "Person panel unavailable.",
			groupUnavailable: "Group panel unavailable.",
			playlist: {
				"reloadFailed": "PRKS could not load the current version of this playlist. Try again when the server is reachable.",
				"changedElsewhere": "Changed elsewhere",
				"notFound": "Playlist not found.",
				"fallback": "Playlist",
				"originalUrl": "Original playlist URL",
				"noOriginalUrl": "No original playlist URL.",
				"noDescription": "No description.",
				"done": "Done",
				"items_one": "{{count}} item",
				"items_other": "{{count}} items"
			},
			metadata: {
				"discardTitle": "Discard metadata changes?",
				"discardWork": "Your unsaved Work metadata changes will be discarded.",
				"discardEdits": "Your unsaved metadata edits will be discarded."
			},
			roles: {
				"none": "No persons linked.",
				"thisFile": "this file",
				"thisRole": "this role",
				"unlinkMessage": "Remove the link to {{file}} ({{role}})?",
				"missing": "Missing link data.",
				"unlinkTitle": "Remove link?",
				"removeFailedTitle": "Could not remove",
				"removeFailed": "Could not remove link."
			}
		},
		"./locales/en/passages.json": {
			title: "Passages",
			hint: "Select text in the PDF and choose Save as Passage.",
			unread: "PRKS could not read the saved Passages.",
			waiting: "Waiting to sync",
			transcription: "Transcription",
			replaced: "The file was replaced after this capture",
			corrects: "Corrects an earlier capture",
			corrected: "A later capture corrects this one",
			page: "Page {{label}} (PDF {{page}})",
			pages: "Pages {{first}}–{{last}} (PDF {{page}}–{{lastPage}})",
			nowPage: "Now page {{label}}",
			nowPages: "Now pages {{first}}–{{last}}",
			pdfPage: "PDF page {{page}}",
			pdfPages: "PDF pages {{page}}–{{lastPage}}",
			goTo: "Go to page",
			goToNamed: "Go to the page of {{name}}",
			correct: "Capture again",
			correctNamed: "Capture {{name}} again",
			correcting: "Select the right text in the PDF and choose Save as Passage. This Passage stays.",
			rename: "Title",
			renameNamed: "Edit the title of {{name}}",
			titleLabel: "Title",
			save: "Save",
			saving: "Saving…",
			cancel: "Cancel",
			"delete": "Delete",
			deleteNamed: "Delete {{name}}",
			untitled: "the Passage “{{quote}}”",
			notSaved: "The title was not saved.",
			notDeleted: "The Passage was not deleted.",
			notShown: "The reader does not show this file now.",
			blocked: {
				"busy": "An earlier change of this title is syncing or needs your decision.",
				"deleting": "PRKS is deleting what this change names.",
				"dependency": "A change that this one needs was not saved on the server.",
				"invalid": "PRKS cannot save this as it is."
			},
			moveLinks: {
				"action": "Move links",
				"actionNamed": "Move Research Project links of {{name}} to its correction",
				"intro": "Choose the Research Project links that move to the correction “{{name}}”.",
				"to": "Correction",
				"confirm": "Move links",
				"reading": "Reading links…",
				"moving": "Moving…",
				"none": "No Research Project links to this Passage.",
				"unread": "PRKS could not read the Research Project links of this Passage.",
				"failed": "PRKS could not move the links.",
				"done_one": "{{count}} Research Project link moves to the correction.",
				"done_other": "{{count}} Research Project links move to the correction."
			},
			deleteDialog: {
				"title": "Delete this Passage?",
				"message": "PRKS deletes the Passage “{{quote}}”. The PDF and its annotations do not change.",
				"messageLinked_one": "PRKS deletes the Passage “{{quote}}” and its links in {{count}} Research Project. The PDF and its annotations do not change.",
				"messageLinked_other": "PRKS deletes the Passage “{{quote}}” and its links in {{count}} Research Projects. The PDF and its annotations do not change.",
				"messageLinksUnknown": "PRKS deletes the Passage “{{quote}}” and any link to it in a Research Project. The PDF and its annotations do not change.",
				"confirm": "Delete Passage"
			},
			capture: {
				"action": "Save as Passage",
				"toProject": "Add to Project",
				"noProject": "There is no Research Project yet. Create one, then add the Passage to it.",
				"failed": "The Passage was not saved",
				"refused": "PRKS could not save this Passage.",
				"nothing": "The selection has no text that PRKS can save.",
				"noDocument": "PRKS has not read this file yet. Connect to the server and open the Work again."
			},
			refused: {
				"title": "Captures that were not saved",
				"sourceChanged": "Not saved. The file changed before the server recorded this capture. Select the text again.",
				"annotationGone": "Not saved. The highlight of this capture does not exist on the server.",
				"pageGone": "Not saved. The file does not have this page.",
				"sourceGone": "Not saved. The server cannot read the file of this capture.",
				"other": "Not saved. The server refused this capture.",
				"copy": "Copy text",
				"copied": "Text copied.",
				"notCopied": "PRKS could not copy the text.",
				"discard": "Discard",
				"discardDialog": {
					"title": "Discard this capture?",
					"message": "PRKS removes the unsaved capture “{{quote}}” from this device.",
					"confirm": "Discard capture"
				}
			},
			region: {
				"action": "Transcribe a region",
				"picking": "Drag a rectangle on the page in the PDF. Esc cancels.",
				"title": "Text of the region",
				"hint": "Type the text that the region shows. PRKS saves it as a transcription."
			}
		},
		"./locales/en/people.json": {
			index: {
				"unavailable": "People not available offline",
				"title": "People",
				"titleRole": "People — {{role}}",
				"unknownRole": "Unknown role filter.",
				"newPerson": "New Person",
				"search": "Search people…",
				"filter": "Filter people",
				"person": "Person",
				"empty": "No people yet.",
				"roleEmpty": "No people with the {{role}} role yet. Use {{action}} in the ribbon to assign roles.",
				"linkAction": "Link Person to Work",
				"noMatch": "No people match your search.",
				"rolePlural": {
					"author": "Authors",
					"editor": "Editors",
					"reviewer": "Reviewers",
					"translator": "Translators",
					"introduction": "Introduction writers",
					"foreword": "Foreword writers",
					"afterword": "Afterword writers"
				}
			},
			detail: {
				"unavailable": "Person not available offline",
				"notFound": "Person not found",
				"editProfile": "Edit profile",
				"identity": "Identity",
				"firstName": "First name",
				"lastName": "Last name",
				"aliases": "Aliases",
				"biography": "Biography",
				"about": "About / expertise",
				"dates": "Dates",
				"birthDate": "Birth date",
				"deathDate": "Date of death",
				"datePlaceholder": "dd/mm/yyyy or yyyy",
				"portrait": "Portrait",
				"portraitUrl": "Portrait image URL",
				"references": "References",
				"wikipedia": "Wikipedia",
				"sep": "Stanford Encyclopedia of Philosophy",
				"iep": "Internet Encyclopedia of Philosophy",
				"otherLinks": "Other links",
				"otherLinksPlaceholder": "One URL per line, or [Title](https://...)",
				"groups": "Groups",
				"groupsHelp": "Search for a group, pick from the list, or type a new name and {{add}} to create a top-level group. Names are unique. {{browse}}.",
				"groupsAdd": "Add",
				"browseGroups": "Browse groups",
				"addGroup": "Add group",
				"groupSearch": "Search or type new group name…",
				"groupSearchLabel": "Search group to add",
				"saveProfile": "Save profile",
				"alsoKnownAs": "Also known as",
				"aboutHeading": "About",
				"linkedFiles": "Linked files",
				"editRelationships": "Edit relationships",
				"noWorks": "This person is not linked to any files.",
				"unlink": "Remove link to {{title}} ({{role}})",
				"lastNameRequired": "Last name is required.",
				"couldNotSave": "Could not save this profile.",
				"born": "Born {{date}}",
				"died": "Died {{date}}"
			},
			date: {
				"bc": "{{year}} BC",
				"long": "{{day}} {{month}} {{year}}"
			},
			requiresConnection: "Requires a connection to PRKS",
			discard: {
				"title": "Discard profile changes?",
				"message": "Your unsaved Person profile changes will be discarded."
			},
			"delete": {
				"hasLinks": "Cannot delete person with linked files. Unlink all files first.",
				"notAllowed": "Not allowed",
				"title": "Delete person?",
				"message": "Delete this person permanently?",
				"confirm": "Delete person",
				"alreadyDeleting": "This person is already being deleted.",
				"failed": "Could not delete this person locally. Please retry.",
				"failedTitle": "Could not delete"
			},
			sidebar: {
				"editProfile": "Edit profile",
				"unlinkFirst": "Unlink all files first",
				"profile": "Profile",
				"linkedFiles_one": "{{count}} linked file",
				"linkedFiles_other": "{{count}} linked files",
				"groups_one": "{{count}} group",
				"groups_other": "{{count}} groups",
				"references_one": "{{count}} reference",
				"references_other": "{{count}} references",
				"more": "More",
				"template": "Edit using template",
				"merge": "Merge into…"
			},
			save: {
				"scopeBusy": "One of these fields is syncing or needs a decision. Try again shortly.",
				"pendingElsewhere": "This profile has an unsaved change from another tab on this device. Copy your changes, then cancel and edit it again to see the current version.",
				"dependencyFailed": "This person could not be created on PRKS, so their profile cannot be edited. Discard that creation in Sync Diagnostics.",
				"failedLocally": "Could not save this profile locally. Please retry.",
				"notPrepared": "This profile cannot be edited offline yet. Open it once while connected to PRKS so its synchronization state is prepared.",
				"changedElsewhere": "This profile changed in another tab or on another device after you started editing. Copy your changes, then cancel and edit it again to see the current version."
			}
		},
		"./locales/en/performance.json": {
			span: {
				"processingScan": "Processing scan",
				"pdfTextSearch": "PDF text search",
				"thumbnailRender": "Thumbnail render",
				"jsonEncode": "JSON encode",
				"gzip": "Gzip",
				"portraitFetch": "Portrait fetch",
				"textIndexReconcile": "Text index reconcile",
				"textIndexLoadState": "Text index load state",
				"textIndexSourceScan": "Text index source scan",
				"textIndexExtract": "Text index extract",
				"textIndexWrite": "Text index write",
				"textIndexFtsVerify": "Text index FTS verify",
				"backupCreate": "Backup create",
				"restoreCommit": "Restore commit",
				"pdfLinearize": "PDF linearize"
			},
			seconds: "{{n}}s",
			minutes: "{{n}} min",
			hours: "{{h}}h",
			hoursMinutes: "{{h}}h {{m}}m",
			summary: "Measured for: {{window}}. API requests: {{total}}. Slow requests (>{{threshold}} ms): {{slow}}.",
			spanAvg: "{{label}} avg {{ms}} ms",
			subsystems: "Subsystems: {{parts}}.",
			thumbsNone: "Thumbnail cache: no thumbnail requests yet.",
			thumbs: "Thumbnail cache: {{hits}} hits / {{misses}} misses — {{rate}}% hit rate.",
			clientNone: "Client request coordinator: no measurements yet.",
			client: "Client requests: {{started}}. Network requests avoided: {{deduped}} in-flight deduplicated, {{cached}} burst-cache hits. Retries: {{retries}}. Aborted obsolete reads: {{aborted}}. Now: Reads {{reads}}/{{maxReads}}, Mutations {{mutations}}/1, Queued reads {{queuedReads}}, Queued mutations {{queuedMutations}}. Peak mutation queue: {{peak}}. Average read queue wait: {{wait}} ms.",
			loading: "Loading measurements…",
			copied: "Report copied.",
			copyFailed: "Could not copy report.",
			routes: "Slowest API routes",
			col: {
				"route": "Route",
				"calls": "Calls",
				"avg": "Avg",
				"p95": "P95",
				"max": "Max",
				"db": "DB",
				"dbPerCall": "DB/call"
			},
			noRequests: "No API requests measured yet.",
			clientTitle: "Client request coordinator",
			refreshing: "Refreshing…",
			resetting: "Resetting…",
			reset: "Reset",
			copy: "Copy report",
			loadError: "Could not load performance diagnostics.",
			resetError: "Could not reset measurements.",
			wasReset: "Measurements reset."
		},
		"./locales/en/personGroups.json": {
			index: {
				"unavailable": "Person Groups not available offline",
				"title": "People groups",
				"new": "New group",
				"newEmpty": "New Group",
				"intro": "Organize people into hierarchical groups. A person can belong to multiple groups.",
				"search": "Search groups…",
				"filter": "Filter groups",
				"expandAll": "Expand all",
				"collapseAll": "Collapse all",
				"empty": "No Person Groups yet.",
				"noMatch": "No groups match your search.",
				"expand": "Expand subgroups",
				"collapse": "Collapse subgroups",
				"fallbackName": "Group",
				"members_one": "{{count}} member",
				"members_other": "{{count}} members",
				"subgroups_one": "{{count}} subgroup",
				"subgroups_other": "{{count}} subgroups"
			},
			detail: {
				"unavailable": "Group not available offline",
				"notFound": "Group not found",
				"back": "Back to groups",
				"all": "All groups",
				"edit": "Edit group",
				"identity": "Identity",
				"hierarchy": "Hierarchy",
				"parentGroup": "Parent group",
				"parentHint": "About parent group",
				"parentHelp": "Choose an existing Group, leave blank for top-level, or type a new name to create a parent when saving.",
				"parentSearch": "Search or type a new parent name…",
				"parentSearchLabel": "Search parent group",
				"description": "Description",
				"saveChanges": "Save changes",
				"advanced": "Advanced",
				"delete": "Delete group",
				"noDescription": "No description yet.",
				"parent": "Parent",
				"topLevel": "Top-level group",
				"subgroups": "Subgroups · {{count}}",
				"noSubgroups": "No subgroups.",
				"members": "Members",
				"manageMembers": "Manage members",
				"addPerson": "Add a person",
				"memberSearch": "Search by name, alias, group, or role…",
				"memberSearchLabel": "Search person to add to group",
				"addToGroup": "Add to group",
				"removeFromGroup": "Remove from group",
				"noMembers": "No members in this group yet.",
				"couldNotSave": "Could not save this group.",
				"couldNotDelete": "Could not delete this group.",
				"parentNoMatch": "No matching groups — type a new name to create the parent when you save."
			},
			save: {
				"scopeBusy": "Part of this group is syncing or needs a decision. Try again shortly.",
				"dependencyFailed": "A change this one depends on could not be saved.",
				"entityDeleted": "This group is being deleted, so it cannot be changed.",
				"pendingElsewhere": "Another tab on this device has an unsent change here. Finish or cancel that edit first, then edit again.",
				"invalid": "That is not a valid group.",
				"createParentFailed": "Could not create that parent group locally. Please retry.",
				"membershipFailed": "Could not change this membership locally. Please retry.",
				"saveFailed": "Could not save this group locally. Please retry.",
				"deleteFailed": "Could not delete this group locally. Please retry.",
				"createFailed": "Could not create this group locally. Please retry.",
				"nameRequired": "Name is required.",
				"deletedElsewhere": "This group was deleted in another tab or on another device. Your changes were not saved.",
				"notPrepared": "This group cannot be edited offline yet. Open it once while connected to PRKS so its synchronization state is prepared.",
				"changedElsewhere": "This group changed in another tab or on another device after you started editing. Cancel and edit it again to see the current version."
			},
			"delete": {
				"title": "Delete group “{{name}}”?",
				"titleUnnamed": "Delete this group?",
				"message": "Members stay in the database; subgroups become children of this group’s parent (or top-level)."
			},
			removeMember: {
				"title": "Remove {{name}} from group?",
				"titleUnnamed": "Remove this person from group?",
				"message": "They will be removed from “{{group}}” only. Their person profile is not deleted.",
				"messageUnnamed": "They will be removed from this group only. Their person profile is not deleted.",
				"failed": "Could not remove member."
			},
			addMember: {
				"choose": "Choose a person from the search list.",
				"failed": "Could not add member."
			},
			chips: {
				"empty": "No groups yet.",
				"remove": "Remove {{name}}",
				"pickOrType": "Search and pick a group, or type a new group name to create."
			}
		},
		"./locales/en/personMerge.json": {
			title: "Merge into another person",
			intro: "Merge {{person}} into another person. Their credits, groups and names move there, and this person goes away. Links to them open the person you keep.",
			thisPerson: "this person",
			keep: "Person to keep",
			search: "Search people…",
			listFailed: "The list of people could not be loaded.",
			loadFailed: "Could not load the list of people.",
			tryAgain: "Try again",
			reading: "Reading what the merge would change…",
			goesAway: "Goes away",
			kept: "Kept",
			aliases: "Aliases: {{aliases}}",
			roles: "Roles: {{roles}}",
			merging: "Merging…",
			merge: "Merge",
			noName: "(no name)",
			quoted: "“{{value}}”",
			offlineCopy: "This browser could not prepare its offline copy for the merge. Nothing was merged. Try again.",
			field: {
				"firstName": "first name",
				"lastName": "last name",
				"about": "biography",
				"imageUrl": "image",
				"birthDate": "birth date",
				"deathDate": "death date",
				"linkWikipedia": "Wikipedia link",
				"linkStanford": "Stanford Encyclopedia link",
				"linkIep": "IEP link",
				"linksOther": "other links"
			},
			summary: {
				"credits_one": "Credits on {{count}} file change.",
				"credits_other": "Credits on {{count}} files change.",
				"moved_one": "{{count}} credit moves to {{target}}.",
				"moved_other": "{{count}} credits move to {{target}}.",
				"shared_one": "{{count}} credit is already held by {{target}}, so the duplicate is removed.",
				"shared_other": "{{count}} credits are already held by {{target}}, so the duplicates are removed.",
				"groups": "Groups added: {{groups}}.",
				"aliases": "Aliases added: {{aliases}}.",
				"filled": "{{target}} has no {{field}}, so it takes {{value}}.",
				"dropped": "{{target}} keeps its {{field}} {{kept}}; {{value}} is dropped.",
				"drafts_one": "{{count}} Processing draft credits {{target}} instead.",
				"drafts_other": "{{count}} Processing drafts credit {{target}} instead.",
				"links": "Links to {{source}} will open {{target}}."
			},
			refusal: {
				"samePerson": "A person cannot be merged into themselves.",
				"notFound": "That person no longer exists.",
				"merged": "That person was already merged into another one.",
				"planChanged": "These people changed since this preview. Review the new preview, then merge again.",
				"linkNoteTooLong": "A Research Project link would get a note that is too long. Shorten one of the two notes, then merge again.",
				"closed": "This merge was stopped before it ran. Nothing was merged. Try again.",
				"failed": "PRKS could not complete the merge. Check your connection and try again."
			},
			openProject: "Open the Research Project"
		},
		"./locales/en/playlists.json": {
			index: {
				"unavailable": "Playlists not available offline",
				"title": "Playlists",
				"new": "New playlist",
				"sub": "Open playlist row to view or edit ordered items.",
				"empty": "No playlists yet.",
				"itemCount_one": "{{count}} item",
				"itemCount_other": "{{count}} items",
				"fallbackTitle": "Playlist",
				"uiUnavailable": "Playlist UI unavailable."
			},
			detail: {
				"unavailable": "Playlist not available offline",
				"notFound": "Playlist not found",
				"all": "All playlists",
				"delete": "Delete playlist",
				"editHint": "Reorder, rename, or remove items. Open Details → Done when finished.",
				"edit": "Edit playlist",
				"description": "Description",
				"originalUrl": "Original playlist URL",
				"urlPlaceholder": "https://...",
				"addVideo": "Add video",
				"addHint": "Search for a video and click Add.",
				"search": "Search videos…",
				"searchLabel": "Search videos to add",
				"videosUnavailable": "Videos are not available right now.",
				"noVideos": "No videos found",
				"add": "Add",
				"added": "Added.",
				"videoTitle": "Video title",
				"reordering": "Reordering…",
				"moveUp": "Move up",
				"moveDown": "Move down",
				"renaming": "Renaming…",
				"saveTitle": "Save title",
				"cancelRename": "Cancel rename",
				"renameTitle": "Rename title",
				"removeItem": "Remove from playlist",
				"empty": "No items yet. Use Details → Edit to add videos.",
				"titleRequired": "Title is required."
			},
			error: {
				"save": "Could not save this playlist.",
				"notSaved": "Playlist changes not saved",
				"reorder": "Could not reorder playlist.",
				"remove": "Could not remove item.",
				"add": "Could not add.",
				"rename": "Could not rename video.",
				"renameUnavailable": "This video’s title cannot be renamed right now. Open it once while connected to PRKS so its details are prepared.",
				"titleTooLong": "Title too long",
				"renameUnavailableTitle": "Rename unavailable"
			},
			leave: {
				"title": "Discard playlist changes?",
				"message": "Your unsaved Playlist changes will be discarded."
			},
			"delete": {
				"thisPlaylist": "this playlist",
				"withItems_one": "Delete “{{title}}”? The {{count}} video in it will stay in your library; only the playlist is removed.",
				"withItems_other": "Delete “{{title}}”? The {{count}} videos in it will stay in your library; only the playlist is removed.",
				"empty": "Delete “{{title}}”? This removes the playlist from your library.",
				"title": "Delete playlist?",
				"confirm": "Delete playlist",
				"failed": "Could not delete this playlist."
			},
			attach: {
				"current": "Current: {{title}}",
				"none": "Not in a playlist.",
				"hint": "Group this video into a course playlist.",
				"searchPlaceholder": "Search playlists…",
				"search": "Search playlists",
				"set": "Set playlist",
				"new": "New…",
				"position": "Item {{index}} of {{total}}",
				"prev": "Prev",
				"next": "Next",
				"noResults": "No playlists found",
				"setDone": "Playlist set.",
				"setFailed": "Could not set playlist.",
				"removed": "Removed from playlist.",
				"removeFailed": "Could not remove."
			}
		},
		"./locales/en/positions.json": {
			index: {
				"unavailable": "Positions not available offline",
				"title": "Positions",
				"new": "New Position",
				"search": "Search positions…",
				"empty": "No Positions yet.",
				"noMatch": "No Positions match “{{query}}”."
			},
			detail: {
				"unavailable": "Position not available offline",
				"notFound": "Position not found.",
				"back": "Back to Positions",
				"description": "Description",
				"noDescription": "No description yet.",
				"arguments": "Arguments & Stances",
				"targeting_one": "{{count}} targeting Argument/Stance",
				"targeting_other": "{{count}} targeting Arguments/Stances",
				"noArguments": "No Arguments or Stances target this Position yet."
			},
			dialog: {
				"couldNotCreate": "Could not create Position",
				"couldNotCreateFallback": "Could not create Position."
			}
		},
		"./locales/en/processing.json": {
			citation: {
				"title": "Citation files",
				"reading": "Reading…",
				"choose": "Import {{bib}} or {{ris}}",
				"pickerLabel": "Choose a BibTeX or RIS file to import",
				"help": "Each entry becomes a Work with no PDF, in Uncategorized. You see every entry first and choose which to import.",
				"imported": "Imported {{work}}.",
				"aWork": "a Work",
				"entriesIn": "Entries in {{file}}",
				"failureEntry": "Entry {{number}}, line {{line}}: {{message}}",
				"failureEntryKey": "Entry {{number}} ({{key}}), line {{line}}: {{message}}",
				"failureLine": "Line {{line}}: {{message}}",
				"chooseAll": "Choose all that can be imported",
				"duplicate": "Already in this Library (same {{identifier}}): {{work}}",
				"sameAsEntry": "Same DOI or ISBN as entry {{number}}.",
				"nowInLibrary": "Now in this Library: {{work}}",
				"sameIdentifierWork": "a Work with the same DOI or ISBN",
				"notImported": "Not imported: {{fields}}",
				"importing": "Importing…",
				"retry": "Try the import again",
				"import_one": "Import {{count}} entry",
				"import_other": "Import {{count}} entries",
				"discard": "Discard",
				"summary_one": "{{file}}: {{count}} entry.",
				"summary_other": "{{file}}: {{count}} entries.",
				"summaryFailed_one": "{{file}}: {{count}} entry, {{failed}} not readable.",
				"summaryFailed_other": "{{file}}: {{count}} entries, {{failed}} not readable.",
				"notUtf8": "{{file}} is not UTF-8 text. Save it as UTF-8 and choose it again. Nothing was imported.",
				"noEntries": "{{file}} holds no entries.",
				"needsConnection": "Reading the file needs a connection to PRKS. Nothing was imported.",
				"refused": "PRKS refused the import. Nothing was imported.",
				"unconfirmed": "PRKS did not confirm the import. Try again: PRKS imports these entries only once."
			},
			card: {
				"select": "Select {{file}} for import",
				"meta": "{{size}} · uploaded {{date}}",
				"titlePlaceholder": "Library title",
				"author": "Author",
				"type": "Type",
				"notSet": "Not set",
				"folder": "Folder",
				"noFolder": "No folder",
				"unknownFolder": "(Unknown folder)",
				"saveDraft": "Save draft",
				"preview": "Preview",
				"hidePreview": "Hide preview",
				"saving": "Saving…",
				"unsaved": "Unsaved changes. Save the draft before importing.",
				"saved": "Draft saved.",
				"previewOf": "Preview of {{file}}",
				"viewerMissing": "The PDF viewer is not available.",
				"previewFailed": "The preview could not be opened."
			},
			queue: {
				"title": "Files for Processing",
				"upload": "Upload PDFs",
				"pickerLabel": "Choose PDFs to upload",
				"drop": "Drop PDFs here, or use Upload PDFs. Items wait here, outside search and the graph, until you import them.",
				"uploadingFile": "Uploading {{file}}",
				"sameFileAs": "Same file as",
				"aWork": "a Work",
				"mergeInto": "Merge the imported file into {{work}}",
				"thisWork": "this Work",
				"mergeIntoButton": "Merge into…",
				"andMore": "and more",
				"imported": "Imported {{work}}.",
				"theWork": "the Work",
				"selectAll": "Select all shown",
				"importSelected": "Import selected ({{count}})",
				"unsavedSelected": "Save the selected drafts before importing them.",
				"empty": "No PDF files waiting for processing.",
				"onlyPdf": "Only PDF files can be uploaded.",
				"added": "Added to the queue.",
				"alreadyQueued": "Already in the queue.",
				"loadFailed": "Could not load the Processing queue.",
				"uploadFailed": "Upload failed.",
				"saveFailed": "Save failed.",
				"importFailed": "Import failed.",
				"removeFailed": "Could not remove the item.",
				"leaveTitle": "Discard draft changes?",
				"leaveMessage": "Your unsaved Processing draft changes will be discarded.",
				"untitledFolder": "(Untitled folder)"
			}
		},
		"./locales/en/progress.json": {
			files_one: "{{count}} file",
			files_other: "{{count}} files",
			pageTitle: "Files · {{status}}",
			empty: "No files with this progress status yet."
		},
		"./locales/en/projects.json": {
			index: {
				"title": "Research Projects",
				"new": "New Project",
				"create": "Create",
				"titlePrompt": "Project title",
				"search": "Search projects…",
				"empty": "No Research Projects yet.",
				"emptyHint": "A Project gathers your questions, open problems and the records that bear on them.",
				"noMatch": "No Research Projects match “{{query}}”.",
				"loading": "Loading Research Projects…",
				"tryAgain": "Try again",
				"questions_one": "{{count}} question",
				"questions_other": "{{count}} questions",
				"openQuestions_one": "{{count}} open",
				"openQuestions_other": "{{count}} open",
				"openProblems_one": "{{count}} open problem",
				"openProblems_other": "{{count}} open problems",
				"links_one": "{{count}} linked record",
				"links_other": "{{count}} linked records"
			},
			state: {
				"active": "Active",
				"paused": "Paused",
				"completed": "Completed",
				"archived": "Archived"
			},
			questionState: {
				"open": "Open",
				"partlyAnswered": "Partly answered",
				"resolved": "Resolved",
				"deferred": "Deferred"
			},
			questionKind: {
				"question": "Question",
				"openProblem": "Open problem"
			},
			role: {
				"related": "Related",
				"supports": "Supports",
				"contrary": "Contrary",
				"answer": "Answer"
			},
			target: {
				"work": "Work",
				"person": "Person",
				"concept": "Concept",
				"position": "Position",
				"argument": "Argument",
				"question": "Question",
				"passage": "Passage"
			},
			detail: {
				"kicker": "Research Project",
				"notFound": "Research Project not found.",
				"back": "Back to Research Projects",
				"loading": "Loading Research Project…",
				"loadError": "Could not load this Research Project.",
				"refreshError": "Could not refresh this Research Project. The page shows the last copy read.",
				"overview": "Overview",
				"purpose": "Purpose",
				"scope": "Scope",
				"description": "Description",
				"state": "State",
				"title": "Title",
				"noPurpose": "No purpose yet.",
				"scopeHelp": "Optional. What the Project covers and leaves out.",
				"questions": "Questions",
				"addQuestion": "Add question",
				"noQuestions": "No questions yet.",
				"openProblems": "Open problems",
				"addOpenProblem": "Add open problem",
				"noOpenProblems": "No open problems yet.",
				"openProblemHelp": "An open problem is your own claim about a gap. Evidence records stay as they are; your reading of each one goes in its note.",
				"links": "Linked records",
				"noLinks": "No records linked to the Project yet.",
				"deleteProject": "Delete Project",
				"deleteConfirm": {
					"title": "Delete this Research Project?",
					"message": "This deletes the Project, its questions and its links. The linked records stay."
				}
			},
			question: {
				"statementPrompt": "Question",
				"openProblemPrompt": "Open problem",
				"subquestionPrompt": "Subquestion",
				"addSubquestion": "Add subquestion",
				"statement": "Statement",
				"claim": "Your claim",
				"notes": "Notes",
				"resolution": "Resolution",
				"resolutionHelp": "Your answer so far, in your own words.",
				"state": "State",
				"moveUp": "Move up",
				"moveDown": "Move down",
				"supporting": "Supporting",
				"contrary": "Contrary",
				"answers": "Answers",
				"related": "Related",
				"noEvidence": "No evidence linked yet.",
				"deleteConfirm": {
					"title": "Delete this question?",
					"message": "This deletes the question, its subquestions and their links. The linked records stay."
				},
				"kind": "Kind"
			},
			link: {
				"note": "Your note",
				"noteHelp": "Your interpretation. The linked record does not change.",
				"locator": "Locator",
				"locatorHelp": "Page, section or other place in the Work.",
				"role": "Role",
				"remove": "Remove link",
				"inProject": "in {{project}}",
				"pickSupporting": "Add supporting evidence",
				"pickContrary": "Add contrary evidence",
				"pickAnswer": "Add an answer",
				"pickRelated": "Link a record",
				"pickPassage": "Link {{work}} or one of its Passages",
				"wholeWork": "The whole Work",
				"addSupporting": "Add supporting",
				"addContrary": "Add contrary",
				"linkRecord": "Link record"
			},
			addPassage: { "pick": "Add the Passage to a Research Project" },
			edit: {
				"savedElsewhere": "Saved in another place: {{value}}",
				"clearedElsewhere": "Cleared in another place.",
				"textRequired": "Type some text. Spaces only are not enough."
			},
			error: {
				"create": "Could not create the Research Project.",
				"save": "Could not save the change.",
				"delete": "Could not delete.",
				"load": "Could not load Research Projects.",
				"refresh": "Could not refresh Research Projects. The list shows the last copy read.",
				"unavailable": "This device has no copy, and PRKS did not answer."
			},
			references: { "title": "In Research Projects" },
			leave: {
				"title": "Discard Research Project changes?",
				"message": "Your unsaved changes to this Research Project will be discarded."
			},
			stranded: {
				"title": "Unsaved changes to removed items",
				"linkTitle": "Link to {{record}}",
				"projectTitle": "Overview of {{project}}",
				"linkGone": "This link was removed or merged into another link in another place. Your unsaved text is below. Copy it before you discard it.",
				"questionGone": "This question was deleted in another place. Your unsaved text is below. Copy it before you discard it.",
				"projectGone": "This Research Project was deleted in another place. Your unsaved text is below. Copy it before you discard it.",
				"copy": "Copy text",
				"discard": "Discard",
				"discardConfirm": {
					"title": "Discard this unsaved text?",
					"message": "The text is not saved in any other place."
				}
			},
			recovered: {
				"title": "Unsaved text from an earlier session",
				"note": "You typed this text and did not save it. Continue editing to put it back in its form.",
				"noEditor": "You typed this text and did not save it. Its item is not on this page or its form is open. Copy the text before you discard it.",
				"earlierLibrary": "You typed this text before the Library was restored. Copy the text before you discard it.",
				"cleared": "No text",
				"tailMissing": "Your last edit is not in this text. PRKS could not keep it. Copy the text before you discard it.",
				"resume": "Continue editing"
			},
			refused: {
				"title": "Changes PRKS did not save",
				"unexplained": "PRKS refused this change.",
				"apply": "Apply my change"
			}
		},
		"./locales/en/publishers.json": {
			title: "Publishers",
			intro: "Canonical names and alternate spellings for search. Files still store whatever publisher string each book has; search matches a substring on that field, or treats exact matches as the same publisher when you define aliases (e.g. “OUP” and “Oxford University Press”). Click row to view files; use {{aliases}} to edit variants.",
			newLabel: "New canonical publisher",
			newPlaceholder: "e.g. Oxford University Press",
			newName: "New canonical publisher name",
			add: "Add",
			loading: "Loading publishers…",
			tryAgain: "Try again",
			empty: "No publisher groups yet. Add a canonical name below, then add alternate spellings that appear on your files (⋯).",
			viewFiles: "View files for publisher {{name}}",
			aliasTitle: "Publisher aliases",
			aliasHelp: "Alternate spellings that appear on some books. Search for any of these (or the canonical name) includes files whose publisher field exactly matches any label in this group (case-insensitive), or contains your search as a substring.",
			deletePublisher: "Delete publisher",
			files_one: "{{count}} file",
			files_other: "{{count}} files",
			aliasCount_one: "{{count}} alias",
			aliasCount_other: "{{count}} aliases",
			stats: "{{files}} · {{aliases}}",
			deleteConfirm: {
				"title": "Delete publisher “{{name}}”?",
				"message": "Works are not changed. Alternate spellings (aliases) for this publisher group will be removed."
			},
			error: {
				"create": "Could not add publisher.",
				"delete": "Could not delete publisher.",
				"offline": "Publishers require a connection to PRKS.",
				"load": "Could not load publishers.",
				"refresh": "Could not refresh publishers."
			}
		},
		"./locales/en/recent.json": {
			lastOpened: "Last opened: {{when}}",
			lastOpenedUnknown: "Last opened: Unknown",
			title: "Recently Opened",
			empty: "No recently opened documents found."
		},
		"./locales/en/routes.json": {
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
		},
		"./locales/en/savedViews.json": {
			title: "Saved Views",
			one: "Saved View",
			openAsSearch: "Open as Search",
			deleteView: "Delete Saved View",
			loadFailed: "Could not load Saved View.",
			back: "Back to Saved Views",
			notFound: "Saved View not found.",
			loading: "Loading Saved Views…",
			tryAgain: "Try again",
			open: "Open",
			opening: "Opening…",
			searchOrJump: "Search or jump",
			empty: "No Saved Views yet.",
			emptyHint: "Run a search and choose “Save View” to keep it here.",
			deleteConfirm: {
				"title": "Delete Saved View?",
				"message": "Deleting this Saved View will not delete any files."
			},
			form: {
				"name": "Name",
				"namePlaceholder": "e.g. Adorno — culture industry",
				"mode": "Search mode",
				"modeAll": "All",
				"modeAdvanced": "Advanced",
				"modeTag": "Tag",
				"tag": "Tag",
				"author": "Author",
				"publisher": "Publisher",
				"allFields": "All fields",
				"keywords": "Keywords",
				"editTitle": "Edit Saved View",
				"createTitle": "Save View",
				"editHelper": "Rename this view or change the saved search.",
				"createHelper": "Name this search to open it later from Saved Views.",
				"saveChanges": "Save changes",
				"save": "Save View",
				"cannotSave": "Cannot save view"
			},
			error: {
				"offline": "Saved Views require a connection to PRKS.",
				"create": "Could not save view.",
				"update": "Could not update Saved View.",
				"changedElsewhere": "This Saved View changed in another tab or on another device after you started editing. Save again to replace it with your version, or Cancel to keep the other one.",
				"edit": "Could not open Saved View.",
				"delete": "Could not delete Saved View.",
				"load": "Could not load Saved Views.",
				"refresh": "Could not refresh Saved Views.",
				"nameRequired": "Name is required."
			}
		},
		"./locales/en/search.json": {
			saveView: "Save View",
			all: "All",
			allPlaceholder: "Title, notes, people, publisher…",
			allLabel: "Search all fields",
			keywords: "Keywords",
			keywordsPlaceholder: "Title, notes, abstract, numbers…",
			keywordsLabel: "Search keywords",
			author: "Author",
			authorPlaceholder: "Name in metadata or linked person…",
			authorLabel: "Search by author",
			publisher: "Publisher",
			publisherPlaceholder: "Publisher field; alternate names from Publishers page…",
			publisherLabel: "Search by publisher",
			search: "Search",
			result_one: "result",
			result_other: "results",
			noResults: "No results found matching your query.",
			noTaggedFiles: "No files have this tag yet.",
			title: {
				"tag": "Files tagged “{{tag}}”",
				"queryAuthorPublisher": "Search: “{{q}}” · author “{{author}}” · publisher “{{publisher}}”",
				"authorPublisher": "Author “{{author}}” · publisher “{{publisher}}”",
				"queryPublisher": "Search: “{{q}}” · publisher “{{publisher}}”",
				"publisher": "Files with publisher matching “{{publisher}}”",
				"queryAuthor": "Search: “{{q}}” · author “{{author}}”",
				"author": "Files with author matching “{{author}}”",
				"query": "Search results for “{{q}}”"
			},
			summary: {
				"all": "All: {{q}}",
				"tag": "Tag: {{tag}}",
				"author": "Author: {{author}}",
				"publisher": "Publisher: {{publisher}}",
				"keywords": "Keywords: {{q}}",
				"separator": " · "
			},
			unsavable: "This search combination cannot be saved as a view."
		},
		"./locales/en/settings.json": {
			language: {
				"legend": "Language",
				"label": "Display language",
				"systemDefault": "System default ({{language}})",
				"help": "Dates and numbers follow the chosen language, in this browser's region for it. With System default and no translation for this browser's languages, they follow this browser's first language. Your library content is never translated."
			},
			backup: {
				"phase": {
					"snapshot": "Snapshotting database…",
					"archiving": "Packing files…",
					"archivingFiles": "Packing files… {{done}} of {{total}} files.",
					"verifying": "Verifying backup…",
					"verifyingFiles": "Verifying backup… {{done}} of {{total}} files.",
					"ready": "Download starting…",
					"cancelled": "Backup cancelled.",
					"failed": "Backup could not be created.",
					"preparing": "Preparing backup…"
				},
				"summary": {
					"created": "Created",
					"works": "Works",
					"pdfs": "PDFs",
					"persons": "Persons",
					"annotations": "Annotations"
				},
				"title": "Backup",
				"noFile": "No file selected",
				"unavailable": "Backup API unavailable.",
				"createHeading": "Create backup",
				"createHint": "Create a verified backup of your PRKS library. Includes database, PDFs and managed person files. Search index and thumbnails are rebuilt automatically.",
				"download": "Download backup",
				"stop": "Stop backup",
				"restoreHeading": "Restore backup",
				"restoreHint": "Choose a PRKS backup and verify it before restoring. Before restoring, download a backup of the current library if you may want to return to it.",
				"fileLabel": "PRKS backup file",
				"choose": "Choose backup…",
				"verify": "Verify backup",
				"chooseFirst": "Choose a backup file first.",
				"verifying": "Uploading backup… Verifying backup…",
				"verified": "Backup verified",
				"verifiedWithWarnings": "Backup verified. {{warnings}}",
				"notVerified": "Backup could not be verified. Current PRKS data was not changed.",
				"restoring": "Restoring library… Rebuilding search index…",
				"restored": "Restore complete — reloading…",
				"restoreFailed": "Restore failed. Current PRKS data was not changed.",
				"summaryRow": "{{label}}: {{value}}"
			},
			maintenance: {
				"textIndex": {
					"done_one": "Done. {{count}} PDF checked.",
					"done_other": "Done. {{count}} PDFs checked.",
					"doneWithParts_one": "Done. {{count}} PDF checked: {{parts}}.",
					"doneWithParts_other": "Done. {{count}} PDFs checked: {{parts}}.",
					"rebuilt": "{{count}} rebuilt",
					"current": "{{count}} already current",
					"empty": "{{count}} contained no text",
					"failed": "{{count}} failed",
					"orphans_one": "{{count}} stale index entry was removed.",
					"orphans_other": "{{count}} stale index entries were removed.",
					"heading": "PDF text index",
					"hint": "PDF text search is maintained automatically. Use a full rebuild if PDF search results seem incomplete or stale.",
					"busy": "Rebuilding…",
					"action": "Rebuild PDF text index",
					"unavailable": "PDF rebuild API unavailable.",
					"error": "Could not rebuild PDF text index."
				},
				"title": "Maintenance",
				"intro": "These tools are normally unnecessary. Use them when troubleshooting search or optimizing existing PDFs.",
				"linearize": {
					"heading": "PDF linearization",
					"hint": "Optimize existing library PDFs for progressive loading. Only non-linearized PDFs are processed.",
					"busy": "Linearizing…",
					"action": "Linearize existing PDFs",
					"unavailable": "PDF linearization API unavailable.",
					"error": "Could not linearize existing PDFs.",
					"done": "Done. Processed {{processed}}, linearized {{changed}}, already linearized {{already}}, skipped {{skipped}}, failed {{failed}}."
				}
			},
			"export": {
				"bibtexSummary": "{{on}} of {{total}} fields included",
				"title": "Export",
				"style": {
					"heading": "Citation style",
					"label": "Default citation style",
					"imported": "Imported",
					"hint": "Used when you copy a formatted citation or bibliography. A file can use its own style instead (Edit metadata).",
					"saveFailed": "The citation style could not be saved. Try again when PRKS is reachable."
				},
				"bibtex": {
					"heading": "BibTeX / BibLaTeX export",
					"hint": "When a toggle is on, that field is included when you copy BibTeX. Turn off to keep data in the app but omit it from export.",
					"fields": "Fields to include in BibTeX export",
					"saveFailed": "The BibTeX export settings could not be saved. Try again when PRKS is reachable.",
					"readFailed": "The BibTeX export settings could not be read. Reopen Settings when PRKS is reachable.",
					"reset": "Restore export defaults"
				},
				"lookup": {
					"heading": "Metadata lookup",
					"hint": "Look up DOI and Look up ISBN in the metadata editor and on a Processing card ask one public service, once per click. The request goes from the PRKS server, not your browser, and sends only the identifier. PRKS never looks anything up on its own.",
					"doi": "DOI: {{name}} ({{host}})",
					"isbn": "ISBN: {{name}} ({{host}})"
				},
				"imported": {
					"hint": "Add a style PRKS does not ship from its .csl file. Find one in the {{repository}}, or make or adjust one in the {{editor}}. Dependent styles, which only point to another style, cannot be imported: import the style they name.",
					"repository": "Zotero Style Repository",
					"editor": "CSL visual editor",
					"list": "Imported citation styles",
					"delete": "Delete",
					"deleteNamed": "Delete {{name}}",
					"deleting": "Deleting…",
					"fileLabel": "Citation style file",
					"import": "Import .csl style…",
					"importing": "Importing…",
					"unreachable": "PRKS could not be reached. Try again when it is.",
					"listFailed": "The imported styles could not be listed. Try again when PRKS is reachable.",
					"tooLarge": "The style file is larger than 1 MB.",
					"notUtf8": "The style file is not UTF-8 text. Save it as UTF-8 and import it again.",
					"done": "Imported “{{title}}”. Choose it above to use it.",
					"confirmTitle": "Delete citation style?",
					"confirmMessage": "“{{title}}” is removed from this library. Files that use it, and the library default if it is this style, are cited in the default style instead.",
					"confirmLabel": "Delete style"
				}
			},
			storage: {
				"source": {
					"cli": "Set on the command line",
					"env": "Set by the environment",
					"configFile": "Set in the bootstrap file",
					"default": "Default location",
					"host": "Set on the host"
				},
				"network": {
					"local": "Local disk",
					"network": "Network filesystem",
					"uncertain": "FUSE filesystem; PRKS cannot tell whether it is local",
					"unknown": "Not known on this platform"
				},
				"normalization": {
					"preserved": "Kept as written",
					"insensitive": "Kept as written; either Unicode form finds a file",
					"normalized": "Rewritten by the filesystem"
				},
				"notMeasured": "Not measured",
				"databasePort": "port {{port}}",
				"row": {
					"referenced": "Files the Library names",
					"missing": "Missing from the folder",
					"pendingCleanup": "Waiting for cleanup",
					"orphans": "Unused files waiting for cleanup",
					"held": "Kept by a restore",
					"fileCounts": "File counts",
					"couldNotRead": "Could not be read",
					"storageId": "Storage ID",
					"markerUnreadable": "Marker unreadable",
					"layoutVersion": "Layout version",
					"unknown": "Unknown",
					"storageMove": "Storage move",
					"none": "None",
					"filesystem": "Filesystem",
					"disk": "Disk",
					"caseNames": "Upper and lower case names",
					"differentFiles": "Different files",
					"sameFile": "Same file",
					"unicodeNames": "Unicode names",
					"directorySync": "Directory sync",
					"supported": "Supported",
					"notSupported": "Not supported"
				},
				"title": "Storage",
				"heading": "Library storage",
				"intro": "A Library has two halves: its files, in a folder on the computer that runs PRKS, and its database. The two are paired, so the folder cannot be changed in the browser or while PRKS runs.",
				"loading": "Loading the storage status…",
				"libraryFiles": "Library files",
				"configuredAs": "Configured as {{path}}",
				"libraryDatabase": "Library database",
				"managedByDeployment": "Managed by your deployment",
				"missingFiles_one": "{{count}} file the Library names is missing from the folder. Restore them from a backup.",
				"missingFiles_other": "{{count}} files the Library names are missing from the folder. Restore them from a backup.",
				"networkWarning": "This folder is on a network filesystem, where PRKS's file locks are not reliable. Move the Library to a local disk.",
				"tryAgain": "Try again",
				"checkAgain": "Check again",
				"filesHeading": "Files",
				"folderHeading": "Folder",
				"moveHint": "To keep the Library in another folder, set up a new installation that uses it and restore a Library backup into it.",
				"freeUnknown": "Free space unknown",
				"free": "{{free}} free",
				"freeOfTotal": "{{free}} free of {{total}}",
				"database": "PostgreSQL",
				"databaseAt": "PostgreSQL · {{where}}",
				"ownerOnly": "Only the Library owner can see where the Library is stored.",
				"loadFailed": "Could not load the storage status."
			},
			reading: {
				"title": "Reading & layout",
				"storedHere": "Stored on this device.",
				"forceMobile": "Force mobile layout",
				"forceMobileHint": "Drawer navigation and details overlay, even on wide screens.",
				"notesBeside": "Research notes beside PDF when narrow",
				"notesBesideHint": "On narrow stacked containers, notes expand as a drawer by default. Enable this to keep a side-by-side sidecar instead (also applies with {{setting}}). Split-view tiles always use a drawer.",
				"rememberPage": "Remember PDF page per file",
				"rememberPageHint": "Last viewed page per file is kept in this browser."
			},
			category: {
				"general": "General",
				"reading": "Reading & layout",
				"export": "Export",
				"backup": "Backup",
				"storage": "Storage",
				"maintenance": "Maintenance",
				"diagnostics": "Diagnostics",
				"deployment": "Deployment"
			},
			restore: {
				"dialogTitle": "Replace library?",
				"replaces": "Restoring will replace the current PRKS library with the contents of this backup.",
				"backupFirst": "Before restoring, download a backup of the current library if you may want to return to it.",
				"typeToConfirm": "Type {{word}} to confirm",
				"submit": "Restore this backup"
			},
			scope: {
				"thisDevice": "This device",
				"libraryWide": "Library-wide",
				"installation": "Whole installation"
			},
			general: {
				"title": "General",
				"appearance": "Appearance",
				"chooseTheme": "Choose app theme",
				"theme": {
					"system": "System",
					"systemTitle": "System default",
					"systemAria": "System default theme",
					"light": "Light",
					"lightTitle": "Light theme",
					"dark": "Dark",
					"darkTitle": "Dark theme"
				},
				"author": {
					"heading": "Annotation author",
					"label": "Name shown on new PDF annotations",
					"hint": "Leave empty to use “You”. Stored with your library so every device using this PRKS server sees the same name. Applies to viewers opened after you change this."
				},
				"help": {
					"heading": "Help",
					"hints": "Show help hints (? buttons)"
				}
			},
			diagnostics: {
				"title": "Diagnostics",
				"offline": {
					"confirmTitle": "Clear offline cache?",
					"confirmMessage": "This removes pages and PDFs cached on this device for offline use. It never changes anything stored on the PRKS server.",
					"clear": "Clear offline cache",
					"confirmFallback": "Clear offline cache stored on this device?",
					"cleared": "Offline cache cleared.",
					"clearFailed": "Could not clear offline cache.",
					"heading": "Offline cache",
					"hint": "Read-only convenience copies of previously opened files and PDFs, kept on this device only. PRKS's own database and files are never affected by anything here.",
					"loading": "Loading offline cache status…",
					"refresh": "Refresh",
					"clearing": "Clearing…"
				},
				"perf": {
					"heading": "Performance diagnostics",
					"hint": "Runtime-only measurements from this PRKS process. No research content, search terms or file names are recorded. Measurements reset when PRKS restarts."
				},
				"recovery": {
					"heading": "Editor recovery drafts",
					"hint": "Unsaved Research Notes and Reminders text this browser kept in case a tab closed or crashed. These are recovery copies, not changes waiting to sync, and nothing here changes the server. Clearing the offline cache keeps them; clearing this browser's site data removes them."
				},
				"about": {
					"heading": "About PRKS",
					"copyright": "Copyright © 2026 Nikola Perović and other PRKS contributors. Each author retains copyright in their contributions; third-party works retain their respective copyrights.",
					"license": "PRKS-authored code and documentation are free software licensed under the GNU Affero General Public License v3.0 only (AGPL-3.0-only). You may copy, modify, and redistribute that covered material under its terms. Third-party components retain their own licenses; no warranty is provided.",
					"source": "Upstream source code",
					"licenseText": "License text",
					"thirdParty": "Third-party notices"
				}
			},
			deployment: {
				"title": "Deployment",
				"heading": "How this PRKS runs",
				"hint": "Whoever runs PRKS sets these on the computer or container that runs it: in its environment, the Compose {{envFile}} file or a secret file. PRKS reads them once at start, so a change needs a restart, and nothing here can be changed in the browser. Secrets and paths on that computer show only that they are set.",
				"checkHint": "To check a change before restarting, run {{command}} there.",
				"loading": "Loading deployment settings…",
				"allDefault": "Every setting has its default.",
				"someSet_one": "{{count}} of {{total}} settings is set; the rest have their defaults.",
				"someSet_other": "{{count}} of {{total}} settings are set; the rest have their defaults.",
				"source": {
					"default": "Default",
					"environment": "Set",
					"other": "Set by {{source}}"
				},
				"tryAgain": "Try again",
				"apiHeading": "API reference",
				"apiHint": "Every PRKS HTTP route, with its parameters, request bodies and replies. Only the Library owner can open it.",
				"apiLink": "Open the API reference",
				"ownerOnly": "Only the Library owner can see how this PRKS is deployed.",
				"loadFailed": "Could not load deployment settings."
			},
			categories: "Settings categories",
			offlineCache: {
				"unavailable": "Offline cache is unavailable in this browser. PRKS still works normally online.",
				"summary": "Cached items: {{items}}. Cached PDFs: {{pdfs}}. Approx. PRKS browser storage on this device: {{storage}}.",
				"unsynchronized": "Unsynchronized changes: {{total}} (waiting: {{pending}}, syncing: {{syncing}}, conflicts: {{conflicts}}). Clearing the cache preserves these changes.",
				"dropped": "Open events dropped this session: {{count}}.",
				"loadFailed": "Could not load offline cache status."
			}
		},
		"./locales/en/setup.json": {
			checking: "Checking this PRKS…",
			unreachableTitle: "PRKS did not answer",
			unreachableBody: "Check that PRKS is running and that its database is reachable, then try again.",
			tryAgain: "Try again",
			restartTitle: "Restart PRKS",
			restartFolder: "PRKS will keep the Library's files in {{folder}} from its next start.",
			restartChosen: "A new folder for the Library's files was chosen.",
			restartNote: "Restart PRKS on the computer that runs it, then reload this page and finish setup. The same setup token still works.",
			reload: "Reload",
			openedTitle: "PRKS is set up",
			stuckTitle: "PRKS is set up, but has not opened yet",
			opening: "Opening your Library…",
			stuckBody: "PRKS did not start serving the Library. Check the server’s log, then open PRKS again.",
			open: "Open PRKS",
			step: "Step {{step}} of {{total}}",
			title: "Set up PRKS",
			lead: "This PRKS has no owner yet. Whoever runs it gives you a one-time setup token, so nobody else can claim it.",
			resumed: "An earlier setup did not finish. Enter a setup token to finish it; nothing is created twice.",
			token: "Setup token",
			tokenHelp: "On the computer that runs PRKS, run the command below and copy the token it prints. {{dataRoot}} is PRKS's data folder; PRKS prints the exact command while it waits for setup. A token works once and expires after 24 hours.",
			"continue": "Continue",
			folderSummary: "Use a different folder for the Library's files",
			optional: "Optional",
			folderNote: "PRKS keeps the Library's files in its default data folder unless you choose another one now. Use an empty or new folder on the computer that runs PRKS. After you choose, restart PRKS, then finish setup. Once setup is done, the folder can no longer be changed here.",
			folder: "Folder",
			checkingFolder: "Checking the folder…",
			useFolder: "Use this folder",
			accountTitle: "Owner and Library",
			accountLead: "You will own this PRKS and its first Library. You sign in with this login and password.",
			login: "Login",
			displayName: "Display name",
			displayNameHelp: "Optional. Defaults to the login.",
			password: "Password",
			passwordAgain: "Password again",
			libraryName: "Library name",
			libraryNameHelp: "Optional. Defaults to Library.",
			reviewTitle: "Review",
			library: "Library",
			reviewNote: "The database, where files are stored and the network address are set by whoever runs PRKS. They are not changed here.",
			backupNote: "Back up your Library once it has something in it: Settings → Backup → Download backup saves a backup file. PRKS does not make backups on its own.",
			settingUp: "Setting up…",
			finish: "Finish setup",
			error: {
				"enterToken": "Enter the setup token.",
				"notToken": "This is not a setup token. Copy the whole token the command printed.",
				"enterLogin": "Enter a login.",
				"enterPassword": "Enter a password.",
				"passwordsDiffer": "The two passwords differ.",
				"tokenInvalid": "This setup token is not valid. Use the latest token issued for this PRKS.",
				"tokenExpired": "This setup token has expired. Issue a new one and enter it here.",
				"retryIn_one": "Too many attempts. Try again in {{count}} second.",
				"retryIn_other": "Too many attempts. Try again in {{count}} seconds.",
				"retryLater": "Too many attempts. Try again later.",
				"busy": "Setup is already running from another tab or browser. Wait a moment, then try again.",
				"alreadyReady": "PRKS is already set up.",
				"origin": "PRKS refused this page’s address. Open PRKS at the address it was set up to serve.",
				"refused": "PRKS refused to set up with this data location. Check the server’s log.",
				"unreachable": "PRKS did not answer. Check that it is running and that its database is reachable, then try again.",
				"failed": "PRKS could not finish setup. Try again.",
				"folderRefused": "PRKS cannot use that folder.",
				"folderChosen": "A folder was already chosen. Restart PRKS, then reload this page.",
				"folderPath": "Enter the full path of a folder on the computer that runs PRKS.",
				"loginTooLong": "This login is too long.",
				"loginRefused": "This login cannot be used.",
				"displayNameTooLong": "This display name is too long.",
				"displayNameRefused": "This display name cannot be used.",
				"passwordTooLong": "This password is too long.",
				"passwordRefused": "This password cannot be used.",
				"libraryTooLong": "This Library name is too long.",
				"libraryRefused": "This Library name cannot be used."
			}
		},
		"./locales/en/shell.json": {
			documentTitle: "PRKS - Personal Research Knowledge System",
			setupTitle: "Set up PRKS",
			brand: {
				"tagline": "Personal Research",
				"taglineSecond": "Knowledge System",
				"home": "Home, Folder Library"
			},
			nav: {
				"library": "Library",
				"organize": "Organize",
				"folders": "Folders",
				"recent": "Recent",
				"savedViews": "Saved Views",
				"fileTypes": "File Types",
				"playlists": "Playlists",
				"projects": "Projects",
				"people": "People",
				"groups": "Groups",
				"research": "Research",
				"concepts": "Concepts",
				"positions": "Positions",
				"arguments": "Arguments & Stances",
				"graph": "Graph",
				"tags": "Tags",
				"publishers": "Publishers",
				"progress": "Progress",
				"processing": "Files for Processing",
				"processingCount_one": "{{count}} file for processing",
				"processingCount_other": "{{count}} files for processing",
				"showPeople": "Show People shortcuts",
				"hidePeople": "Hide People shortcuts",
				"expand": "Expand navigation",
				"collapse": "Collapse navigation",
				"settings": "Settings",
				"roleShortcut": {
					"author": "Authors",
					"editor": "Editors",
					"reviewer": "Reviewers",
					"translator": "Translators",
					"introduction": "Introduction writers",
					"foreword": "Foreword writers",
					"afterword": "Afterword writers"
				}
			},
			ribbon: {
				"openNavigation": "Open navigation",
				"menu": "Menu",
				"quickActions": "Quick actions",
				"searchOrJump": "Search or jump…",
				"searchOrJumpTitle": "Search or jump",
				"searchOrJumpLabel": "Search or jump {{shortcut}}",
				"newFile": "New File",
				"more": "More",
				"moreCreate": "More create actions",
				"offline": "Offline",
				"reconnecting": "Reconnecting…",
				"queuedChanges": "Queued changes",
				"openDiagnostics": "Open Settings → Diagnostics",
				"changesQueued_one": "{{count}} change queued",
				"changesQueued_other": "{{count}} changes queued",
				"changesNeedAttention_one": "{{count}} change needs attention",
				"changesNeedAttention_other": "{{count}} changes need attention",
				"openDetails": "Open details panel",
				"details": "Details",
				"paletteShortcutMac": "⌘ K",
				"paletteShortcut": "Ctrl K"
			},
			create: {
				"newFile": "New File",
				"newFolder": "New Folder",
				"newPerson": "New Person",
				"newGroup": "New Group",
				"newAuthor": "New Author",
				"linkPersonToWork": "Link Person to Work",
				"chooserTitle": "Create New Entity"
			},
			tabs: {
				"savedWorkspaces": "Saved workspaces",
				"overview": "Workspace overview",
				"moreTabs": "More tabs",
				"openSplit": "Open split view",
				"openSplitTitle": "Open a page beside the Main tab",
				"split": "Split",
				"newTab": "Open a new tab",
				"showSplit": "Show split",
				"showSplitView": "Show split view",
				"hideSplit": "Hide split",
				"hideSplitView": "Hide split view",
				"splitUnavailable": "Split unavailable at this width"
			},
			panel: {
				"closeDetails": "Close details",
				"details": "Details"
			},
			settingsTitle: "Settings",
			close: "Close",
			split: {
				"cannotSplit": "Cannot split",
				"paneLimit": "Pane limit",
				"openInSplit": "Open in split view"
			},
			offlineBanner: {
				"offline": "Offline",
				"cachedAt": "Offline · cached {{at}}"
			}
		},
		"./locales/en/sidebar.json": {
			separator: " · ",
			link: {
				"library": "Folder library",
				"allTags": "All tags",
				"allTypes": "All file types",
				"allPlaylists": "All playlists",
				"browseFolders": "Browse all folders",
				"peopleGroups": "People groups",
				"allPeople": "All people",
				"allGroups": "All groups",
				"backToPeople": "Back to all people",
				"browseTags": "Browse all tags",
				"browsePublishers": "Browse publishers"
			},
			library: {
				"title": "Folder library",
				"hint": "How to add a folder",
				"lede": "Organize files into folders. Open a folder to see its works, tags, and linked people.",
				"count_one": "{{count}} folder in the library.",
				"count_other": "{{count}} folders in the library."
			},
			types: {
				"title": "File types",
				"lede": "Open any type row to list matching files.",
				"typeCount_one": "{{count}} type in use.",
				"typeCount_other": "{{count}} types in use.",
				"fileCount_one": "{{count}} file grouped by type.",
				"fileCount_other": "{{count}} files grouped by type.",
				"detailLede": "Files classified as this BibTeX type.",
				"detailCount_one": "{{count}} file in this type.",
				"detailCount_other": "{{count}} files in this type."
			},
			playlists: {
				"title": "Playlists",
				"hint": "How to create a playlist",
				"lede": "Ordered collections of videos (courses, lecture series). Open a playlist to reorder items or add new videos.",
				"new": "New playlist"
			},
			playlist: {
				"fallback": "Playlist",
				"lede": "Edit the title, description, and videos in the playlist. Details stays a summary.",
				"count_one": "{{count}} item.",
				"count_other": "{{count}} items."
			},
			recent: {
				"title": "Recently opened",
				"lede": "Sorted by last opened. Status and document-type badges match the rest of the app.",
				"count_one": "{{count}} file with a recent open time.",
				"count_other": "{{count}} files with a recent open time."
			},
			people: {
				"title": "People",
				"hint": "How to add a person",
				"lede": "Authors, editors, and other roles linked to your files. Open someone to edit their profile and see linked works.",
				"filterAuthors": "Filter: Authors",
				"filterEditors": "Filter: Editors",
				"filterTranslators": "Filter: Translators",
				"filterForeword": "Filter: Foreword writers"
			},
			groups: {
				"hint": "How to add a group",
				"lede": "Hierarchical labels for people (e.g. Frankfurt School → Philosophy). Membership is many-to-many.",
				"count_one": "{{count}} group.",
				"count_other": "{{count}} groups."
			},
			group: {
				"fallback": "Group",
				"lede": "Members are in the main column; edit the group and open subgroups from the Details panel.",
				"members_one": "{{count}} member",
				"members_other": "{{count}} members",
				"subgroups_one": "{{count}} subgroup",
				"subgroups_other": "{{count}} subgroups",
				"counts": "{{counts}}."
			},
			role: {
				"fallback": "this role",
				"lede": "People with the {{role}} role on at least one file."
			},
			person: {
				"fallback": "Person",
				"lede": "Profile and external links are in the main column. Below are files linked to this person.",
				"count_one": "{{count}} linked file (all roles).",
				"count_other": "{{count}} linked files (all roles)."
			},
			progress: {
				"title": "Progress · {{status}}",
				"hint": "How to switch progress filters",
				"lede": "Files whose status is {{status}}. Change status from a file’s metadata panel."
			},
			processing: {
				"title": "Files for Processing",
				"lede": "Scans {{path}} recursively for PDFs. Items stay isolated from search and graph until imported.",
				"count_one": "{{count}} file currently in inbox.",
				"count_other": "{{count}} files currently in inbox."
			},
			search: {
				"title": "Search",
				"tag": "Files tagged {{tag}}.",
				"tagAuthor": "Filtered by author {{author}}.",
				"tagPublisher": "Filtered by publisher {{publisher}}.",
				"queryAuthorPublisher": "Keywords {{q}}, author {{author}}, and publisher {{publisher}}.",
				"queryAuthor": "Keywords {{q}} and author {{author}}.",
				"queryPublisher": "Keywords {{q}} and publisher {{publisher}}.",
				"authorPublisher": "Author {{author}} and publisher {{publisher}}.",
				"query": "Search across title, notes, abstract, free-text authors, and linked people for {{q}}.",
				"author": "Files whose authors match {{author}} (metadata or linked people).",
				"publisher": "Files whose publisher metadata matches {{publisher}} (substring or alias groups from the Publishers page).",
				"empty": "Search results from the library search box or a tag.",
				"count_one": "{{count}} result.",
				"count_other": "{{count}} results."
			},
			tags: {
				"title": "Tags",
				"lede": "Tags in use on files or folders. Select one to list matching files."
			},
			publishers: {
				"title": "Publishers",
				"lede": "Canonical publisher names and alternate spellings. Search matches substring on each file’s publisher field, or exact labels in a group."
			},
			home: { "lede": "Personal Research Knowledge System — library, people, and progress in one place." }
		},
		"./locales/en/signIn.json": {
			title: "Sign in to PRKS",
			login: "Login",
			password: "Password",
			submit: "Sign in",
			busy: "Signing in…",
			throttledWait_one: "Too many sign-in attempts. Try again in {{count}} second.",
			throttledWait_other: "Too many sign-in attempts. Try again in {{count}} seconds.",
			throttled: "Too many sign-in attempts. Try again later.",
			invalidCredentials: "The login or password is not right.",
			unreachable: "PRKS did not answer. Check that it is running, then try again.",
			missing: "Enter a login and a password.",
			failed: "PRKS could not sign you in. Try again."
		},
		"./locales/en/sync.json": {
			sizeKb: "{{size}} KB",
			status: {
				"conflict": "Needs a decision",
				"syncing": "Syncing…",
				"failed": "Sync failed · retry scheduled",
				"waiting": "Waiting to sync",
				"offline": "Offline · saved locally"
			},
			field: {
				"videoSource": "Video source",
				"researchNotes": "Research notes",
				"reminders": "Reminders"
			},
			count: {
				"sources_one": "{{count}} source",
				"sources_other": "{{count}} sources",
				"targets_one": "{{count}} target",
				"targets_other": "{{count}} targets"
			},
			op: {
				"fieldValue": "{{field}} = \"{{value}}\"",
				"opened": "Opened {{title}}",
				"openedUnnamed": "Opened a file",
				"unlink": "Unlink {{who}} ({{role}})",
				"credit": "Credit {{who}} ({{role}}) as \"{{name}}\"",
				"link": "Link {{who}} as {{role}}",
				"deleteAnnotation": "Delete PDF annotation {{id}}",
				"createAnnotation": "Create PDF annotation {{id}}",
				"editAnnotation": "Edit PDF annotation {{id}}",
				"createPerson": "Create {{who}}",
				"createFolder": "Create folder \"{{name}}\"",
				"moveFolderInto": "Move folder into {{id}}",
				"moveFolderTop": "Move folder to the top level",
				"fileIn": "File in {{where}}",
				"removeFromFolder": "Remove from its folder",
				"createPosition": "Create position \"{{name}}\"",
				"createPassage": "Save passage \"{{quote}}\"",
				"passageTitle": "Passage title",
				"createArgument": "Create argument \"{{name}}\" with {{sources}} and {{targets}}",
				"createStance": "Create stance \"{{name}}\" with {{sources}} and {{targets}}",
				"replaceSources_one": "Replace ordered source list with {{count}} source",
				"replaceSources_other": "Replace ordered source list with {{count}} sources",
				"replaceTargets_one": "Replace ordered target list with {{count}} target",
				"replaceTargets_other": "Replace ordered target list with {{count}} targets",
				"createConcept": "Create concept \"{{name}}\"",
				"conceptIdentity_one": "Name = \"{{name}}\" with {{count}} alias",
				"conceptIdentity_other": "Name = \"{{name}}\" with {{count}} aliases",
				"conceptParents_one": "Put under {{count}} concept",
				"conceptParents_other": "Put under {{count}} concepts",
				"conceptTop": "Move concept to the top level",
				"createPlaylist": "Create playlist \"{{name}}\"",
				"reorderPlaylist_one": "Reorder {{count}} video in a playlist",
				"reorderPlaylist_other": "Reorder {{count}} videos in a playlist",
				"addToPlaylist": "Add to {{where}}",
				"removeFromPlaylist": "Remove from its playlist",
				"createTag": "Create tag \"{{name}}\"",
				"mergeTag": "Merge a tag into {{id}}",
				"createWork": "Create file \"{{name}}\"",
				"deleteWork": "Delete a file",
				"createGroup": "Create group \"{{name}}\"",
				"moveGroupInto": "Move group into {{id}}",
				"moveGroupTop": "Move group to the top level",
				"addToGroup": "Add {{who}} to a group",
				"removeFromGroup": "Remove {{who}} from a group",
				"addTag": "Add {{tag}}",
				"removeTag": "Remove {{tag}}",
				"tagFallback": "Tag",
				"deleteFolder": "Delete folder \"{{name}}\"",
				"deleteFolderUnnamed": "Delete a folder",
				"deletePosition": "Delete position \"{{name}}\"",
				"deletePositionUnnamed": "Delete a position",
				"deletePassage": "Delete passage \"{{name}}\"",
				"deletePassageUnnamed": "Delete a passage",
				"deleteArgument": "Delete argument or stance \"{{name}}\"",
				"deleteArgumentUnnamed": "Delete an argument or stance",
				"deleteConcept": "Delete concept \"{{name}}\"",
				"deleteConceptUnnamed": "Delete a concept",
				"deletePlaylist": "Delete playlist \"{{name}}\"",
				"deletePlaylistUnnamed": "Delete a playlist",
				"deleteTag": "Delete tag \"{{name}}\"",
				"deleteTagUnnamed": "Delete a tag",
				"deletePerson": "Delete person \"{{name}}\"",
				"deletePersonUnnamed": "Delete a person",
				"deleteGroup": "Delete group \"{{name}}\"",
				"deleteGroupUnnamed": "Delete a group",
				"createProject": "Create Research Project \"{{name}}\"",
				"editProject": "Edit Research Project: {{fields}}",
				"deleteProject": "Delete Research Project \"{{name}}\"",
				"deleteProjectUnnamed": "Delete a Research Project",
				"createProjectQuestion": "Add question \"{{name}}\"",
				"createOpenProblem": "Add open problem \"{{name}}\"",
				"editProjectQuestion": "Edit a question: {{fields}}",
				"moveProjectQuestion": "Move a question",
				"deleteProjectQuestion": "Delete question \"{{name}}\"",
				"deleteProjectQuestionUnnamed": "Delete a question",
				"createProjectLink": "Link \"{{name}}\"",
				"createProjectLinkUnnamed": "Link a record",
				"editProjectLink": "Edit a link: {{fields}}",
				"deleteProjectLink": "Remove link to \"{{name}}\"",
				"deleteProjectLinkUnnamed": "Remove a link",
				"moveProjectLink": "Move a link to the correction \"{{name}}\"",
				"moveProjectLinkUnnamed": "Move a link to a correction"
			},
			refusal: {
				"nameTaken": "Something else already has that name.",
				"tagMerged": "That tag was merged into another one.",
				"workMerged": "That file was merged into another one. Open it to make the change there.",
				"personMerged": "That person was merged into another one. Open them to make the change there.",
				"titleTaken": "Something here already has that name.",
				"folderNotFound": "That folder no longer exists on the server.",
				"folderNotEmpty": "It still holds files, so it cannot be deleted.",
				"folderHasSubfolders": "It still has subfolders, so it cannot be deleted.",
				"tagDeleted": "That tag was deleted on the server.",
				"parentNotFound": "The group it would go inside no longer exists.",
				"parentCycle": "That would put the group inside one of its own subgroups.",
				"personNotFound": "That person no longer exists on the server.",
				"personHasLinks": "They are still credited on a file, so they cannot be deleted.",
				"playlistNotFound": "That playlist no longer exists on the server.",
				"positionInUse": "An argument or stance still targets it, so it cannot be deleted.",
				"workNotFound": "A source Work no longer exists on the server.",
				"positionNotFound": "A target Position no longer exists on the server.",
				"targetNotFound": "A target Argument no longer exists on the server.",
				"invalidVerdict": "A selected verdict is not available on the server.",
				"argumentCycle": "Those targets would create a response cycle.",
				"argumentInUse": "It is still referenced in research notes, so it cannot be deleted.",
				"argumentTargeted": "Another Argument still targets it, so it cannot be deleted.",
				"conceptExists": "Another concept already has that name or alias.",
				"ambiguousConcept": "More than one concept matches that name.",
				"aliasConflict": "That search key already belongs to another concept.",
				"conceptCycle": "That would put the concept inside one of its own subconcepts.",
				"conceptInUse": "It is still referenced in research notes, so it cannot be deleted.",
				"entityNotFound": "It no longer exists on the server.",
				"invalidEnvelope": "The server does not accept one of its values. A name or text may be too long.",
				"concept": { "parentNotFound": "A concept it would go under no longer exists." },
				"passage": {
					"sourceChanged": "The file or its page labels changed before the passage was saved. Capture the passage again.",
					"sourceNotFound": "The file of this passage no longer exists on the server.",
					"sourceUnavailable": "The file of this passage is in the trash or is not stored yet.",
					"sourceUnreadable": "The server cannot read this file as a PDF.",
					"correctedNotFound": "The passage it corrects is no longer on this file.",
					"annotationNotFound": "The annotation it was made from is no longer on this file.",
					"tooMany": "This file has too many passages.",
					"pageOutOfRange": "The file on the server does not have these pages.",
					"titleChanged": "The title of this passage changed somewhere else."
				},
				"folder": {
					"parentNotFound": "The folder it would go inside no longer exists.",
					"parentCycle": "That would put the folder inside one of its own subfolders."
				},
				"dependencyFailed": "It was waiting on another change that could not be saved.",
				"playlistReordered": "This playlist was reordered somewhere else, so there are two orders and only one can stand.",
				"conceptReparented": "This concept was reparented somewhere else, so there are two hierarchies and only one can stand.",
				"sourcesChanged": "Its ordered source list changed somewhere else; server revision is {{revision}}.",
				"targetsChanged": "Its ordered Position-and-Argument target list changed somewhere else; server revision is {{revision}}.",
				"researchNotesChanged": "Research notes changed somewhere else; server revision is {{revision}} ({{bytes}} bytes).",
				"remindersChanged": "Reminders changed somewhere else; server revision is {{revision}} ({{bytes}} bytes).",
				"relationshipPresent": "The server already has this relationship.",
				"relationshipAbsent": "The server does not have this relationship.",
				"serverPreview": "Server currently has \"{{value}}\" ({{size}} KB).",
				"serverValue": "Server currently has \"{{value}}\".",
				"project": {
					"gone": "It no longer exists on the server.",
					"projectNotFound": "The Research Project no longer exists on the server.",
					"questionNotFound": "The question no longer exists on the server.",
					"parentNotFound": "The parent question no longer exists on the server.",
					"targetNotFound": "The linked record no longer exists on the server.",
					"duplicateLink": "The Research Project already has that link with another note.",
					"orderChanged": "The questions changed in another place, so the move does not apply.",
					"tooManyQuestions": "The Research Project has the maximum number of questions.",
					"tooManyLinks": "The Research Project has the maximum number of links.",
					"changed": "It changed in another place.",
					"fieldsChanged": "Changed in another place: {{fields}}."
				}
			},
			copyText: "Copy text",
			copyRetry: "Could not copy; retry",
			discardTitle: "Discard this change?",
			discardConfirm: "Discard change",
			discardRetry: "Could not discard; retry",
			discardLocal: "Discard local change",
			restored: {
				"heading_one": "Unsent changes from before this library was restored ({{count}}). They will not be sent. Copy what you want to keep, then discard them.",
				"heading_other": "Unsent changes from before this library was restored ({{count}}). They will not be sent. Copy what you want to keep, then discard them.",
				"discard": "Discard",
				"discardMessage": "It was made before this library was restored and was never sent. Discarding removes it from this browser for good. Copy its text first if you want to keep it."
			},
			merged: {
				"openFile": "Open the file it was merged into",
				"openPerson": "Open the person it was merged into",
				"discardFileMessage": "Its file was merged into another one, so the change was not saved. Discarding removes it from this browser for good. Copy its text first if you want to make the change on the file that was kept.",
				"discardPersonMessage": "Its person was merged into another one, so the change was not saved. Discarding removes it from this browser for good. Copy its text first if you want to make the change on the person that was kept."
			},
			editor: {
				"conflict": "Conflict",
				"syncing": "Syncing…",
				"failed": "Sync failed · retry scheduled",
				"allSynced": "All changes synced",
				"protocol": "This change could not synchronize ({{code}}).",
				"protocolError": "protocol error",
				"resolutionFailed": "Could not save the resolution locally. Please retry.",
				"resolutionFailedThat": "Could not save that resolution locally. Please retry."
			},
			tagEditor: {
				"unavailableWork": "Tag editing not available offline for this Work yet. Connect once and open the Tags panel to prepare it.",
				"unavailableFolder": "Tag editing not available offline for this Folder yet. Connect once and open the Tags panel to prepare it.",
				"waitingRetry": "This change is waiting to retry or needs resolution.",
				"busy": "This change is syncing or needs resolution.",
				"addPresent": "Local: Add {{name}}. Server: currently present.",
				"addAbsent": "Local: Add {{name}}. Server: currently absent.",
				"removePresent": "Local: Remove {{name}}. Server: currently present.",
				"removeAbsent": "Local: Remove {{name}}. Server: currently absent.",
				"merged": "Tag {{name}} was merged into {{target}}.",
				"deleted": "Tag {{name}} was deleted on the server.",
				"notFoundWork": "This Work or Tag no longer exists on the server.",
				"notFoundFolder": "This Folder or Tag no longer exists on the server.",
				"useServer": "Use server state",
				"applyMine": "Apply my change",
				"tagsUnavailable": "Tags unavailable",
				"search": "Search tags or add…",
				"create": "Create tag \"{{name}}\"",
				"refreshFailed": "Tag change saved locally, but the panel could not refresh.",
				"saveFailed": "Could not save this Tag change locally. Please retry."
			},
			metadataEditor: {
				"unavailable": "Bibliographic details not available offline for this Work yet. Connect once and open Edit metadata to prepare them.",
				"unreadable": "Local changes could not be read from browser storage. Bibliographic editing is temporarily unavailable.",
				"unbased": "This field is waiting for a fresh copy of this Work. Reconnect, then reopen Edit metadata.",
				"failedIdentity": "Could not save the identity locally. Please retry.",
				"failedStatus": "Could not save the status locally. Please retry.",
				"failedBib": "Could not save these details locally. Please retry.",
				"conflict": "Some fields need your decision below.",
				"badThumbPage": "Enter a page number of 1 or more, or leave it empty for page 1.",
				"badValue": "That value cannot be saved.",
				"unknownSize": "unknown size",
				"bytes_one": "{{count}} byte",
				"bytes_other": "{{count}} bytes",
				"differsSized": "{{field}} differs. This device ({{localSize}}): \"{{local}}\". Server ({{serverSize}}): \"{{server}}\".",
				"differs": "{{field}} — this device: \"{{local}}\". Server: \"{{server}}\".",
				"notFound": "This Work no longer exists on the server.",
				"videoUrl": "This file’s source is a video, so its URL is part of the video’s identity and is changed from the Video source section instead.",
				"useServer": "Use server",
				"discardMine": "Discard my value",
				"applyMine": "Apply my value",
				"stillSyncing": "One of these fields is still syncing or needs a decision below.",
				"busy": "This field is syncing or needs resolution.",
				"protocol": "{{field}} could not synchronize ({{code}}).",
				"tooLong": "{{field}} is too long to save ({{size}} KB of {{limit}} KB allowed).",
				"tooLongAbstract": "Shorten it, or keep long material in Research Notes."
			},
			sourceEditor: {
				"unavailable": "Video source not available offline for this file yet. Connect once and open Edit metadata to prepare it.",
				"conflict": "This needs your decision below.",
				"busy": "This source is syncing or needs resolution.",
				"differs": "This file’s video differs. This device: \"{{local}}\". Server: \"{{server}}\". ",
				"notFound": "This file no longer exists on the server. ",
				"notVideo": "This file is no longer a video on the server, so its video source cannot be changed. ",
				"unreadable": "This file’s existing video link cannot be read, so it cannot be changed from here yet. ",
				"protocol": "The video source could not synchronize ({{code}}). ",
				"useServer": "Use server",
				"discard": "Discard my source",
				"apply": "Apply my source",
				"invalidUrl": "Use a YouTube link, for example https://www.youtube.com/watch?v=…",
				"stillBusy": "This source is still syncing or needs a decision below.",
				"saveFailed": "Could not save the video source locally. Please retry."
			},
			roleEditor: {
				"unavailable": "Linked people are not available offline for this file yet. Connect once and open this file to prepare them.",
				"conflict": "Some links need your decision.",
				"link": "Link a person to this file"
			},
			annotationNoBase: "This annotation has no synchronized base on this device yet."
		},
		"./locales/en/tags.json": {
			title: "All tags",
			intro: "Tags currently used on at least one file or folder. Click a name to list matching files. Use the alias control for alternate names (e.g. other languages). Use the merge control to merge this tag into another; the merged name becomes an alias and no longer appears as its own tag.",
			empty: "No tags in use yet. Add tags to files or folders from the details panel.",
			mergeNamed: "Merge {{name}} into another tag",
			mergeInto: "Merge into another tag",
			aliasTitle: "Tag aliases",
			aliasHelp: "Alternate names for this tag (same file set). Not shown as separate tags in the list.",
			deleteTag: "Delete tag",
			mergeTitle: "Merge tag",
			mergeHelp: "Pick the tag that should stay. The tag you started from will be removed from the list; its name will resolve to the same files as the target.",
			merging: "Merging: {{name}}",
			mergeTarget: "Merge into",
			searchTags: "Search tags…",
			filterTargets: "Filter tags to merge into",
			noMatch: "No other tags match. Try another search.",
			mergeConfirm: "{{source}} will become an alias of {{target}}. It will no longer appear as a separate tag; searches and links using that name will use the same files as the target tag.",
			mergingBusy: "Merging…",
			merge: "Merge",
			deleteConfirm: {
				"title": "Delete tag “{{name}}”?",
				"message": "Files and folders will no longer have this tag. Alternate names (aliases) for this tag will be removed."
			},
			error: {
				"merge": "Could not merge tags.",
				"delete": "Could not delete tag.",
				"refresh": "Could not refresh tags."
			},
			vocabulary: {
				"nameTaken": "A tag with that name already exists.",
				"deleted": "This tag is being deleted, so it cannot be used.",
				"merged": "This tag is being merged, so it cannot be used.",
				"busy": "Finish syncing changes that still use this tag before continuing.",
				"invalid": "That is not a valid tag.",
				"createFailed": "Could not create this tag locally. Please retry.",
				"mergeFailed": "Could not merge these tags locally. Please retry.",
				"addFailed": "Could not add tag.",
				"attachFailedTitle": "Could not attach Tag",
				"attachFailedWork": "Tag \"{{name}}\" was created locally but could not be attached to this Work. Select the existing Tag in the Tag picker to attach it.",
				"attachFailedFolder": "Tag \"{{name}}\" was created locally but could not be attached to this Folder. Select the existing Tag in the Tag picker to attach it.",
				"deleteFailed": "Could not delete this tag locally. Please retry."
			}
		},
		"./locales/en/types.json": {
			title: "File types",
			intro: "Browse files by BibTeX document type. Click row to open matching files.",
			empty: "No files in library yet. Add file to start grouping by BibTeX type.",
			files: "Files",
			emptyType: "No files in this type yet.",
			fileCount_one: "{{count}} file",
			fileCount_other: "{{count}} files",
			docType: {
				"article": "Article",
				"book": "Book",
				"booklet": "Booklet",
				"inbook": "Inbook (chapter)",
				"incollection": "Incollection",
				"inproceedings": "In proceedings",
				"proceedings": "Proceedings",
				"online": "Online",
				"manual": "Manual",
				"mastersthesis": "Master's thesis",
				"phdthesis": "PhD thesis",
				"techreport": "Technical report",
				"unpublished": "Unpublished",
				"misc": "Misc"
			},
			bibtexType: "BibTeX type: @{{type}}",
			docTypeMenu: "BibLaTeX document type"
		},
		"./locales/en/work.json": {
			meta: {
				"unsaved": "Unsaved changes",
				"statusUnsaved": "{{status}} · Unsaved changes",
				"heading": "Edit Metadata",
				"close": "Close metadata editor",
				"identity": "Identity",
				"title": "Title",
				"docType": "Document type (BibLaTeX)",
				"docTypeMenu": "BibLaTeX document type",
				"docTypeDefault": "Document type",
				"progress": "Progress",
				"status": "Status",
				"videoSource": "Video source",
				"youtubeUrl": "YouTube URL",
				"youtubeHelp": "Replaces which video this file is. Different links to the same video are the same source.",
				"saveSource": "Save video source",
				"channel": "Channel",
				"bibliographic": "Bibliographic details",
				"channelName": "Channel name",
				"authorText": "Author (text)",
				"authorTextHelp": "Used for the credit line only when no Author is linked to this file. A linked Author always takes precedence; a linked Editor stands in when this is empty.",
				"year": "Year",
				"publishedDate": "Published Date",
				"datePlaceholder": "dd/mm/yyyy",
				"publisher": "Publisher",
				"location": "Location (place of publication)",
				"locationHelp": "Separate multiple places with semicolons; BibLaTeX export joins them with \" and \".",
				"locationPlaceholder": "e.g. Cambridge, UK or Paris; Berlin",
				"edition": "Edition",
				"editionPlaceholder": "e.g. 2 or revised",
				"journal": "Journal",
				"volume": "Volume",
				"issue": "Issue",
				"pages": "Pages",
				"isbn": "ISBN",
				"doi": "DOI",
				"sourceUrl": "Original URL (optional)",
				"sourceUrlHelp": "Online location if this file was converted or downloaded from the web. This is provenance only: it does not change what kind of file PRKS treats this as.",
				"abstract": "Abstract",
				"thumbPage": "Thumbnail page",
				"thumbPageHelp": "Which page of the PDF to use as the card image. Leave empty for page 1.",
				"citationStyle": "Citation style",
				"citationStyleHelp": "How this file is cited when you copy a formatted citation. The library default is set in Settings.",
				"libraryDefault": "Library default ({{style}})",
				"imported": "Imported",
				"unlistedStyle": "An imported style that is not available (cited in the library default)",
				"save": "Save changes"
			},
			lookup: {
				"field": {
					"title": "Title",
					"authorText": "Author (text)",
					"docType": "Document type",
					"year": "Year",
					"publishedDate": "Published Date",
					"journal": "Journal",
					"publisher": "Publisher",
					"location": "Location",
					"edition": "Edition",
					"volume": "Volume",
					"issue": "Issue",
					"pages": "Pages",
					"isbn": "ISBN",
					"doi": "DOI",
					"abstract": "Abstract"
				},
				"nothing": "{{service}} found nothing that differs from this file.",
				"offline": "The lookup needs a connection to PRKS. Nothing was changed.",
				"busy": "Looking up…",
				"run": "Look up {{kind}}",
				"note": "Asks {{name}} ({{host}}) once, from PRKS.",
				"review": "{{service}} record for this {{kind}}",
				"intro": "{{service}} has this record. Choose the fields to copy into the form; nothing is saved until you save the form.",
				"now": "Now: {{value}}",
				"nowEmpty": "Now empty",
				"conflict": "This choice leaves Year {{year}} and Published Date {{date}}, which disagree. Choose a matching pair to copy.",
				"empty": "empty",
				"copy_one": "Copy {{count}} field",
				"copy_other": "Copy {{count}} fields",
				"discard": "Discard"
			},
			panel: {
				"person": "Person",
				"thumbPage": "Thumbnail page",
				"author": "Author",
				"sourceUrl": "Original URL",
				"status": "Status",
				"docType": "Document type",
				"bibtexType": "BibTeX type: @{{type}}",
				"year": "Year:",
				"published": "Published:",
				"fieldLabel": "{{label}}:",
				"sourceUrlLabel": "Original URL:",
				"abstract": "Abstract:",
				"noMetadata": "No metadata available.",
				"noPeople": "No persons linked.",
				"profile": "Profile: {{name}}",
				"noTags": "No tags yet.",
				"folder": "Folder:",
				"noFolder": "Not in a folder",
				"playlist": "Current: {{title}}",
				"noPlaylist": "Not in a playlist.",
				"titleHeading": "Title",
				"editMetadata": "Edit metadata",
				"metadata": "Metadata",
				"bibliographic": "Bibliographic details",
				"copyBibtex": "Copy BibTeX",
				"linkedPersons": "Linked Persons",
				"manageRelationships": "Manage relationships",
				"tags": "Tags",
				"manageTags": "Manage tags",
				"more": "More",
				"mergeTitle": "Merge this file into another one",
				"merge": "Merge into…",
				"deleteTitle": "Delete this file",
				"delete": "Delete File",
				"done": "Done",
				"linkPersonTitle": "Link a person to this file",
				"linkPerson": "Link person",
				"tagSearch": "Search tags or add…",
				"tagSearchLabel": "Search or add tag",
				"yearLabel": "Year",
				"publishedLabel": "Published",
				"abstractLabel": "Abstract"
			},
			surface: {
				"notFound": "File not found.",
				"noPdf": "No PDF file attached.",
				"noFile": "No file attached.",
				"resize": "Resize between document and research notes",
				"researchNotes": "Research Notes",
				"collapse": "Collapse research notes editor",
				"collapseTitle": "Collapse notes",
				"reminders": "Reminders",
				"aboutReminders": "About reminders",
				"remindersPlaceholder": "e.g. Need this for…",
				"untitled": "Document",
				"videoPlayer": "Video player",
				"noEmbed": "No embeddable video URL.",
				"openLink": "Open link"
			},
			annotations: {
				"drawer": "PDF annotations",
				"heading": "Annotations",
				"unpinTitle": "Unpin annotations",
				"pinTitle": "Pin annotations",
				"pinNarrow": "Pin needs a wider pane",
				"unpin": "Unpin",
				"pin": "Pin",
				"empty": "No annotations loaded yet.",
				"copyLinkTitle": "Copy link to this PDF annotation for your notes",
				"copyLink": "Copy link",
				"editComment": "Edit/Add comment",
				"delete": "Delete",
				"deleting": "Deleting…",
				"popup": "Annotation comment",
				"comment": "Comment",
				"commentPlaceholder": "Add a note/comment for this annotation…",
				"deleteAnnotation": "Delete annotation",
				"saveComment": "Save comment",
				"discardTitle": "Discard comment?",
				"discardBody": "Your unsaved annotation comment will be discarded.",
				"type": {
					"highlight": "Text Highlight",
					"underline": "Underline",
					"strike": "Strikethrough",
					"squiggly": "Squiggly underline",
					"comment": "Comment",
					"ink": "Ink drawing"
				},
				"conflictOne": "Annotation {{id}}… needs a decision. ",
				"conflictAny": "This annotation needs a decision. ",
				"keepServer": "Keep server",
				"applyMine": "Apply mine"
			},
			notes: {
				"drafting": "Drafting...",
				"saving": "Saving...",
				"saveError": "Error saving changes",
				"saved": "All changes saved",
				"conflict": "Not saved: this note changed elsewhere. Resolve it in Diagnostics.",
				"refused": "Not saved: the server refused this note. Resolve it in Diagnostics.",
				"unresolvedLink": "Unresolved link",
				"pickerSearch": "Search…",
				"insertConcept": "Insert Concept",
				"createNamed": "Create “{{name}}”",
				"stance": "Stance",
				"argument": "Argument",
				"insertArgument": "Insert Argument / Stance",
				"createArgument": "Create Argument “{{name}}”",
				"createStance": "Create Stance “{{name}}”",
				"helpTooltip": "PRKS Notes Help",
				"helpTitle": "Notes help",
				"helpFallback": "Notes help: see wiki links [[...]] and [[pdf:...]].",
				"scopeBusy": "Still syncing — wait or resolve the conflict in Diagnostics",
				"unknownBase": "Notes cannot be saved yet — open this file while connected once",
				"tooLong": "This note is too large to save",
				"unavailable": "Local changes could not be read from browser storage",
				"resizeWidth": "Drag to resize research notes panel width",
				"resizeHeight": "Drag to resize research notes panel height",
				"expandPanel": "Expand research notes panel",
				"collapsePanel": "Collapse research notes panel",
				"expandEditor": "Expand research notes editor",
				"collapseEditor": "Collapse research notes editor",
				"expand": "Expand notes",
				"collapse": "Collapse notes",
				"restored": "Restored unsaved changes",
				"unconfirmed": "Not saved: this note changed elsewhere. Edit to save it again."
			},
			"delete": {
				"title": "Delete file?",
				"message": "This permanently deletes the file and cannot be undone, and unsaved Research Notes and Reminders text for it can be lost. Once the deletion is confirmed, drafts this browser kept for the file are removed where that is safe; a draft another open or unresponsive tab still holds stays until it can be removed safely.",
				"passages_one": "It also deletes {{count}} Passage on its files.",
				"passages_other": "It also deletes {{count}} Passages on its files.",
				"passagesUnknown": "It also deletes any Passages on its files.",
				"confirm": "Delete file",
				"failed": "Error deleting file!"
			},
			bibtex: {
				"copied": "BibTeX copied!",
				"empty": "No BibTeX available — refresh",
				"profileUnsaved": "Export settings not saved"
			},
			browse: {
				"layout": "Work browse layout",
				"cards": "Cards",
				"list": "List"
			},
			pdfSearch: {
				"searching": "Searching",
				"none": "No matches",
				"position": "{{current}} of {{total}}"
			}
		},
		"./locales/en/workMerge.json": {
			title: "Merge into another file",
			intro: "Merge {{file}} into another file. Its Versions, PDFs, annotations, tags, people and citations move there, and this file goes away. Links to it open the file you keep.",
			thisFile: "this file",
			theTarget: "the target",
			keep: "File to keep",
			search: "Search file…",
			noResults: "No results found",
			reading: "Reading what the merge would change…",
			goesAway: "Goes away",
			kept: "Kept",
			blocked: "These files cannot be merged yet: a person is credited differently on each.",
			compare: "Compare the whole notes",
			notesOf: "{{title}}’s",
			targetNotes: "The target’s",
			sourceNotes: "This file’s",
			merging: "Merging…",
			merge: "Merge",
			offlineCopy: "This browser could not prepare its offline copy for the merge. Nothing was merged. Try again.",
			keepSide: "Keep {{title}}’s",
			keepBoth: "Keep both",
			keepBothDetail: "The target’s text, then this file’s, with a rule between them.",
			excerpt: "{{start}}… (the first {{shown}} of {{count}} characters)",
			version: "Version {{id}}",
			versionCount_one: "{{count}} Version",
			versionCount_other: "{{count}} Versions",
			inherit: "Show the target’s {{field}} {{value}}",
			keepOwn: "Unchecked, this Version keeps {{value}} as its own {{field}}.",
			none: "(none)",
			quoted: "“{{value}}”",
			label: {
				"folder": "Folder",
				"playlist": "Playlist",
				"status": "Progress",
				"authorText": "Author text",
				"researchNotes": "Research Notes",
				"reminders": "Reminders"
			},
			field: {
				"title": "title",
				"abstract": "abstract"
			},
			summary: {
				"moved_one": "{{versions}} with {{count}} file move to {{target}}.",
				"moved_other": "{{versions}} with {{count}} files move to {{target}}.",
				"tags": "Tags added: {{tags}}.",
				"people": "People added: {{people}}.",
				"person": "{{name}} ({{role}})",
				"arguments_one": "{{count}} Argument will cite the target.",
				"arguments_other": "{{count}} Arguments will cite the target.",
				"argument": "{{name}} ({{id}})",
				"collapsedPages": "{{argument}} cites both files with pages {{pages}}: one citation is dropped and the earlier one stays.",
				"collapsedNoPages": "{{argument}} cites both files with no pages: one citation is dropped and the earlier one stays.",
				"showsTarget": "A moved Version has no {{field}} of its own, so it will show the target’s {{value}}.",
				"imported_one": "{{count}} imported upload will point at the target.",
				"imported_other": "{{count}} imported uploads will point at the target.",
				"links": "Links to {{source}} will open the target."
			},
			refusal: {
				"same": "A file cannot be merged into itself.",
				"notFound": "That file no longer exists.",
				"merged": "That file was already merged into another one.",
				"blocked": "These files cannot be merged yet: a person is credited differently on each.",
				"planChanged": "The files changed since this preview. Review the new preview, then merge again.",
				"choiceRequired": "Choose what to keep for every difference.",
				"noteTooLong": "The joined notes would be too long. Keep one of them.",
				"linkNoteTooLong": "A Research Project link would get a note that is too long. Shorten one of the two notes, then merge again.",
				"closed": "This merge was stopped before it ran. Nothing was merged. Try again.",
				"failed": "PRKS could not complete the merge. Check your connection and try again."
			},
			openProject: "Open the Research Project"
		},
		"./locales/en/workspaces.json": {
			title: "Workspaces",
			saveAs: "Save the open tabs and panes as",
			namePlaceholder: "e.g. Thesis, Chapter 3",
			save: "Save workspace",
			saved: "Saved workspaces",
			savedOpen: "Saved workspaces (open: {{name}})",
			allArchived: "Every saved workspace is archived. Restore one below, or name the layout you have open.",
			none: "No saved workspaces yet. Name the layout you have open to come back to it later.",
			open: "Open workspace {{name}}",
			openNow: "Open now · ",
			tabs_one: "{{count}} tab",
			tabs_other: "{{count}} tabs",
			savedAt: "{{tabs}} · saved {{date}}",
			updateLabel: "Update {{name}} with the open layout",
			updateTitle: "Replace with the tabs and panes open now",
			renameLabel: "Rename {{name}}",
			duplicateLabel: "Duplicate {{name}}",
			archiveLabel: "Archive {{name}}",
			deleteLabel: "Delete {{name}}",
			restoreLabel: "Restore {{name}}",
			cycleHint: "{{keys}} switch between saved workspaces.",
			archived: "Archived ({{count}})",
			archivedList: "Archived workspaces",
			updateConfirmTitle: "Update workspace?",
			updateConfirm: "Replace the layout saved as “{{name}}” with the tabs and panes open now?",
			updateConfirmLabel: "Update workspace",
			renameTitle: "Rename workspace",
			duplicateTitle: "Duplicate workspace",
			deleteTitle: "Delete workspace?",
			deleteConfirm: "Delete the saved workspace “{{name}}”? The tabs open now stay open.",
			deleteConfirmLabel: "Delete workspace",
			copySuffix: " copy",
			copySuffixN: " copy {{n}}",
			opened: "Opened workspace “{{name}}”.",
			skipped_one: "{{opened}} Skipped {{count}} tab whose item was deleted: {{tabs}}.",
			skipped_other: "{{opened}} Skipped {{count}} tabs whose items were deleted: {{tabs}}.",
			error: {
				"nameRequired": "Enter a name for the workspace.",
				"nameTaken": "A workspace named “{{name}}” already exists. Choose another name.",
				"notFound": "That workspace no longer exists.",
				"notPersistable": "This layout can’t be saved: a tab is on a page PRKS does not know.",
				"unavailable": "Workspaces can’t be saved because this browser blocks local storage.",
				"writeFailed": "The workspace was not saved. The browser’s local storage may be full.",
				"archived": "That workspace is archived. Restore it first."
			},
			tabMenu: {
				"moveLeft": "Move tab left",
				"moveRight": "Move tab right",
				"makeMain": "Make main",
				"openInSplit": "Open in split view",
				"close": "Close",
				"closeOthers": "Close other tabs",
				"closeRight": "Close tabs to the right",
				"focus": "Focus",
				"splitRight": "Split right",
				"splitDown": "Split down",
				"hideFromSplit": "Hide from split",
				"splitPicker": "Open another tab in split view",
				"paneCap": "Maximum of 4 visible panes. Close or hide a pane to split again.",
				"tab": "Workspace tab",
				"paneActions": "Pane actions",
				"tabActions": "Tab actions",
				"markMain": "Main",
				"markSplit": "Split",
				"openNamedInSplit": "Open {{title}} in split view",
				"openPageInSplit": "Open page in split view",
				"closeNamed": "Close {{title}}",
				"closeTab": "Close tab"
			},
			overview: {
				"title": "Workspace overview",
				"close": "Close overview",
				"notReady": "Workspace not ready.",
				"split": "Split view",
				"stacked": "Stacked",
				"open": "Open",
				"parked": "Parked · {{count}}",
				"role": {
					"main": "Main",
					"split": "Split",
					"parked": "Parked"
				},
				"visible_one": "{{count}} visible pane",
				"visible_other": "{{count}} visible panes",
				"remaining": "{{remaining}} of {{max}} remaining",
				"capReached": "pane cap reached",
				"tabs_one": "{{count}} tab",
				"tabs_other": "{{count}} tabs"
			},
			split: {
				"ratio": "Main {{main}}%, secondary {{secondary}}%",
				"reset": "Split size reset.",
				"resizeView": "Resize split view",
				"resizePane": "Resize split pane",
				"annotationWidth": "Annotation list width",
				"narrow": "Split view needs a wider workspace. The tab remains open.",
				"promoted": "Opened as main because this view is not available in split view yet.",
				"cap": "Maximum of 4 visible panes. Close or hide a pane to split again.",
				"ambiguous": "Focus a split pane, then use Split right or Split down.",
				"hidden": "Hid {{label}} from split view. It remains open as a tab.",
				"opened": "Opened {{label}} in split view",
				"openedTab": "Opened {{label}} in a new PRKS tab",
				"page": "page"
			},
			tabStatus: {
				"error": "Save error",
				"saving": "Saving",
				"drafting": "Drafting"
			}
		}
	});
	/** Catalog trees by locale code; each tree's top-level keys are its surface file names. */
	function bundledCatalogs() {
		const out = {};
		for (const [path, tree] of Object.entries(files)) {
			const match = /\.\/locales\/([^/]+)\/([^/]+)\.json$/.exec(path);
			if (!match) continue;
			const [, locale, surface] = match;
			out[locale] ??= {};
			out[locale][surface] = tree;
		}
		return out;
	}
	// node_modules/i18next/dist/esm/i18next.js
	var isString = (obj) => typeof obj === "string";
	var defer = () => {
		let res;
		let rej;
		const promise = new Promise((resolve, reject) => {
			res = resolve;
			rej = reject;
		});
		promise.resolve = res;
		promise.reject = rej;
		return promise;
	};
	var makeString = (object) => {
		if (object == null) return "";
		return String(object);
	};
	var isSafeLanguageCode = (code) => isString(code) && /^[A-Za-z0-9_@.-]{1,128}$/.test(code) && !code.includes("..") && ![
		"__proto__",
		"constructor",
		"prototype"
	].includes(code);
	var callbackApiOf = (plugin) => plugin?.callbackApi ?? plugin?.constructor?.callbackApi;
	var copy = (a, s, t) => {
		a.forEach((m) => {
			if (s[m]) t[m] = s[m];
		});
	};
	var lastOfPathSeparatorRegExp = /###/g;
	var cleanKey = (key) => key && key.includes("###") ? key.replace(lastOfPathSeparatorRegExp, ".") : key;
	var canNotTraverseDeeper = (object) => !object || typeof object !== "object" && typeof object !== "function";
	var getLastOfPath = (object, path, Empty) => {
		const stack = !isString(path) ? path : path.split(".");
		let stackIndex = 0;
		while (stackIndex < stack.length - 1) {
			if (canNotTraverseDeeper(object)) return {};
			const key = cleanKey(stack[stackIndex]);
			if (!object[key] && Empty) object[key] = new Empty();
			if (Object.prototype.hasOwnProperty.call(object, key)) object = object[key];
			else object = {};
			++stackIndex;
		}
		if (canNotTraverseDeeper(object)) return {};
		return {
			obj: object,
			k: cleanKey(stack[stackIndex])
		};
	};
	var setPath = (object, path, newValue) => {
		const { obj, k } = getLastOfPath(object, path, Object);
		if (obj !== void 0 && !(Array.isArray(obj) && k === "length") || path.length === 1) {
			obj[k] = newValue;
			return;
		}
		let e = path[path.length - 1];
		let p = path.slice(0, path.length - 1);
		let last = getLastOfPath(object, p, Object);
		while (last.obj === void 0 && p.length) {
			e = `${p[p.length - 1]}.${e}`;
			p = p.slice(0, p.length - 1);
			last = getLastOfPath(object, p, Object);
			if (last?.obj && typeof last.obj[`${last.k}.${e}`] !== "undefined") last.obj = void 0;
		}
		last.obj[`${last.k}.${e}`] = newValue;
	};
	var pushPath = (object, path, newValue, concat) => {
		const { obj, k } = getLastOfPath(object, path, Object);
		if (!Object.prototype.hasOwnProperty.call(obj, k) || !obj[k]) obj[k] = [];
		obj[k].push(newValue);
	};
	var getPath = (object, path) => {
		const { obj, k } = getLastOfPath(object, path);
		if (!obj) return void 0;
		if (!Object.prototype.hasOwnProperty.call(obj, k)) return void 0;
		return obj[k];
	};
	var getPathWithDefaults = (data, defaultData, key) => {
		const value = getPath(data, key);
		if (value !== void 0) return value;
		return getPath(defaultData, key);
	};
	var isLeaf = (value) => value === null || typeof value !== "object" || value instanceof String;
	var deepExtend = (target, source, overwrite) => {
		for (const prop in source) if (prop !== "__proto__" && prop !== "constructor") {
			if (Object.prototype.hasOwnProperty.call(target, prop)) {
				if (isLeaf(target[prop]) || isLeaf(source[prop])) {
					if (overwrite) target[prop] = source[prop];
				} else deepExtend(target[prop], source[prop], overwrite);
			} else target[prop] = source[prop];
		}
		return target;
	};
	var regexEscape = (str) => str.replace(/[\-\[\]\/\{\}\(\)\*\+\?\.\\\^\$\|]/g, "\\$&");
	var _entityMap = {
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		"\"": "&quot;",
		"'": "&#39;"
	};
	var escape = (data) => {
		if (isString(data)) return data.replace(/[&<>"']/g, (s) => _entityMap[s]);
		return data;
	};
	var RegExpCache = class {
		constructor(capacity) {
			this.capacity = capacity;
			this.regExpMap = /* @__PURE__ */ new Map();
			this.regExpQueue = [];
		}
		getRegExp(pattern) {
			const regExpFromCache = this.regExpMap.get(pattern);
			if (regExpFromCache !== void 0) return regExpFromCache;
			const regExpNew = new RegExp(pattern);
			if (this.regExpQueue.length === this.capacity) this.regExpMap.delete(this.regExpQueue.shift());
			this.regExpMap.set(pattern, regExpNew);
			this.regExpQueue.push(pattern);
			return regExpNew;
		}
	};
	var chars = [
		" ",
		",",
		"?",
		"!",
		";"
	];
	var looksLikeObjectPathRegExpCache = new RegExpCache(20);
	var looksLikeObjectPath = (key, nsSeparator, keySeparator) => {
		nsSeparator = nsSeparator || "";
		keySeparator = keySeparator || "";
		const possibleChars = chars.filter((c) => !nsSeparator.includes(c) && !keySeparator.includes(c));
		if (possibleChars.length === 0) return true;
		const r = looksLikeObjectPathRegExpCache.getRegExp(`(${possibleChars.map((c) => c === "?" ? "\\?" : c).join("|")})`);
		let matched = !r.test(key);
		if (!matched) {
			const ki = key.indexOf(keySeparator);
			if (ki > 0 && !r.test(key.substring(0, ki))) matched = true;
		}
		return matched;
	};
	var deepFind = (obj, path, keySeparator = ".") => {
		if (!obj) return void 0;
		if (obj[path]) {
			if (!Object.prototype.hasOwnProperty.call(obj, path)) return void 0;
			return obj[path];
		}
		if (!keySeparator) return Object.prototype.hasOwnProperty.call(obj, path) ? obj[path] : void 0;
		const tokens = path.split(keySeparator);
		let current = obj;
		for (let i = 0; i < tokens.length;) {
			if (!current || typeof current !== "object") return;
			let next;
			let nextPath = "";
			for (let j = i; j < tokens.length; ++j) {
				if (j !== i) nextPath += keySeparator;
				nextPath += tokens[j];
				next = current[nextPath];
				if ((typeof next === "function" || nextPath === "__proto__") && !Object.prototype.hasOwnProperty.call(current, nextPath)) next = void 0;
				if (next !== void 0) {
					if ([
						"string",
						"number",
						"boolean"
					].includes(typeof next) && j < tokens.length - 1) continue;
					i += j - i + 1;
					break;
				}
			}
			current = next;
		}
		return current;
	};
	var getCleanedCode = (code) => code?.replace(/_/g, "-");
	var consoleLogger = {
		type: "logger",
		log(args) {
			this.output("log", args);
		},
		warn(args) {
			this.output("warn", args);
		},
		error(args) {
			this.output("error", args);
		},
		output(type, args) {
			console?.[type]?.apply?.(console, args);
		}
	};
	var Logger = class Logger {
		constructor(concreteLogger, options = {}) {
			this.init(concreteLogger, options);
		}
		init(concreteLogger, options = {}) {
			this.prefix = options.prefix || "i18next:";
			this.logger = concreteLogger || consoleLogger;
			this.options = options;
			this.debug = options.debug;
			this.seen = /* @__PURE__ */ new Set();
		}
		log(...args) {
			return this.forward(args, "log", "", true);
		}
		warn(...args) {
			return this.forward(args, "warn", "", true);
		}
		error(...args) {
			return this.forward(args, "error", "");
		}
		deprecate(...args) {
			return this.forward(args, "warn", "WARNING DEPRECATED: ", true);
		}
		once(key, lvl, ...args) {
			if (!this.debug || this.seen.has(key) || this.seen.size >= 1e3) return null;
			this.seen.add(key);
			return this[lvl](...args);
		}
		forward(args, lvl, prefix, debugOnly) {
			if (debugOnly && !this.debug) return null;
			args = args.map((a) => isString(a) ? a.replace(/[\r\n\x00-\x1F\x7F]/g, " ") : a);
			if (isString(args[0])) args[0] = `${prefix}${this.prefix} ${args[0]}`;
			return this.logger[lvl](args);
		}
		create(moduleName) {
			return new Logger(this.logger, {
				prefix: `${this.prefix}:${moduleName}:`,
				...this.options
			});
		}
		clone(options) {
			options = options || this.options;
			options.prefix = options.prefix || this.prefix;
			return new Logger(this.logger, options);
		}
	};
	var baseLogger = new Logger();
	var onceListeners = /* @__PURE__ */ new WeakSet();
	var EventEmitter = class {
		constructor() {
			this.observers = {};
		}
		on(events, listener) {
			events.split(" ").forEach((event) => {
				if (!this.observers[event]) this.observers[event] = /* @__PURE__ */ new Map();
				const numListeners = this.observers[event].get(listener) || 0;
				this.observers[event].set(listener, numListeners + 1);
			});
			return this;
		}
		off(events, listener) {
			(typeof events === "string" ? events.split(" ") : [events]).forEach((event) => {
				if (!this.observers[event]) return;
				if (!listener) {
					delete this.observers[event];
					return;
				}
				this.observers[event].delete(listener);
				if (onceListeners.has(listener)) this.observers[event].forEach((_, observer) => {
					if (observer.listener === listener) this.observers[event].delete(observer);
				});
			});
		}
		once(event, listener) {
			const wrapper = (...args) => {
				this.off(event, wrapper);
				listener(...args);
			};
			wrapper.listener = listener;
			onceListeners.add(listener);
			this.on(event, wrapper);
			return this;
		}
		emit(event, ...args) {
			if (this.observers[event]) Array.from(this.observers[event].entries()).forEach(([observer, numTimesAdded]) => {
				for (let i = 0; i < numTimesAdded; i++) observer(...args);
			});
			if (this.observers["*"]) Array.from(this.observers["*"].entries()).forEach(([observer, numTimesAdded]) => {
				for (let i = 0; i < numTimesAdded; i++) observer(event, ...args);
			});
		}
	};
	var nonEmptyBundles = /* @__PURE__ */ new WeakSet();
	var assertSeparateArguments = (method, ...args) => {
		if (args.some((a) => !isString(a))) throw new TypeError(`${method}: pass language, namespace${method === "addResource" ? " and key" : ""} as separate strings; the dotted form ('en.translation.key') was removed in i18next v27`);
	};
	var ResourceStore = class extends EventEmitter {
		constructor(data, options = {
			ns: ["translation"],
			defaultNS: "translation"
		}, logger = baseLogger) {
			super();
			this.data = data || {};
			this.options = options;
			this.logger = logger.create("resourceStore");
			if (this.options.keySeparator === void 0) this.options.keySeparator = ".";
			if (this.options.ignoreJSONStructure === void 0) this.options.ignoreJSONStructure = true;
		}
		addNamespaces(ns) {
			if (!this.options.ns.includes(ns)) this.options.ns.push(ns);
		}
		removeNamespaces(ns) {
			const index = this.options.ns.indexOf(ns);
			if (index > -1) this.options.ns.splice(index, 1);
		}
		getResource(lng, ns, key, options = {}) {
			const keySeparator = options.keySeparator !== void 0 ? options.keySeparator : this.options.keySeparator;
			const ignoreJSONStructure = options.ignoreJSONStructure !== void 0 ? options.ignoreJSONStructure : this.options.ignoreJSONStructure;
			const path = [lng, ns];
			if (key) {
				if (Array.isArray(key)) path.push(...key);
				else if (isString(key) && keySeparator) path.push(...key.split(keySeparator));
				else path.push(key);
			}
			const result = getPath(this.data, path);
			if (result != null || !ignoreJSONStructure || !isString(key)) return result;
			return deepFind(this.data?.[lng]?.[ns], key, keySeparator);
		}
		addResource(lng, ns, key, value, options = { silent: false }) {
			assertSeparateArguments("addResource", lng, ns, key);
			const keySeparator = options.keySeparator !== void 0 ? options.keySeparator : this.options.keySeparator;
			let path = [lng, ns];
			if (key) path = path.concat(keySeparator ? key.split(keySeparator) : key);
			this.addNamespaces(ns);
			setPath(this.data, path, value);
			if (!options.silent) this.emit("added", lng, ns, key, value);
		}
		addResources(lng, ns, resources, options = { silent: false }) {
			assertSeparateArguments("addResources", lng, ns);
			Object.keys(resources || {}).forEach((m) => {
				if (m === "__proto__" || m === "constructor") return;
				this.addResource(lng, ns, m, resources[m], { silent: true });
			});
			if (!options.silent) this.emit("added", lng, ns, resources);
		}
		addResourceBundle(lng, ns, resources, deep, overwrite, options = {
			silent: false,
			skipCopy: false
		}) {
			assertSeparateArguments("addResourceBundle", lng, ns);
			const path = [lng, ns];
			this.addNamespaces(ns);
			let pack = getPath(this.data, path) || {};
			if (!options.skipCopy) resources = JSON.parse(JSON.stringify(resources));
			if (deep) deepExtend(pack, resources, overwrite);
			else pack = {
				...pack,
				...resources
			};
			setPath(this.data, path, pack);
			if (!options.silent) this.emit("added", lng, ns, resources);
		}
		removeResourceBundle(lng, ns) {
			if (this.hasResourceBundle(lng, ns)) delete this.data[lng][ns];
			this.removeNamespaces(ns);
			this.emit("removed", lng, ns);
		}
		hasResourceBundle(lng, ns) {
			return this.getResource(lng, ns) !== void 0;
		}
		getResourceBundle(lng, ns) {
			if (!ns) ns = this.options.defaultNS;
			return this.getResource(lng, ns);
		}
		getDataByLanguage(lng) {
			return this.data[lng];
		}
		hasLanguageSomeTranslations(lng) {
			const data = this.getDataByLanguage(lng);
			return !!(data && Object.keys(data) || []).find((v) => {
				const bundle = data[v];
				if (nonEmptyBundles.has(bundle)) return true;
				if (!bundle || Object.keys(bundle).length === 0) return false;
				if (typeof bundle === "object") nonEmptyBundles.add(bundle);
				return true;
			});
		}
		toJSON() {
			return this.data;
		}
	};
	var PATH_KEY = Symbol("i18next/PATH_KEY");
	function createProxy() {
		const state = [];
		const handler = Object.create(null);
		let proxy;
		handler.get = (target, key) => {
			proxy?.revoke?.();
			if (key === PATH_KEY) return state;
			state.push(key);
			proxy = Proxy.revocable(target, handler);
			return proxy.proxy;
		};
		return Proxy.revocable(Object.create(null), handler).proxy;
	}
	function keysFromSelector(selector, opts) {
		const { [PATH_KEY]: path } = selector(createProxy());
		const keySeparator = opts?.keySeparator || ".";
		const nsSeparator = opts?.nsSeparator ?? ":";
		const strict = opts?.enableSelector === "strict";
		if (path.length > 1 && nsSeparator) {
			const ns = opts?.ns;
			const nsList = strict ? Array.isArray(ns) ? ns : ns ? [ns] : null : Array.isArray(ns) ? ns : null;
			if (nsList) {
				if ((strict ? nsList : nsList.length > 1 ? nsList.slice(1) : []).includes(path[0])) return `${path[0]}${nsSeparator}${path.slice(1).join(keySeparator)}`;
			}
		}
		return path.join(keySeparator);
	}
	var shouldHandleAsObject = (res) => !isString(res) && typeof res !== "boolean" && typeof res !== "number";
	var Translator = class Translator extends EventEmitter {
		constructor(services, options = {}) {
			super();
			copy([
				"resourceStore",
				"languageUtils",
				"pluralResolver",
				"interpolator",
				"backendConnector",
				"i18nFormat",
				"utils",
				"postProcessors"
			], services, this);
			this.options = options;
			if (this.options.keySeparator === void 0) this.options.keySeparator = ".";
			this.logger = (services.logger || baseLogger).create("translator");
			this.checkedLoadedFor = {};
		}
		changeLanguage(lng) {
			if (lng) this.language = lng;
		}
		exists(key, o = { interpolation: {} }) {
			const opt = { ...o };
			if (key == null) return false;
			const resolved = this.resolve(key, opt);
			if (resolved?.res === void 0) return false;
			const isObject = shouldHandleAsObject(resolved.res);
			if (opt.returnObjects === false && isObject) return false;
			return true;
		}
		extractFromKey(key, opt) {
			let nsSeparator = opt.nsSeparator !== void 0 ? opt.nsSeparator : this.options.nsSeparator;
			if (nsSeparator === void 0) nsSeparator = ":";
			const keySeparator = opt.keySeparator !== void 0 ? opt.keySeparator : this.options.keySeparator;
			let namespaces = opt.ns || this.options.defaultNS || [];
			const wouldCheckForNsInKey = nsSeparator && key.includes(nsSeparator);
			const seemsNaturalLanguage = !this.options.userDefinedKeySeparator && !opt.keySeparator && !this.options.userDefinedNsSeparator && !opt.nsSeparator && !looksLikeObjectPath(key, nsSeparator, keySeparator);
			if (wouldCheckForNsInKey && !seemsNaturalLanguage) {
				const m = key.match(this.interpolator.nestingRegexp);
				if (m && m.length > 0) return {
					key,
					namespaces: isString(namespaces) ? [namespaces] : namespaces
				};
				const parts = key.split(nsSeparator);
				if (nsSeparator !== keySeparator || nsSeparator === keySeparator && this.options.ns.includes(parts[0])) namespaces = parts.shift();
				key = parts.join(keySeparator === false ? nsSeparator : keySeparator);
			}
			return {
				key,
				namespaces: isString(namespaces) ? [namespaces] : namespaces
			};
		}
		translate(keys, o, lastKey) {
			let opt = typeof o === "object" ? { ...o } : o;
			if (typeof opt !== "object" && this.options.overloadTranslationOptionHandler) opt = this.options.overloadTranslationOptionHandler(arguments);
			if (typeof opt === "object") opt = { ...opt };
			if (!opt) opt = {};
			if (keys == null) return "";
			if (typeof keys === "function") keys = keysFromSelector(keys, {
				...this.options,
				...opt
			});
			if (!Array.isArray(keys)) keys = [String(keys)];
			keys = keys.map((k) => typeof k === "function" ? keysFromSelector(k, {
				...this.options,
				...opt
			}) : String(k));
			const returnDetails = opt.returnDetails !== void 0 ? opt.returnDetails : this.options.returnDetails;
			const keySeparator = opt.keySeparator !== void 0 ? opt.keySeparator : this.options.keySeparator;
			const { key, namespaces } = this.extractFromKey(keys[keys.length - 1], opt);
			const namespace = namespaces[namespaces.length - 1];
			let nsSeparator = opt.nsSeparator !== void 0 ? opt.nsSeparator : this.options.nsSeparator;
			if (nsSeparator === void 0) nsSeparator = ":";
			const lng = opt.lng || this.language;
			const appendNamespaceToCIMode = opt.appendNamespaceToCIMode || this.options.appendNamespaceToCIMode;
			if (lng?.toLowerCase() === "cimode") {
				if (appendNamespaceToCIMode) {
					if (returnDetails) return {
						res: `${namespace}${nsSeparator}${key}`,
						usedKey: key,
						exactUsedKey: key,
						usedLng: lng,
						usedNS: namespace,
						usedParams: this.getUsedParamsDetails(opt)
					};
					return `${namespace}${nsSeparator}${key}`;
				}
				if (returnDetails) return {
					res: key,
					usedKey: key,
					exactUsedKey: key,
					usedLng: lng,
					usedNS: namespace,
					usedParams: this.getUsedParamsDetails(opt)
				};
				return key;
			}
			const resolved = this.resolve(keys, opt);
			let res = resolved?.res;
			const resUsedKey = resolved?.usedKey || key;
			const resExactUsedKey = resolved?.exactUsedKey || key;
			const noObject = [
				"[object Number]",
				"[object Function]",
				"[object RegExp]"
			];
			const joinArrays = opt.joinArrays !== void 0 ? opt.joinArrays : this.options.joinArrays;
			const handleAsObjectInI18nFormat = !this.i18nFormat || this.i18nFormat.handleAsObject;
			const needsPluralHandling = opt.count !== void 0 && !isString(opt.count);
			const hasDefaultValue = Translator.hasDefaultValue(opt);
			const defaultValueSuffix = needsPluralHandling ? this.pluralResolver.getSuffix(lng, opt.count, opt) : "";
			const defaultValueSuffixOrdinalFallback = opt.ordinal && needsPluralHandling ? this.pluralResolver.getSuffix(lng, opt.count, { ordinal: false }) : "";
			const needsZeroSuffixLookup = needsPluralHandling && !opt.ordinal && opt.count === 0;
			const sep = this.options.pluralSeparator;
			const otherDefaultValue = opt.defaultValue ?? (needsPluralHandling ? opt[`defaultValue${opt.ordinal ? `${sep}ordinal${sep}` : sep}other`] : void 0);
			const countDefaultValue = opt[`defaultValue${defaultValueSuffix}`] ?? opt[`defaultValue${defaultValueSuffixOrdinalFallback}`] ?? otherDefaultValue;
			const defaultValue = (needsZeroSuffixLookup ? opt[`defaultValue${sep}zero`] : void 0) ?? countDefaultValue;
			let resForObjHndl = res;
			if (handleAsObjectInI18nFormat && !res && hasDefaultValue) resForObjHndl = defaultValue;
			const handleAsObject = shouldHandleAsObject(resForObjHndl);
			const resType = Object.prototype.toString.apply(resForObjHndl);
			const isObjectHit = handleAsObjectInI18nFormat && resForObjHndl && handleAsObject && !noObject.includes(resType) && !(isString(joinArrays) && Array.isArray(resForObjHndl));
			const objectNotReturned = isObjectHit && !opt.returnObjects && !this.options.returnObjects;
			if (objectNotReturned && this.options.returnedObjectHandler) {
				const r = this.options.returnedObjectHandler(resUsedKey, resForObjHndl, {
					...opt,
					ns: namespaces
				});
				if (returnDetails) {
					resolved.res = r;
					resolved.usedParams = this.getUsedParamsDetails(opt);
					return resolved;
				}
				return r;
			}
			if (objectNotReturned) this.logger.warn("accessing an object - but returnObjects options is not enabled!");
			if (isObjectHit && !objectNotReturned) {
				if (keySeparator) {
					const resTypeIsArray = Array.isArray(resForObjHndl);
					const copy = resTypeIsArray ? [] : {};
					const newKeyToUse = resTypeIsArray ? resExactUsedKey : resUsedKey;
					for (const m in resForObjHndl) if (Object.prototype.hasOwnProperty.call(resForObjHndl, m)) {
						const deepKey = `${newKeyToUse}${keySeparator}${m}`;
						if (hasDefaultValue && !res) copy[m] = this.translate(deepKey, {
							...opt,
							defaultValue: shouldHandleAsObject(defaultValue) ? defaultValue[m] : void 0,
							joinArrays: false,
							ns: namespaces
						});
						else copy[m] = this.translate(deepKey, {
							...opt,
							joinArrays: false,
							ns: namespaces
						});
						if (copy[m] === deepKey) copy[m] = resForObjHndl[m];
					}
					res = copy;
				}
			} else if (handleAsObjectInI18nFormat && isString(joinArrays) && Array.isArray(res)) {
				res = res.join(joinArrays);
				if (res) res = this.extendTranslation(res, keys, opt, resolved, lastKey);
			} else {
				let usedDefault = false;
				let usedKey = false;
				if (objectNotReturned) res = void 0;
				if (!this.isValidLookup(res) && hasDefaultValue && !(objectNotReturned && shouldHandleAsObject(defaultValue))) {
					usedDefault = true;
					res = defaultValue;
				}
				if (!this.isValidLookup(res) && !(usedDefault && res === "")) {
					usedKey = true;
					res = key;
				}
				const resForMissing = (opt.missingKeyNoValueFallbackToKey || this.options.missingKeyNoValueFallbackToKey) && usedKey ? void 0 : res;
				const updateMissing = hasDefaultValue && defaultValue !== res && this.options.updateMissing;
				if (!objectNotReturned && (usedKey || usedDefault || updateMissing)) {
					this.logger.log(updateMissing ? "updateKey" : "missingKey", lng, namespace, needsPluralHandling && !updateMissing ? `${key}${this.pluralResolver.getSuffix(lng, opt.count, opt)}` : key, updateMissing ? defaultValue : res);
					if (keySeparator) {
						const fk = this.resolve(key, {
							...opt,
							keySeparator: false
						});
						if (fk && fk.res) this.logger.warn("Seems the loaded translations were in flat JSON format instead of nested. Either set keySeparator: false on init or make sure your translations are published in nested format.");
					}
					let lngs = [];
					const fallbackLngs = this.languageUtils.getFallbackCodes(this.options.fallbackLng, opt.lng || this.language);
					if (this.options.saveMissingTo === "fallback" && fallbackLngs && fallbackLngs[0]) for (let i = 0; i < fallbackLngs.length; i++) lngs.push(fallbackLngs[i]);
					else if (this.options.saveMissingTo === "all") lngs = this.languageUtils.toResolveHierarchy(opt.lng || this.language);
					else lngs.push(opt.lng || this.language);
					const send = (l, k, specificDefaultValue) => {
						const defaultForMissing = hasDefaultValue && specificDefaultValue !== res ? specificDefaultValue : resForMissing;
						if (this.options.missingKeyHandler) this.options.missingKeyHandler(l, namespace, k, defaultForMissing, updateMissing, opt);
						else if (this.backendConnector?.saveMissing) this.backendConnector.saveMissing(l, namespace, k, defaultForMissing, updateMissing, opt, void 0, this.utils?.hasLoadedNamespace);
						this.emit("missingKey", l, namespace, k, res);
					};
					if (this.options.saveMissing) {
						if (this.options.saveMissingPlurals && needsPluralHandling) lngs.forEach((language) => {
							const suffixes = this.pluralResolver.getSuffixes(language, opt);
							const zeroDefaultValue = opt[`defaultValue${sep}zero`];
							if (needsZeroSuffixLookup && zeroDefaultValue !== void 0 && zeroDefaultValue !== null && !suffixes.includes(`${sep}zero`)) suffixes.push(`${sep}zero`);
							suffixes.forEach((suffix) => {
								send([language], key + suffix, opt[`defaultValue${suffix}`] ?? (suffix === defaultValueSuffix ? countDefaultValue : otherDefaultValue) ?? defaultValue);
							});
						});
						else send(lngs, key, defaultValue);
					}
				}
				res = this.extendTranslation(res, keys, opt, resolved, lastKey);
				if (usedKey && res === key && this.options.appendNamespaceToMissingKey) res = `${namespace}${nsSeparator}${key}`;
				if ((usedKey || usedDefault) && this.options.parseMissingKeyHandler) res = this.options.parseMissingKeyHandler(this.options.appendNamespaceToMissingKey ? `${namespace}${nsSeparator}${key}` : key, usedDefault ? res : void 0, opt);
			}
			if (returnDetails) {
				resolved.res = res;
				resolved.usedParams = this.getUsedParamsDetails(opt);
				return resolved;
			}
			return res;
		}
		extendTranslation(res, key, opt, resolved, lastKey) {
			if (this.i18nFormat?.parse) res = this.i18nFormat.parse(res, {
				...this.options.interpolation.defaultVariables,
				...opt
			}, opt.lng || this.language || resolved.usedLng, resolved.usedNS, resolved.usedKey, { resolved });
			else if (!opt.skipInterpolation) {
				if (opt.interpolation) this.interpolator.init({
					...opt,
					interpolation: {
						...this.options.interpolation,
						...opt.interpolation
					}
				});
				const skipOnVariables = isString(res) && (opt?.interpolation?.skipOnVariables !== void 0 ? opt.interpolation.skipOnVariables : this.options.interpolation.skipOnVariables);
				let nestBef;
				if (skipOnVariables) {
					const nb = res.includes(this.interpolator.nestingPrefixText) ? res.match(this.interpolator.nestingRegexp) : null;
					nestBef = nb && nb.length;
				}
				let data = opt.replace && !isString(opt.replace) ? opt.replace : opt;
				if (this.options.interpolation.defaultVariables) data = {
					...this.options.interpolation.defaultVariables,
					...data
				};
				res = this.interpolator.interpolate(res, data, opt.lng || this.language || resolved.usedLng, opt);
				if (skipOnVariables) {
					const na = res.includes(this.interpolator.nestingPrefixText) ? res.match(this.interpolator.nestingRegexp) : null;
					const nestAft = na && na.length;
					if (nestBef < nestAft) opt.nest = false;
				}
				if (!opt.lng && resolved && resolved.res) opt.lng = this.language || resolved.usedLng;
				if (opt.nest !== false) res = this.interpolator.nest(res, (...args) => {
					if (lastKey?.[0] === args[0] && !opt.context) {
						this.logger.warn(`It seems you are nesting recursively key: ${args[0]} in key: ${key[0]}`);
						return null;
					}
					return this.translate(...args, key);
				}, opt);
				if (opt.interpolation) this.interpolator.reset();
			}
			const postProcess = opt.postProcess || this.options.postProcess;
			const postProcessorNames = isString(postProcess) ? [postProcess] : postProcess;
			if (res != null && postProcessorNames?.length && opt.applyPostProcessor !== false) {
				const ppOptions = this.options?.postProcessPassResolved ? {
					i18nResolved: {
						...resolved,
						usedParams: this.getUsedParamsDetails(opt)
					},
					...opt
				} : opt;
				postProcessorNames.forEach((name) => {
					const processor = this.postProcessors?.[name];
					if (!processor) {
						this.logger.once(`postProcess:${name}`, "warn", `postProcess: '${name}' is not registered on this i18next instance; call use() with it on this instance`);
						return;
					}
					res = processor.process(res, key, ppOptions, this) ?? res;
				});
			}
			return res;
		}
		resolve(keys, opt = {}) {
			let found;
			let usedKey;
			let exactUsedKey;
			let usedLng;
			let usedNS;
			if (isString(keys)) keys = [keys];
			if (Array.isArray(keys)) keys = keys.map((k) => typeof k === "function" ? keysFromSelector(k, {
				...this.options,
				...opt
			}) : k);
			keys.forEach((k) => {
				if (this.isValidLookup(found)) return;
				const extracted = this.extractFromKey(k, opt);
				const key = extracted.key;
				usedKey = key;
				let namespaces = extracted.namespaces;
				if (this.options.fallbackNS) namespaces = namespaces.concat(this.options.fallbackNS);
				const needsPluralHandling = opt.count !== void 0 && !isString(opt.count);
				const needsZeroSuffixLookup = needsPluralHandling && !opt.ordinal && opt.count === 0;
				const needsContextHandling = opt.context !== void 0 && (isString(opt.context) || typeof opt.context === "number") && opt.context !== "";
				const codes = opt.lngs ? opt.lngs : this.languageUtils.toResolveHierarchy(opt.lng || this.language, opt.fallbackLng);
				namespaces.forEach((ns) => {
					if (this.isValidLookup(found)) return;
					usedNS = ns;
					if (!this.checkedLoadedFor[`${codes[0]}-${ns}`] && this.utils?.hasLoadedNamespace && !this.utils?.hasLoadedNamespace(usedNS)) {
						this.checkedLoadedFor[`${codes[0]}-${ns}`] = true;
						this.logger.warn(`key "${usedKey}" for languages "${codes.join(", ")}" won't get resolved as namespace "${usedNS}" was not yet loaded`, "This means something IS WRONG in your setup. You access the t function before i18next.init / i18next.loadNamespace / i18next.changeLanguage was done. Wait for the callback or Promise to resolve before accessing it!!!");
					}
					codes.forEach((code) => {
						if (this.isValidLookup(found)) return;
						usedLng = code;
						const finalKeys = [key];
						if (this.i18nFormat?.addLookupKeys) this.i18nFormat.addLookupKeys(finalKeys, key, code, ns, opt);
						else {
							let pluralSuffix;
							if (needsPluralHandling) pluralSuffix = this.pluralResolver.getSuffix(code, opt.count, opt);
							const zeroSuffix = `${this.options.pluralSeparator}zero`;
							const ordinalPrefix = `${this.options.pluralSeparator}ordinal${this.options.pluralSeparator}`;
							if (needsPluralHandling) {
								if (opt.ordinal && pluralSuffix.startsWith(ordinalPrefix)) finalKeys.push(key + pluralSuffix.replace(ordinalPrefix, this.options.pluralSeparator));
								finalKeys.push(key + pluralSuffix);
								if (needsZeroSuffixLookup) finalKeys.push(key + zeroSuffix);
							}
							if (needsContextHandling) {
								const contextKey = `${key}${this.options.contextSeparator || "_"}${opt.context}`;
								finalKeys.push(contextKey);
								if (needsPluralHandling) {
									if (opt.ordinal && pluralSuffix.startsWith(ordinalPrefix)) finalKeys.push(contextKey + pluralSuffix.replace(ordinalPrefix, this.options.pluralSeparator));
									finalKeys.push(contextKey + pluralSuffix);
									if (needsZeroSuffixLookup) finalKeys.push(contextKey + zeroSuffix);
								}
							}
							if (needsPluralHandling) {
								const otherSuffix = `${opt.ordinal ? ordinalPrefix : this.options.pluralSeparator}other`;
								if (pluralSuffix !== otherSuffix) {
									if (needsContextHandling) finalKeys.unshift(`${key}${this.options.contextSeparator || "_"}${opt.context}${otherSuffix}`);
									finalKeys.unshift(key + otherSuffix);
								}
							}
						}
						let possibleKey;
						while (possibleKey = finalKeys.pop()) if (!this.isValidLookup(found)) {
							exactUsedKey = possibleKey;
							found = this.getResource(code, ns, possibleKey, opt);
						}
					});
				});
			});
			return {
				res: found,
				usedKey,
				exactUsedKey,
				usedLng,
				usedNS
			};
		}
		isValidLookup(res) {
			return res !== void 0 && !(!this.options.returnNull && res === null) && !(!this.options.returnEmptyString && res === "");
		}
		getResource(code, ns, key, options = {}) {
			if (this.i18nFormat?.getResource) return this.i18nFormat.getResource(code, ns, key, options);
			return this.resourceStore.getResource(code, ns, key, options);
		}
		getUsedParamsDetails(options = {}) {
			const optionsKeys = [
				"defaultValue",
				"ordinal",
				"context",
				"replace",
				"lng",
				"lngs",
				"fallbackLng",
				"ns",
				"keySeparator",
				"nsSeparator",
				"returnObjects",
				"returnDetails",
				"joinArrays",
				"postProcess",
				"interpolation"
			];
			const useOptionsReplaceForData = options.replace && !isString(options.replace);
			let data = useOptionsReplaceForData ? options.replace : options;
			if (useOptionsReplaceForData && typeof options.count !== "undefined") data = {
				...data,
				count: options.count
			};
			if (this.options.interpolation.defaultVariables) data = {
				...this.options.interpolation.defaultVariables,
				...data
			};
			if (!useOptionsReplaceForData) {
				data = { ...data };
				for (const key of optionsKeys) delete data[key];
			}
			return data;
		}
		static hasDefaultValue(options) {
			const prefix = "defaultValue";
			for (const option in options) if (Object.prototype.hasOwnProperty.call(options, option) && option.startsWith(prefix) && void 0 !== options[option]) return true;
			return false;
		}
	};
	var LanguageUtil = class {
		constructor(options, logger = baseLogger) {
			this.options = options;
			this.supportedLngs = this.options.supportedLngs || false;
			this.logger = logger.create("languageUtils");
			this.resolveHierarchyCache = {};
			this.formattedCodes = /* @__PURE__ */ new Map();
		}
		clearCache() {
			this.resolveHierarchyCache = {};
			this.formattedCodes.clear();
		}
		getScriptPartFromCode(code) {
			code = getCleanedCode(code);
			if (!code || !code.includes("-")) return null;
			const p = code.split("-");
			if (p.length === 2) return null;
			p.pop();
			if (p[p.length - 1].toLowerCase() === "x") return null;
			return this.formatLanguageCode(p.join("-"));
		}
		getLanguagePartFromCode(code) {
			code = getCleanedCode(code);
			if (!code) return code;
			if (!code.includes("-")) return this.formatLanguageCode(code);
			const p = code.split("-");
			return this.formatLanguageCode(p[0]);
		}
		formatLanguageCode(code) {
			if (!isString(code)) return code;
			let formatted = this.formattedCodes.get(code);
			if (formatted !== void 0) return formatted;
			formatted = this.formatUncached(code);
			if (this.formattedCodes.size >= 1e3) this.formattedCodes.clear();
			this.formattedCodes.set(code, formatted);
			return formatted;
		}
		formatUncached(code) {
			const hasSubtags = code.includes("-");
			if (hasSubtags || this.options.cleanCode !== false) {
				let canonical;
				try {
					canonical = Intl.getCanonicalLocales(code)[0];
				} catch (e) {}
				if (canonical && (hasSubtags || canonical.toLowerCase() === code.toLowerCase())) return this.options.lowerCaseLng ? canonical.toLowerCase() : canonical;
				if (canonical) return code.toLowerCase();
			}
			return this.options.lowerCaseLng || this.options.cleanCode && !hasSubtags ? code.toLowerCase() : code;
		}
		isSupportedCode(code) {
			if (this.options.load === "languageOnly" || this.options.nonExplicitSupportedLngs) code = this.getLanguagePartFromCode(code);
			if (!this.supportedLngs || !this.supportedLngs.length) return true;
			if (!Array.isArray(this.supportedLngs)) return this.supportedLngs.includes(code);
			const formatted = this.formatLanguageCode(code);
			return this.supportedLngs.some((supportedLng) => this.formatLanguageCode(supportedLng) === formatted);
		}
		getBestMatchFromCodes(codes) {
			if (!codes) return null;
			let found;
			codes.forEach((code) => {
				if (found) return;
				const cleanedLng = this.formatLanguageCode(code);
				if (!this.options.supportedLngs || this.isSupportedCode(cleanedLng)) found = cleanedLng;
			});
			if (!found && this.options.supportedLngs) codes.forEach((code) => {
				if (found) return;
				const lngScOnly = this.getScriptPartFromCode(code);
				if (this.isSupportedCode(lngScOnly)) return found = lngScOnly;
				const lngOnly = this.getLanguagePartFromCode(code);
				if (this.isSupportedCode(lngOnly)) return found = lngOnly;
				found = this.options.supportedLngs.map((supportedLng) => this.formatLanguageCode(supportedLng)).find((supportedLng) => {
					if (supportedLng === lngOnly) return true;
					if (!supportedLng.includes("-") && !lngOnly.includes("-")) return false;
					if (supportedLng.includes("-") && !lngOnly.includes("-") && supportedLng.slice(0, supportedLng.indexOf("-")) === lngOnly) return true;
					return false;
				});
			});
			if (!found) found = this.getFallbackCodes(this.options.fallbackLng)[0];
			return found;
		}
		getFallbackCodes(fallbacks, code) {
			if (!fallbacks) return [];
			if (typeof fallbacks === "function") fallbacks = fallbacks(code);
			if (isString(fallbacks)) fallbacks = [fallbacks];
			if (Array.isArray(fallbacks)) return fallbacks;
			const getOwnFallback = (key) => Object.prototype.hasOwnProperty.call(fallbacks, key) ? fallbacks[key] : void 0;
			if (!code) return getOwnFallback("default") || [];
			let found = getOwnFallback(code);
			if (!found) found = getOwnFallback(this.getScriptPartFromCode(code));
			if (!found) found = getOwnFallback(this.formatLanguageCode(code));
			if (!found) found = getOwnFallback(this.getLanguagePartFromCode(code));
			if (!found) found = getOwnFallback("default");
			return found || [];
		}
		toResolveHierarchy(code, fallbackCode) {
			const fallbackLng = this.options.fallbackLng;
			const fallbackLngKey = Array.isArray(fallbackLng) ? fallbackLng.join("|") : fallbackLng;
			if (fallbackLngKey !== this._cachedFallbackLng) {
				this.resolveHierarchyCache = {};
				this._cachedFallbackLng = fallbackLngKey;
			}
			const hasCacheableFallback = fallbackCode === void 0 || fallbackCode === false || isString(fallbackCode);
			const usesUncacheableOptionsFallback = fallbackCode === void 0 && typeof this.options.fallbackLng === "function";
			const cacheable = isString(code) && hasCacheableFallback && !usesUncacheableOptionsFallback;
			let cacheKey = null;
			if (cacheable) {
				let fallbackCacheKey;
				if (fallbackCode === void 0) fallbackCacheKey = "undefined";
				else if (fallbackCode === false) fallbackCacheKey = "boolean:false";
				else fallbackCacheKey = `string:${fallbackCode}`;
				cacheKey = `${code.length}:${code}|${fallbackCacheKey}`;
			}
			if (cacheKey !== null) {
				const cached = this.resolveHierarchyCache[cacheKey];
				if (cached !== void 0) return cached.slice();
			}
			const fallbackCodes = this.getFallbackCodes((fallbackCode === false ? [] : fallbackCode) || this.options.fallbackLng || [], code);
			const codes = [];
			const addCode = (c) => {
				if (!c) return;
				if (this.isSupportedCode(c)) codes.push(c);
				else this.logger.warn(`rejecting language code not found in supportedLngs: ${c}`);
			};
			if (isString(code) && (code.includes("-") || code.includes("_"))) {
				if (this.options.load !== "languageOnly") addCode(this.formatLanguageCode(code));
				if (this.options.load !== "languageOnly" && this.options.load !== "currentOnly") addCode(this.getScriptPartFromCode(code));
				if (this.options.load !== "currentOnly") addCode(this.getLanguagePartFromCode(code));
			} else if (isString(code)) addCode(this.formatLanguageCode(code));
			fallbackCodes.forEach((fc) => {
				const formattedFc = this.formatLanguageCode(fc);
				if (!codes.includes(formattedFc)) addCode(formattedFc);
			});
			if (cacheKey !== null) {
				if (Object.keys(this.resolveHierarchyCache).length >= 1e3) this.resolveHierarchyCache = {};
				this.resolveHierarchyCache[cacheKey] = codes;
				return codes.slice();
			}
			return codes;
		}
	};
	var suffixesOrder = {
		zero: 0,
		one: 1,
		two: 2,
		few: 3,
		many: 4,
		other: 5
	};
	var dummyRule = {
		select: (count) => count === 1 ? "one" : "other",
		resolvedOptions: () => ({ pluralCategories: ["one", "other"] })
	};
	var PluralResolver = class {
		constructor(languageUtils, options = {}, logger = baseLogger) {
			this.languageUtils = languageUtils;
			this.options = options;
			this.logger = logger.create("pluralResolver");
			this.pluralRulesCache = {};
		}
		clearCache() {
			this.pluralRulesCache = {};
		}
		getRule(code, options = {}) {
			const cleanedCode = getCleanedCode(code === "dev" ? "en" : code);
			const type = options.ordinal ? "ordinal" : "cardinal";
			const cacheKey = JSON.stringify({
				cleanedCode,
				type
			});
			if (cacheKey in this.pluralRulesCache) return this.pluralRulesCache[cacheKey];
			let rule;
			try {
				rule = new Intl.PluralRules(cleanedCode, { type });
			} catch (err) {
				if (typeof Intl === "undefined") {
					this.logger.error("No Intl support, please use an Intl polyfill!");
					return dummyRule;
				}
				if (!code.match(/-|_/)) return dummyRule;
				const lngPart = this.languageUtils.getLanguagePartFromCode(code);
				rule = this.getRule(lngPart, options);
			}
			if (Object.keys(this.pluralRulesCache).length >= 1e3) this.pluralRulesCache = {};
			this.pluralRulesCache[cacheKey] = rule;
			return rule;
		}
		needsPlural(code, options = {}) {
			let rule = this.getRule(code, options);
			if (!rule) rule = this.getRule("dev", options);
			return rule?.resolvedOptions().pluralCategories.length > 1;
		}
		getPluralFormsOfKey(code, key, options = {}) {
			return this.getSuffixes(code, options).map((suffix) => `${key}${suffix}`);
		}
		getSuffixes(code, options = {}) {
			let rule = this.getRule(code, options);
			if (!rule) rule = this.getRule("dev", options);
			if (!rule) return [];
			return rule.resolvedOptions().pluralCategories.sort((pluralCategory1, pluralCategory2) => suffixesOrder[pluralCategory1] - suffixesOrder[pluralCategory2]).map((pluralCategory) => `${this.options.prepend}${options.ordinal ? `ordinal${this.options.prepend}` : ""}${pluralCategory}`);
		}
		getSuffix(code, count, options = {}) {
			const rule = this.getRule(code, options);
			if (rule) return `${this.options.prepend}${options.ordinal ? `ordinal${this.options.prepend}` : ""}${rule.select(count)}`;
			this.logger.warn(`no plural rule found for: ${code}`);
			return this.getSuffix("dev", count, options);
		}
	};
	var deepFindWithDefaults = (data, defaultData, key, keySeparator = ".", ignoreJSONStructure = true) => {
		let path = getPathWithDefaults(data, defaultData, key);
		if (path == null && ignoreJSONStructure && isString(key)) {
			path = deepFind(data, key, keySeparator);
			if (path === void 0) path = deepFind(defaultData, key, keySeparator);
		}
		return path;
	};
	var escapeNestingOptionsValue = (value) => makeString(value).replace(/["'\\&<>\u0000-\u001f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
	var Interpolator = class {
		constructor(options = {}, logger = baseLogger) {
			this.logger = logger.create("interpolator");
			this.options = options;
			this.format = options?.interpolation?.format || ((value) => value);
			this.init(options);
		}
		init(options = {}) {
			if (!options.interpolation) options.interpolation = { escapeValue: true };
			const { escape: escape$1, escapeValue, useRawValueToEscape, prefix, suffix, formatSeparator, unescapeSuffix, unescapePrefix, nestingPrefix, nestingSuffix, nestingOptionsSeparator, maxReplaces, alwaysFormat } = options.interpolation;
			this.escape = escape$1 !== void 0 ? escape$1 : escape;
			this.escapeValue = escapeValue !== void 0 ? escapeValue : true;
			this.useRawValueToEscape = useRawValueToEscape !== void 0 ? useRawValueToEscape : false;
			this.prefix = prefix ? regexEscape(prefix) : "{{";
			this.suffix = suffix ? regexEscape(suffix) : "}}";
			this.formatSeparator = formatSeparator || ",";
			this.unescapePrefix = unescapeSuffix ? "" : unescapePrefix ? regexEscape(unescapePrefix) : "-";
			this.unescapeSuffix = this.unescapePrefix ? "" : unescapeSuffix ? regexEscape(unescapeSuffix) : "";
			this.prefixText = prefix || "{{";
			this.nestingPrefixText = nestingPrefix || "$t(";
			this.nestingPrefix = regexEscape(nestingPrefix || "$t(");
			this.nestingSuffix = regexEscape(nestingSuffix || ")");
			this.nestingOptionsSeparator = nestingOptionsSeparator || ",";
			this.maxReplaces = maxReplaces || 1e3;
			this.alwaysFormat = alwaysFormat !== void 0 ? alwaysFormat : false;
			this.resetRegExp();
		}
		reset() {
			if (this.options) this.init(this.options);
		}
		resetRegExp() {
			const getOrResetRegExp = (existingRegExp, pattern) => {
				if (existingRegExp?.source === pattern) {
					existingRegExp.lastIndex = 0;
					return existingRegExp;
				}
				return new RegExp(pattern, "g");
			};
			this.regexp = getOrResetRegExp(this.regexp, `${this.prefix}(.+?)${this.suffix}`);
			this.regexpUnescape = getOrResetRegExp(this.regexpUnescape, `${this.prefix}${this.unescapePrefix}(.+?)${this.unescapeSuffix}${this.suffix}`);
			this.nestingRegexp = getOrResetRegExp(this.nestingRegexp, `${this.nestingPrefix}((?:[^()"']|"[^"]*"|'[^']*'|\\((?:[^()"']|"[^"]*"|'[^']*')*\\))*?)${this.nestingSuffix}`);
		}
		interpolate(str, data, lng, options, escape) {
			let match;
			let value;
			let replaces;
			const original = str;
			const defaultData = this.options && this.options.interpolation && this.options.interpolation.defaultVariables || {};
			const handleFormat = (key) => {
				if (!key.includes(this.formatSeparator)) {
					const path = deepFindWithDefaults(data, defaultData, key, this.options.keySeparator, this.options.ignoreJSONStructure);
					return this.alwaysFormat ? this.format(path, void 0, lng, {
						...options,
						...data,
						interpolationkey: key
					}) : path;
				}
				const p = key.split(this.formatSeparator);
				const k = p.shift().trim();
				const f = p.join(this.formatSeparator).trim();
				return this.format(deepFindWithDefaults(data, defaultData, k, this.options.keySeparator, this.options.ignoreJSONStructure), f, lng, {
					...options,
					...data,
					interpolationkey: k
				});
			};
			this.resetRegExp();
			if (typeof str === "string" && /\$t\([^)]*\{[^}]*\{\{-/.test(str)) this.logger.warn("nesting options string contains a variable inserted unescaped with {{- }}: if its value is attacker-controlled it can inject additional nesting options (e.g. redirect lng/ns). Use {{var}} there, which is escaped for the options, or sanitise untrusted input before passing it to t().");
			const missingInterpolationHandler = options?.missingInterpolationHandler || this.options.missingInterpolationHandler;
			const skipOnVariables = options?.interpolation?.skipOnVariables !== void 0 ? options.interpolation.skipOnVariables : this.options.interpolation.skipOnVariables;
			if (isString(str) && !str.includes(this.prefixText)) return str;
			if (!escape) {
				escape = (val) => this.escapeValue ? this.escape(val) : val;
				if (isString(str) && str.includes(this.nestingPrefixText)) {
					const nestingRegexp = new RegExp(this.nestingRegexp);
					const optionsRegexp = new RegExp(`${regexEscape(this.nestingOptionsSeparator)}[ ]*{`);
					let out = "";
					let lastEnd = 0;
					let nesting;
					while (nesting = nestingRegexp.exec(str)) {
						const inner = nesting.index + this.nestingPrefixText.length;
						const opts = optionsRegexp.exec(nesting[1]);
						const start = opts ? inner + opts.index + opts[0].length - 1 : -1;
						const end = inner + nesting[1].lastIndexOf("}") + 1;
						if (start !== -1 && end > start && !str.startsWith(this.prefixText, start)) {
							out += this.interpolate(str.slice(lastEnd, start), data, lng, options, escape) + str.slice(start, end);
							lastEnd = end;
						}
					}
					if (lastEnd) return out + this.interpolate(str.slice(lastEnd), data, lng, options, escape);
				}
			}
			const todos = [{
				regex: this.regexpUnescape,
				safeValue: (val) => val
			}, {
				regex: this.regexp,
				safeValue: escape
			}];
			const unescapedValues = [];
			let shift = 0;
			todos.forEach((todo) => {
				replaces = 0;
				while (match = todo.regex.exec(str)) {
					const at = match.index - shift;
					const written = unescapedValues.find(([start, end]) => at >= start && at < end);
					if (written) {
						todo.regex.lastIndex = written[1] + shift;
						continue;
					}
					const matchedVar = match[1].trim();
					value = handleFormat(matchedVar);
					if (value === void 0) {
						if (typeof missingInterpolationHandler === "function") {
							const temp = missingInterpolationHandler(str, match, options);
							value = isString(temp) ? temp : "";
						} else if (options && Object.prototype.hasOwnProperty.call(options, matchedVar.split(this.formatSeparator)[0].trim())) value = "";
						else if (skipOnVariables) {
							if (this.logger.debug) this.logger.once(`${original}\u0000${match[0]}`, "warn", `missed to pass in variable ${matchedVar} for interpolating ${original}`);
							value = match[0];
							continue;
						} else {
							this.logger.warn(`missed to pass in variable ${matchedVar} for interpolating ${str}`);
							value = "";
						}
					} else if (!isString(value) && !this.useRawValueToEscape) value = makeString(value);
					const safeValue = makeString(todo.safeValue(value));
					str = str.slice(0, match.index) + safeValue + str.slice(match.index + match[0].length);
					if (skipOnVariables) {
						if (todo.regex === this.regexpUnescape) unescapedValues.push([match.index, match.index + safeValue.length]);
						else shift += safeValue.length - match[0].length;
						todo.regex.lastIndex += safeValue.length;
						todo.regex.lastIndex -= match[0].length;
					} else todo.regex.lastIndex = 0;
					replaces++;
					if (replaces >= this.maxReplaces) break;
				}
			});
			return str;
		}
		nest(str, fc, options = {}) {
			let match;
			let value;
			let clonedOptions;
			const handleHasOptions = (key, inheritedOptions) => {
				const sep = this.nestingOptionsSeparator;
				if (!key.includes(sep)) return key;
				const c = key.split(new RegExp(`${regexEscape(sep)}[ ]*{`));
				const template = `{${c[1]}`;
				key = c[0];
				let optionsString;
				const parse = (escape) => {
					optionsString = this.interpolate(template, inheritedOptions, options.lng, options, escape);
					const matchedSingleQuotes = optionsString.match(/'/g);
					const matchedDoubleQuotes = optionsString.match(/"/g);
					if ((matchedSingleQuotes?.length ?? 0) % 2 === 0 && !matchedDoubleQuotes || (matchedDoubleQuotes?.length ?? 0) % 2 !== 0) optionsString = optionsString.replace(/'/g, "\"");
					return JSON.parse(optionsString);
				};
				try {
					const parsed = parse(escapeNestingOptionsValue);
					const verbatim = this.escapeValue ? Object.keys(parsed).filter((k) => k.startsWith("defaultValue") || k === "joinArrays") : [];
					if (verbatim.length) {
						const escaped = parse((val) => escapeNestingOptionsValue(this.escape(val)));
						verbatim.forEach((k) => {
							parsed[k] = escaped[k];
						});
					}
					clonedOptions = inheritedOptions ? {
						...inheritedOptions,
						...parsed
					} : parsed;
				} catch (e) {
					this.logger.warn(`failed parsing options string in nesting for key ${key}`, e);
					return `${key}${sep}${optionsString}`;
				}
				if (clonedOptions.defaultValue && clonedOptions.defaultValue.includes(this.prefix)) delete clonedOptions.defaultValue;
				return key;
			};
			if (isString(str) && !str.includes(this.nestingPrefixText)) return str;
			const nestingRegexp = new RegExp(this.nestingRegexp);
			let out = "";
			let lastEnd = 0;
			while (match = nestingRegexp.exec(str)) {
				let formatters = [];
				clonedOptions = { ...options };
				clonedOptions = clonedOptions.replace && !isString(clonedOptions.replace) ? clonedOptions.replace : clonedOptions;
				clonedOptions.applyPostProcessor = false;
				delete clonedOptions.defaultValue;
				const keyEndIndex = /{.*}/s.test(match[1]) ? match[1].lastIndexOf("}") + 1 : match[1].indexOf(this.formatSeparator);
				if (keyEndIndex !== -1) {
					formatters = match[1].slice(keyEndIndex).split(this.formatSeparator).map((elem) => elem.trim()).filter(Boolean);
					match[1] = match[1].slice(0, keyEndIndex);
				}
				value = fc(handleHasOptions.call(this, match[1].trim(), clonedOptions), clonedOptions);
				if (value && match[0] === str && !isString(value)) return value;
				if (!isString(value)) value = makeString(value);
				if (!value) {
					this.logger.warn(`missed to resolve ${match[1]} for nesting ${str}`);
					value = "";
				}
				if (formatters.length) value = formatters.reduce((v, f) => this.format(v, f, options.lng, {
					...options,
					interpolationkey: match[1].trim()
				}), value.trim());
				out += str.slice(lastEnd, match.index) + makeString(value);
				lastEnd = nestingRegexp.lastIndex;
				this.regexp.lastIndex = 0;
			}
			return lastEnd ? out + str.slice(lastEnd) : str;
		}
	};
	var parseFormatStr = (formatStr) => {
		let formatName = formatStr.toLowerCase().trim();
		const formatOptions = {};
		if (formatStr.includes("(")) {
			const p = formatStr.split("(");
			formatName = p[0].toLowerCase().trim();
			const optStr = p[1].slice(0, -1);
			if (formatName === "currency" && !optStr.includes(":")) {
				if (!formatOptions.currency) formatOptions.currency = optStr.trim();
			} else if (formatName === "relativetime" && !optStr.includes(":")) {
				if (!formatOptions.range) formatOptions.range = optStr.trim();
			} else optStr.split(";").forEach((opt) => {
				if (opt) {
					const [key, ...rest] = opt.split(":");
					const val = rest.join(":").trim().replace(/^'+|'+$/g, "");
					const trimmedKey = key.trim();
					if (!formatOptions[trimmedKey]) formatOptions[trimmedKey] = val;
					if (val === "false") formatOptions[trimmedKey] = false;
					if (val === "true") formatOptions[trimmedKey] = true;
					if (!isNaN(val)) formatOptions[trimmedKey] = parseInt(val, 10);
				}
			});
		}
		return {
			formatName,
			formatOptions
		};
	};
	var cachedFormattersLimit = 1e3;
	var createCachedFormatter = (fn) => {
		const cache = /* @__PURE__ */ new Map();
		return (v, l, o) => {
			let optForCache = o;
			if (o && o.interpolationkey && o.formatParams && o.formatParams[o.interpolationkey] && o[o.interpolationkey]) optForCache = {
				...optForCache,
				[o.interpolationkey]: void 0
			};
			let key;
			try {
				key = l + JSON.stringify(optForCache);
			} catch (e) {
				return fn(getCleanedCode(l), o)(v);
			}
			let frm = cache.get(key);
			if (!frm) {
				frm = fn(getCleanedCode(l), o);
				if (cache.size >= cachedFormattersLimit) cache.delete(cache.keys().next().value);
				cache.set(key, frm);
			}
			return frm(v);
		};
	};
	var createNonCachedFormatter = (fn) => (v, l, o) => fn(getCleanedCode(l), o)(v);
	var Formatter = class {
		constructor(options = {}) {
			this.logger = baseLogger.create("formatter");
			this.options = options;
			this.init(options);
		}
		init(services, options = { interpolation: {} }) {
			if (services?.logger?.create) this.logger = services.logger.create("formatter");
			this.formatSeparator = options.interpolation.formatSeparator || ",";
			const cf = options.cacheInBuiltFormats ? createCachedFormatter : createNonCachedFormatter;
			this.formats = {
				number: cf((lng, opt) => {
					const formatter = new Intl.NumberFormat(lng, { ...opt });
					return (val) => formatter.format(val);
				}),
				currency: cf((lng, opt) => {
					const formatter = new Intl.NumberFormat(lng, {
						...opt,
						style: "currency"
					});
					return (val) => formatter.format(val);
				}),
				datetime: cf((lng, opt) => {
					const formatter = new Intl.DateTimeFormat(lng, { ...opt });
					return (val) => formatter.format(val);
				}),
				relativetime: cf((lng, opt) => {
					const formatter = new Intl.RelativeTimeFormat(lng, { ...opt });
					return (val) => formatter.format(val, opt.range || "day");
				}),
				list: cf((lng, opt) => {
					const formatter = new Intl.ListFormat(lng, { ...opt });
					return (val) => formatter.format(val);
				})
			};
		}
		add(name, fc) {
			this.formats[name.toLowerCase().trim()] = fc;
		}
		addCached(name, fc) {
			this.formats[name.toLowerCase().trim()] = createCachedFormatter(fc);
		}
		format(value, format, lng, options = {}) {
			if (!format) return value;
			if (value == null) return value;
			const rawFormats = format.split(this.formatSeparator);
			const formats = [];
			for (let i = 0; i < rawFormats.length; i++) {
				let f = rawFormats[i];
				while (f.indexOf("(") > -1 && !f.includes(")") && i + 1 < rawFormats.length) f = `${f}${this.formatSeparator}${rawFormats[++i]}`;
				formats.push(f);
			}
			return formats.reduce((mem, f) => {
				const { formatName, formatOptions } = parseFormatStr(f);
				if (this.formats[formatName]) {
					let formatted = mem;
					try {
						const valOptions = options?.formatParams?.[options.interpolationkey] || {};
						const l = valOptions.locale || valOptions.lng || options.locale || options.lng || lng;
						formatted = this.formats[formatName](mem, l, {
							...formatOptions,
							...options,
							...valOptions
						});
					} catch (error) {
						this.logger.warn(error);
					}
					return formatted;
				} else this.logger.warn(`there was no format function for ${formatName}`);
				return mem;
			}, value);
		}
	};
	var maxFailedLoads = 1e3;
	var removePending = (q, name) => {
		if (q.pending[name] !== void 0) {
			delete q.pending[name];
			q.pendingCount--;
		}
	};
	var Connector = class extends EventEmitter {
		constructor(backend, store, services, options = {}) {
			super();
			this.backend = backend;
			this.store = store;
			this.services = services;
			this.languageUtils = services.languageUtils;
			this.options = options;
			this.logger = (services.logger || baseLogger).create("backendConnector");
			this.waitingReads = [];
			this.maxParallelReads = options.maxParallelReads || 10;
			this.readingCalls = 0;
			this.maxRetries = options.maxRetries >= 0 ? options.maxRetries : 5;
			this.retryTimeout = options.retryTimeout >= 1 ? options.retryTimeout : 350;
			this.state = {};
			this.failed = /* @__PURE__ */ new Set();
			this.queue = [];
			this.backend?.init?.(services, options.backend, options);
			this.callbackApi = callbackApiOf(this.backend);
			if (this.backend && this.callbackApi === void 0 && (this.backend.read || this.backend.create)) this.logger.deprecate("backend: set callbackApi to declare the calling convention (true: read(language, namespace, callback) and create(languages, namespace, key, fallbackValue, callback, options); false: both return a promise or a value); guessing it from the number of parameters is deprecated");
		}
		queueLoad(languages, namespaces, options, callback) {
			const toLoad = {};
			const pending = {};
			const toLoadLanguages = {};
			const toLoadNamespaces = {};
			languages.forEach((lng) => {
				let hasAllNamespaces = true;
				namespaces.forEach((ns) => {
					const name = `${lng}|${ns}`;
					if (!options.reload && this.store.hasResourceBundle(lng, ns)) this.state[name] = 2;
					else if (!options.reload && this.state[name] < 0);
					else if (this.state[name] === 1) {
						if (pending[name] === void 0) pending[name] = true;
					} else {
						this.state[name] = 1;
						hasAllNamespaces = false;
						if (pending[name] === void 0) pending[name] = true;
						if (toLoad[name] === void 0) toLoad[name] = true;
						if (toLoadNamespaces[ns] === void 0) toLoadNamespaces[ns] = true;
					}
				});
				if (!hasAllNamespaces) toLoadLanguages[lng] = true;
			});
			if (Object.keys(toLoad).length || Object.keys(pending).length) this.queue.push({
				pending,
				pendingCount: Object.keys(pending).length,
				loaded: {},
				errors: [],
				callback
			});
			return {
				toLoad: Object.keys(toLoad),
				pending: Object.keys(pending),
				toLoadLanguages: Object.keys(toLoadLanguages),
				toLoadNamespaces: Object.keys(toLoadNamespaces)
			};
		}
		loaded(name, err, data) {
			const s = name.split("|");
			const lng = s[0];
			const ns = s[1];
			if (err) this.emit("failedLoading", lng, ns, err);
			if (!err && data) this.store.addResourceBundle(lng, ns, data, void 0, void 0, { skipCopy: true });
			this.state[name] = err ? -1 : 2;
			if (err && data) this.state[name] = 0;
			this.failed.delete(name);
			if (err) {
				this.failed.add(name);
				if (this.failed.size > maxFailedLoads) {
					const oldest = this.failed.values().next().value;
					this.failed.delete(oldest);
					if (this.state[oldest] < 1) delete this.state[oldest];
				}
			}
			const loaded = {};
			const thrown = [];
			this.queue.forEach((q) => {
				pushPath(q.loaded, [lng], ns);
				removePending(q, name);
				if (err) q.errors.push(err);
				if (q.pendingCount === 0 && !q.done) {
					Object.keys(q.loaded).forEach((l) => {
						if (!Object.prototype.hasOwnProperty.call(loaded, l)) loaded[l] = {};
						const loadedKeys = q.loaded[l];
						if (loadedKeys.length) loadedKeys.forEach((n) => {
							if (loaded[l][n] === void 0) loaded[l][n] = true;
						});
					});
					q.done = true;
					try {
						if (q.errors.length) q.callback(q.errors);
						else q.callback();
					} catch (e) {
						thrown.push(e);
					}
				}
			});
			this.queue = this.queue.filter((q) => !q.done);
			this.emit("loaded", loaded);
			if (thrown.length) throw thrown[0];
		}
		read(lng, ns, fcName, tried = 0, wait = this.retryTimeout, callback) {
			if (!lng.length) return callback(null, {});
			if (this.readingCalls >= this.maxParallelReads) {
				this.waitingReads.push({
					lng,
					ns,
					fcName,
					tried,
					wait,
					callback
				});
				return;
			}
			this.readingCalls++;
			const resolver = (err, data) => {
				this.readingCalls--;
				if (this.waitingReads.length > 0) {
					const next = this.waitingReads.shift();
					this.read(next.lng, next.ns, next.fcName, next.tried, next.wait, next.callback);
				}
				if (err && data && tried < this.maxRetries) {
					setTimeout(() => {
						this.read(lng, ns, fcName, tried + 1, wait * 2, callback);
					}, wait);
					return;
				}
				callback(err, data);
			};
			const fc = this.backend[fcName].bind(this.backend);
			if (this.callbackApi === false || this.callbackApi === void 0 && fc.length === 2) {
				let r;
				try {
					r = fc(lng, ns);
				} catch (err) {
					resolver(err);
					return;
				}
				if (r && typeof r.then === "function") r.then((data) => resolver(null, data), resolver);
				else resolver(null, r);
				return;
			}
			return fc(lng, ns, resolver);
		}
		prepareLoading(languages, namespaces, options = {}, callback) {
			if (!this.backend) {
				this.logger.warn("No backend was added via i18next.use. Will not load resources.");
				return callback && callback();
			}
			if (isString(languages)) languages = this.languageUtils.toResolveHierarchy(languages);
			if (isString(namespaces)) namespaces = [namespaces];
			const toLoad = this.queueLoad(languages, namespaces, options, callback);
			if (!toLoad.toLoad.length) {
				if (!toLoad.pending.length) callback();
				return null;
			}
			toLoad.toLoad.forEach((name) => {
				this.loadOne(name);
			});
		}
		load(languages, namespaces, callback) {
			this.prepareLoading(languages, namespaces, {}, callback);
		}
		reload(languages, namespaces, callback) {
			this.prepareLoading(languages, namespaces, { reload: true }, callback);
		}
		loadOne(name, prefix = "") {
			const s = name.split("|");
			const lng = s[0];
			const ns = s[1];
			this.read(lng, ns, "read", void 0, void 0, (err, data) => {
				if (err) this.logger.warn(`${prefix}loading namespace ${ns} for language ${lng} failed`, err);
				if (!err && data) this.logger.log(`${prefix}loaded namespace ${ns} for language ${lng}`, data);
				this.loaded(name, err, data);
			});
		}
		saveMissing(languages, namespace, key, fallbackValue, isUpdate, options = {}, clb = () => {}, hasLoadedNamespace = this.newestCloneHasLoadedNamespace || this.services?.utils?.hasLoadedNamespace) {
			if (hasLoadedNamespace && !hasLoadedNamespace(namespace)) {
				this.logger.warn(`did not save key "${key}" as the namespace "${namespace}" was not yet loaded`, "This means something IS WRONG in your setup. You access the t function before i18next.init / i18next.loadNamespace / i18next.changeLanguage was done. Wait for the callback or Promise to resolve before accessing it!!!");
				return;
			}
			if (key === void 0 || key === null || key === "") return;
			if (this.backend?.create) {
				const opts = {
					...options,
					isUpdate
				};
				const fc = this.backend.create.bind(this.backend);
				if (this.callbackApi === false || this.callbackApi === void 0 && fc.length < 6) try {
					let r;
					if (this.callbackApi === false || fc.length === 5) r = fc(languages, namespace, key, fallbackValue, opts);
					else r = fc(languages, namespace, key, fallbackValue);
					if (r && typeof r.then === "function") r.then((data) => clb(null, data)).catch(clb);
					else clb(null, r);
				} catch (err) {
					clb(err);
				}
				else fc(languages, namespace, key, fallbackValue, clb, opts);
			}
			if (!languages || !languages[0]) return;
			this.store.addResource(languages[0], namespace, key, fallbackValue);
		}
	};
	var get = () => ({
		debug: false,
		initAsync: true,
		ns: ["translation"],
		defaultNS: ["translation"],
		fallbackLng: false,
		fallbackNS: false,
		supportedLngs: false,
		nonExplicitSupportedLngs: false,
		load: "all",
		preload: false,
		keySeparator: ".",
		nsSeparator: ":",
		pluralSeparator: "_",
		contextSeparator: "_",
		enableSelector: false,
		partialBundledLanguages: false,
		saveMissing: false,
		updateMissing: false,
		saveMissingTo: "fallback",
		saveMissingPlurals: true,
		missingKeyHandler: false,
		missingInterpolationHandler: false,
		postProcess: false,
		postProcessPassResolved: false,
		returnNull: false,
		returnEmptyString: false,
		returnObjects: false,
		joinArrays: false,
		returnedObjectHandler: false,
		parseMissingKeyHandler: false,
		appendNamespaceToMissingKey: false,
		appendNamespaceToCIMode: false,
		overloadTranslationOptionHandler: (args) => {
			let ret = {};
			if (typeof args[1] === "object") ret = args[1];
			if (isString(args[1])) ret.defaultValue = args[1];
			if (isString(args[2])) ret.tDescription = args[2];
			if (typeof args[2] === "object" || typeof args[3] === "object") {
				const options = args[3] || args[2];
				Object.keys(options).forEach((key) => {
					ret[key] = options[key];
				});
			}
			return ret;
		},
		interpolation: {
			escapeValue: true,
			prefix: "{{",
			suffix: "}}",
			formatSeparator: ",",
			unescapePrefix: "-",
			nestingPrefix: "$t(",
			nestingSuffix: ")",
			nestingOptionsSeparator: ",",
			maxReplaces: 1e3,
			skipOnVariables: true
		},
		cacheInBuiltFormats: true
	});
	var transformOptions = (options) => {
		if (isString(options.ns)) options.ns = [options.ns];
		if (isString(options.fallbackLng)) options.fallbackLng = [options.fallbackLng];
		if (isString(options.fallbackNS)) options.fallbackNS = [options.fallbackNS];
		if (options.supportedLngs && !options.supportedLngs.includes("cimode")) options.supportedLngs = options.supportedLngs.concat(["cimode"]);
		return options;
	};
	var noop = () => {};
	var withDefaults = (options) => {
		const defOpts = get();
		const merged = {
			...defOpts,
			...options
		};
		merged.interpolation = {
			...defOpts.interpolation,
			...options.interpolation
		};
		if (typeof merged.overloadTranslationOptionHandler !== "function") merged.overloadTranslationOptionHandler = defOpts.overloadTranslationOptionHandler;
		return merged;
	};
	var configuredLanguageCodes = (options) => {
		const codes = [].concat(options.supportedLngs || [], options.preload || []);
		codes.push(...Object.keys(options.resources || {}));
		const fallbackLng = options.fallbackLng;
		if (isString(fallbackLng) || Array.isArray(fallbackLng)) codes.push(...[].concat(fallbackLng));
		else if (fallbackLng && typeof fallbackLng === "object") Object.keys(fallbackLng).forEach((code) => {
			if (code !== "default") codes.push(code);
			codes.push(...[].concat(fallbackLng[code]));
		});
		return codes;
	};
	var isRefusedLanguageCode = (i18n, code) => {
		if (!isString(code) || isSafeLanguageCode(code) || i18n.configuredLngs?.has(code)) return false;
		i18n.logger.once(`lng:${code}`, "warn", `refused the language code '${code.slice(0, 64)}' from lng, changeLanguage(), the language detector or loadLanguages(): it is not configured and has other characters than letters, digits, '-', '_', '@' and '.' (or '..', or more than 128). List it in supportedLngs to use it`);
		return true;
	};
	var bindMemberFunctions = (inst) => {
		Object.getOwnPropertyNames(Object.getPrototypeOf(inst)).forEach((mem) => {
			if (typeof inst[mem] === "function") inst[mem] = inst[mem].bind(inst);
		});
	};
	var instance = class I18n extends EventEmitter {
		constructor(options = {}, callback) {
			super();
			this.userOptions = transformOptions(options);
			this.options = withDefaults(this.userOptions);
			this.services = { postProcessors: Object.create(null) };
			this.logger = new Logger(null, this.options);
			this.modules = { external: [] };
			bindMemberFunctions(this);
			if (callback && !this.isInitialized && !options.isClone) {
				if (!this.userOptions.initAsync) {
					this.init(options, callback);
					return this;
				}
				setTimeout(() => {
					this.init(options, callback);
				}, 0);
			}
		}
		init(options = {}, callback) {
			this.isInitializing = true;
			if (typeof options === "function") {
				callback = options;
				options = {};
			}
			if (options.defaultNS == null && options.ns) {
				if (isString(options.ns)) options.defaultNS = options.ns;
				else if (!options.ns.includes("translation")) options.defaultNS = options.ns[0];
			}
			transformOptions(options);
			const userOptions = {
				...this.userOptions,
				...options
			};
			this.options = withDefaults({
				...this.options,
				...options
			});
			if (userOptions.keySeparator !== void 0) this.options.userDefinedKeySeparator = userOptions.keySeparator;
			if (userOptions.nsSeparator !== void 0) this.options.userDefinedNsSeparator = userOptions.nsSeparator;
			if (!this.options.isClone) this.configuredLngs = /* @__PURE__ */ new Set([...this.configuredLngs || [], ...configuredLanguageCodes(userOptions)]);
			const createClassOnDemand = (ClassOrObject) => {
				if (!ClassOrObject) return null;
				if (typeof ClassOrObject === "function") return new ClassOrObject();
				return ClassOrObject;
			};
			if (!this.options.isClone) {
				this.logger.init(createClassOnDemand(this.modules.logger), this.options);
				const { logger } = this;
				this.pendingWarnings?.forEach((msg) => this.logger.warn(msg));
				this.pendingWarnings = void 0;
				let formatter;
				if (this.modules.formatter) formatter = this.modules.formatter;
				else formatter = Formatter;
				const lu = new LanguageUtil(this.options, logger);
				this.store = new ResourceStore(this.options.resources, this.options, logger);
				const s = this.services;
				s.logger = logger;
				s.resourceStore = this.store;
				s.languageUtils = lu;
				s.pluralResolver = new PluralResolver(lu, { prepend: this.options.pluralSeparator }, logger);
				if (formatter) {
					s.formatter = createClassOnDemand(formatter);
					if (s.formatter.init) s.formatter.init(s, this.options);
					this.options.interpolation.format = s.formatter.format.bind(s.formatter);
				}
				s.interpolator = new Interpolator(this.options, logger);
				s.utils = {
					hasLoadedNamespace: this.hasLoadedNamespace.bind(this),
					reloadResources: this.reloadResources.bind(this)
				};
				s.backendConnector = new Connector(createClassOnDemand(this.modules.backend), s.resourceStore, s, this.options);
				s.backendConnector.on("*", (event, ...args) => {
					this.emit(event, ...args);
				});
				if (this.modules.languageDetector) {
					s.languageDetector = createClassOnDemand(this.modules.languageDetector);
					if (s.languageDetector.init) s.languageDetector.init(s, this.options.detection, this.options);
					if (s.languageDetector.async && callbackApiOf(s.languageDetector) === void 0) this.logger.deprecate("languageDetector: set callbackApi to declare how the async detect() answers (true: detect(callback); false: detect() returns a promise); guessing it from the number of parameters is deprecated");
				}
				if (this.modules.i18nFormat) {
					s.i18nFormat = createClassOnDemand(this.modules.i18nFormat);
					if (s.i18nFormat.init) s.i18nFormat.init(this);
				}
				this.translator = new Translator(this.services, this.options);
				this.translator.on("*", (event, ...args) => {
					this.emit(event, ...args);
				});
				this.modules.external.forEach((m) => {
					if (m.init) m.init(this);
				});
			}
			this.format = this.options.interpolation.format;
			if (!callback) callback = noop;
			if (this.options.fallbackLng && !this.services.languageDetector && !this.options.lng) {
				const codes = this.services.languageUtils.getFallbackCodes(this.options.fallbackLng);
				if (codes.length > 0 && codes[0] !== "dev") this.options.lng = codes[0];
			}
			if (!this.services.languageDetector && !this.options.lng) this.logger.warn("init: no languageDetector is used and no lng is defined");
			[
				"getResource",
				"hasResourceBundle",
				"getResourceBundle",
				"getDataByLanguage"
			].forEach((fcName) => {
				this[fcName] = (...args) => this.store[fcName](...args);
			});
			[
				"addResource",
				"addResources",
				"addResourceBundle",
				"removeResourceBundle"
			].forEach((fcName) => {
				this[fcName] = (...args) => {
					this.store[fcName](...args);
					return this;
				};
			});
			const deferred = defer();
			const load = () => {
				const finish = (err, t) => {
					this.isInitializing = false;
					if (this.isInitialized && !this.initializedStoreOnce) this.logger.warn("init: i18next is already initialized. You should call init just once!");
					this.isInitialized = true;
					if (!this.options.isClone) this.logger.log("initialized", this.options);
					this.emit("initialized", this.options);
					deferred.resolve(t);
					callback(err, t);
				};
				if ((this.languages || this.isLanguageChangingTo) && !this.isInitialized) return finish(null, this.t.bind(this));
				this.changeLanguage(this.options.lng, finish);
			};
			if (this.options.resources || !this.options.initAsync) load();
			else setTimeout(load, 0);
			return deferred;
		}
		loadResources(language, callback = noop) {
			let usedCallback = callback;
			const usedLng = isString(language) ? language : this.language;
			if (typeof language === "function") usedCallback = language;
			if (!this.options.resources || this.options.partialBundledLanguages) {
				if (usedLng?.toLowerCase() === "cimode" && (!this.options.preload || this.options.preload.length === 0)) return usedCallback();
				const toLoad = [];
				const append = (lng) => {
					if (!lng) return;
					if (lng === "cimode") return;
					this.services.languageUtils.toResolveHierarchy(lng).forEach((l) => {
						if (l === "cimode") return;
						if (!toLoad.includes(l)) toLoad.push(l);
					});
				};
				if (!usedLng) this.services.languageUtils.getFallbackCodes(this.options.fallbackLng).forEach((l) => append(l));
				else append(usedLng);
				this.options.preload?.forEach?.((l) => append(l));
				this.services.backendConnector.load(toLoad, this.options.ns, (e) => {
					if (!e && !this.resolvedLanguage && this.language) this.setResolvedLanguage(this.language);
					usedCallback(e);
				});
			} else usedCallback(null);
		}
		reloadResources(lngs, ns, callback) {
			const deferred = defer();
			if (typeof lngs === "function") {
				callback = lngs;
				lngs = void 0;
			}
			if (typeof ns === "function") {
				callback = ns;
				ns = void 0;
			}
			if (!lngs) {
				const requested = Object.keys(this.services.backendConnector.state).map((name) => name.split("|")[0]);
				lngs = [.../* @__PURE__ */ new Set([...this.languages || [], ...requested])].filter((l) => l !== "cimode");
			}
			if (!ns) ns = this.options.ns;
			if (!callback) callback = noop;
			this.services.backendConnector.reload(lngs, ns, (err) => {
				deferred.resolve();
				callback(err);
			});
			return deferred;
		}
		use(module) {
			if (!module) throw new Error("You are passing an undefined module! Please check the object you are passing to i18next.use()");
			if (!module.type) throw new Error("You are passing a wrong module! Please check the object you are passing to i18next.use()");
			const setModule = (type) => {
				if (this.modules[type] && this.modules[type] !== module) {
					const msg = `use: this ${type} replaces the ${type} passed to an earlier use() call; only one ${type} is used per instance`;
					if (this.isInitializing || this.isInitialized) this.logger.warn(msg);
					else (this.pendingWarnings = this.pendingWarnings || []).push(msg);
				}
				this.modules[type] = module;
			};
			if (module.type === "backend") setModule("backend");
			if (module.type === "logger" || module.log && module.warn && module.error) this.modules.logger = module;
			if (module.type === "languageDetector") setModule("languageDetector");
			if (module.type === "i18nFormat") setModule("i18nFormat");
			if (module.type === "postProcessor") this.services.postProcessors[module.name] = module;
			if (module.type === "formatter") setModule("formatter");
			if (module.type === "3rdParty") this.modules.external.push(module);
			return this;
		}
		hydrate(resources, lng) {
			if (this.options.isClone) return this;
			if (!this.services.resourceStore) {
				this.logger.warn("hydrate: call init() first, the instance has no resource store yet");
				return this;
			}
			if (resources && !this.initializedStoreOnce) {
				this.services.resourceStore.data = resources;
				Object.values(resources).forEach((lngResources) => {
					Object.keys(lngResources).forEach((ns) => {
						if (!this.options.ns.includes(ns)) this.options.ns.push(ns);
					});
				});
				this.initializedStoreOnce = true;
				this.isInitialized = true;
			}
			if (lng && !this.initializedLanguageOnce) {
				this.changeLanguage(lng);
				this.initializedLanguageOnce = true;
			}
			return this;
		}
		setResolvedLanguage(l) {
			if (!l || !this.languages) return;
			if (["cimode", "dev"].includes(l)) return;
			for (let li = 0; li < this.languages.length; li++) {
				const lngInLngs = this.languages[li];
				if (["cimode", "dev"].includes(lngInLngs)) continue;
				if (this.store.hasLanguageSomeTranslations(lngInLngs)) {
					this.resolvedLanguage = lngInLngs;
					break;
				}
			}
			if (!this.resolvedLanguage && !this.languages.includes(l) && this.store.hasLanguageSomeTranslations(l)) {
				this.resolvedLanguage = l;
				this.languages.unshift(l);
			}
		}
		changeLanguage(lng, callback) {
			this.isLanguageChangingTo = lng;
			const deferred = defer();
			this.emit("languageChanging", lng);
			const setLngProps = (l) => {
				this.language = l;
				this.languages = this.services.languageUtils.toResolveHierarchy(l);
				this.resolvedLanguage = void 0;
				this.setResolvedLanguage(l);
			};
			const done = (err, l) => {
				if (l) {
					if (this.isLanguageChangingTo === lng) {
						setLngProps(l);
						this.translator.changeLanguage(l);
						this.isLanguageChangingTo = void 0;
						this.emit("languageChanged", l);
						this.logger.log("languageChanged", l);
					}
				} else this.isLanguageChangingTo = void 0;
				deferred.resolve((...args) => this.t(...args));
				if (callback) callback(err, (...args) => this.t(...args));
			};
			const setLng = (lngs) => {
				if (!lng && !lngs && this.services.languageDetector) lngs = [];
				const { supportedLngs } = this.options;
				if (lngs && !supportedLngs) {
					const accepted = [].concat(lngs).filter((c) => !isRefusedLanguageCode(this, c));
					if (accepted.length < [].concat(lngs).length) lngs = accepted;
				}
				const fl = isString(lngs) ? lngs : lngs && lngs[0];
				let l = this.store.hasLanguageSomeTranslations(fl) ? fl : this.services.languageUtils.getBestMatchFromCodes(isString(lngs) ? [lngs] : lngs);
				if (supportedLngs && isRefusedLanguageCode(this, l)) l = this.services.languageUtils.getBestMatchFromCodes([]);
				if (l) {
					if (!this.language) setLngProps(l);
					if (!this.translator.language) this.translator.changeLanguage(l);
					this.services.languageDetector?.cacheUserLanguage?.(l);
				}
				this.loadResources(l, (err) => {
					done(err, l);
				});
			};
			if (!lng && this.services.languageDetector && !this.services.languageDetector.async) setLng(this.services.languageDetector.detect());
			else if (!lng && this.services.languageDetector && this.services.languageDetector.async) {
				const callbackApi = callbackApiOf(this.services.languageDetector);
				if (callbackApi === false || callbackApi === void 0 && this.services.languageDetector.detect.length === 0) this.services.languageDetector.detect().then(setLng);
				else this.services.languageDetector.detect(setLng);
			} else setLng(lng);
			return deferred;
		}
		getFixedT(lng, ns, keyPrefix, fixedOpts) {
			const scopeNs = fixedOpts?.scopeNs;
			const fixedT = (key, opts, ...rest) => {
				let o;
				if (typeof opts !== "object") o = this.options.overloadTranslationOptionHandler([key, opts].concat(rest));
				else o = { ...opts };
				o.lng = o.lng || fixedT.lng;
				o.lngs = o.lngs || fixedT.lngs;
				const explicitCallNs = o.ns !== void 0 && o.ns !== null;
				o.ns = o.ns || fixedT.ns;
				if (o.keyPrefix !== "") o.keyPrefix = o.keyPrefix || keyPrefix || fixedT.keyPrefix;
				const selectorOpts = {
					...this.options,
					...o
				};
				if (Array.isArray(scopeNs) && !explicitCallNs) selectorOpts.ns = scopeNs;
				if (typeof o.keyPrefix === "function") o.keyPrefix = keysFromSelector(o.keyPrefix, selectorOpts);
				const keySeparator = this.options.keySeparator || ".";
				let resultKey;
				if (o.keyPrefix && Array.isArray(key)) resultKey = key.map((k) => {
					if (typeof k === "function") k = keysFromSelector(k, selectorOpts);
					return `${o.keyPrefix}${keySeparator}${k}`;
				});
				else {
					if (typeof key === "function") key = keysFromSelector(key, selectorOpts);
					resultKey = o.keyPrefix ? `${o.keyPrefix}${keySeparator}${key}` : key;
				}
				return this.t(resultKey, o);
			};
			if (isString(lng)) fixedT.lng = lng;
			else fixedT.lngs = lng;
			fixedT.ns = ns;
			fixedT.keyPrefix = keyPrefix;
			return fixedT;
		}
		t(...args) {
			if (!this.translator) {
				this.logger.warn("t: called before init(); returning an empty string");
				return "";
			}
			return this.translator.translate(...args);
		}
		exists(...args) {
			return this.translator?.exists(...args);
		}
		setDefaultNamespace(ns) {
			this.options.defaultNS = ns;
			if (this.translator?.options) this.translator.options.defaultNS = ns;
		}
		hasLoadedNamespace(ns, options = {}) {
			if (!this.isInitialized) {
				this.logger.warn("hasLoadedNamespace: i18next was not initialized", this.languages);
				return false;
			}
			if (!this.languages || !this.languages.length) {
				this.logger.warn("hasLoadedNamespace: i18n.languages were undefined or empty", this.languages);
				return false;
			}
			const lng = options.lng || this.resolvedLanguage || this.languages[0];
			const fallbackLng = this.options ? this.options.fallbackLng : false;
			const lastLng = this.languages[this.languages.length - 1];
			if (lng.toLowerCase() === "cimode") return true;
			const loadNotPending = (l, n) => {
				const loadState = this.services.backendConnector.state[`${l}|${n}`];
				return loadState === -1 || loadState === 0 || loadState === 2;
			};
			if (options.precheck) {
				const preResult = options.precheck(this, loadNotPending);
				if (preResult !== void 0) return preResult;
			}
			if (this.hasResourceBundle(lng, ns)) return true;
			if (!this.services.backendConnector.backend || this.options.resources && !this.options.partialBundledLanguages) return true;
			const { languageUtils } = this.services;
			const loadLng = !options.lng ? lng : languageUtils.isSupportedCode(lng) && languageUtils.toResolveHierarchy(lng, false)[0];
			if ((!loadLng || loadNotPending(loadLng, ns)) && (!fallbackLng || loadNotPending(lastLng, ns))) return true;
			return false;
		}
		loadNamespaces(ns, callback) {
			const deferred = defer();
			if (!this.options.ns || !this.services.backendConnector) {
				if (callback) callback();
				return Promise.resolve();
			}
			if (isString(ns)) ns = [ns];
			ns.forEach((n) => {
				if (!this.options.ns.includes(n)) this.options.ns.push(n);
			});
			this.loadResources((err) => {
				deferred.resolve();
				if (callback) callback(err);
			});
			return deferred;
		}
		loadLanguages(lngs, callback) {
			const deferred = defer();
			if (isString(lngs)) lngs = [lngs];
			const preloaded = this.options.preload || [];
			const newLngs = lngs.filter((lng) => !preloaded.includes(lng) && !isRefusedLanguageCode(this, lng) && this.services.languageUtils.isSupportedCode(lng));
			if (!newLngs.length) {
				if (callback) callback();
				return Promise.resolve();
			}
			this.options.preload = preloaded.concat(newLngs);
			this.loadResources((err) => {
				deferred.resolve();
				if (callback) callback(err);
			});
			return deferred;
		}
		dir(lng) {
			if (!lng) lng = this.resolvedLanguage || (this.languages?.length > 0 ? this.languages[0] : this.language);
			if (!lng) return "ltr";
			try {
				const l = new Intl.Locale(lng);
				if (l && l.getTextInfo) {
					const ti = l.getTextInfo();
					if (ti && ti.direction) return ti.direction;
				}
			} catch (e) {}
			const rtlLngs = [
				"ar",
				"shu",
				"sqr",
				"ssh",
				"xaa",
				"yhd",
				"yud",
				"aao",
				"abh",
				"abv",
				"acm",
				"acq",
				"acw",
				"acx",
				"acy",
				"adf",
				"ads",
				"aeb",
				"aec",
				"afb",
				"ajp",
				"apc",
				"apd",
				"arb",
				"arq",
				"ars",
				"ary",
				"arz",
				"auz",
				"avl",
				"ayh",
				"ayl",
				"ayn",
				"ayp",
				"bbz",
				"pga",
				"he",
				"iw",
				"ps",
				"pbt",
				"pbu",
				"pst",
				"prp",
				"prd",
				"ug",
				"ur",
				"ydd",
				"yds",
				"yih",
				"ji",
				"yi",
				"hbo",
				"men",
				"xmn",
				"fa",
				"jpr",
				"peo",
				"pes",
				"prs",
				"dv",
				"sam",
				"ckb"
			];
			const languageUtils = this.services?.languageUtils || new LanguageUtil(get());
			if (lng.toLowerCase().indexOf("-latn") > 1) return "ltr";
			return rtlLngs.includes(languageUtils.getLanguagePartFromCode(lng)?.toLowerCase()) || lng.toLowerCase().indexOf("-arab") > 1 ? "rtl" : "ltr";
		}
		static createInstance(options = {}, callback) {
			const instance = new I18n(options, callback);
			instance.createInstance = I18n.createInstance;
			return instance;
		}
		cloneInstance(options = {}, callback = noop) {
			const forkResourceStore = options.forkResourceStore;
			if (forkResourceStore) {
				options = { ...options };
				delete options.forkResourceStore;
			}
			const mergedOptions = {
				...this.options,
				preload: false,
				...options,
				isClone: true
			};
			const clone = new I18n(mergedOptions);
			clone.logger = options.debug !== void 0 || options.prefix !== void 0 ? this.logger.clone(options) : this.logger;
			["store", "language"].forEach((m) => {
				clone[m] = this[m];
			});
			clone.services = { ...this.services };
			clone.services.postProcessors = Object.create(this.services.postProcessors);
			clone.services.utils = {
				...clone.services.utils,
				hasLoadedNamespace: clone.hasLoadedNamespace.bind(clone),
				reloadResources: clone.reloadResources.bind(clone)
			};
			if (forkResourceStore) {
				const copyData = (obj) => {
					const copied = Array.isArray(obj) ? [...obj] : { ...obj };
					Object.keys(copied).forEach((k) => {
						if (copied[k] && typeof copied[k] === "object") copied[k] = copyData(copied[k]);
					});
					return copied;
				};
				clone.store = new ResourceStore(copyData(this.store.data), mergedOptions, this.logger);
				clone.services.resourceStore = clone.store;
			}
			if (options.interpolation) {
				const mergedInterpolation = {
					...get().interpolation,
					...this.options.interpolation,
					...options.interpolation
				};
				const mergedForInterpolator = {
					...mergedOptions,
					interpolation: mergedInterpolation
				};
				clone.services.interpolator = new Interpolator(mergedForInterpolator, this.logger);
			}
			clone.configuredLngs = /* @__PURE__ */ new Set([...this.configuredLngs || [], ...configuredLanguageCodes(options)]);
			clone.translator = new Translator(clone.services, mergedOptions);
			clone.translator.on("*", (event, ...args) => {
				clone.emit(event, ...args);
			});
			clone.init(mergedOptions, callback);
			clone.translator.options = mergedOptions;
			clone.translator.backendConnector.newestCloneHasLoadedNamespace = clone.hasLoadedNamespace.bind(clone);
			return clone;
		}
		toJSON() {
			return {
				options: this.options,
				store: this.store,
				language: this.language,
				languages: this.languages,
				resolvedLanguage: this.resolvedLanguage
			};
		}
	}.createInstance();
	instance.createInstance;
	instance.dir;
	instance.init;
	instance.loadResources;
	instance.reloadResources;
	instance.use;
	instance.changeLanguage;
	instance.getFixedT;
	instance.t;
	instance.exists;
	instance.setDefaultNamespace;
	instance.hasLoadedNamespace;
	instance.loadNamespaces;
	instance.loadLanguages;
	// src/i18n/pseudo.ts
	var ACCENTED = {
		a: "á",
		b: "ƀ",
		c: "ç",
		d: "ð",
		e: "é",
		f: "ƒ",
		g: "ĝ",
		h: "ĥ",
		i: "í",
		j: "ĵ",
		k: "ķ",
		l: "ļ",
		m: "ɱ",
		n: "ñ",
		o: "ó",
		p: "þ",
		q: "ǫ",
		r: "ŕ",
		s: "š",
		t: "ţ",
		u: "ú",
		v: "ṽ",
		w: "ŵ",
		x: "ẋ",
		y: "ý",
		z: "ž",
		A: "Á",
		B: "Ɓ",
		C: "Ç",
		D: "Ð",
		E: "É",
		F: "Ƒ",
		G: "Ĝ",
		H: "Ĥ",
		I: "Í",
		J: "Ĵ",
		K: "Ķ",
		L: "Ļ",
		M: "Ṁ",
		N: "Ñ",
		O: "Ó",
		P: "Þ",
		Q: "Ǫ",
		R: "Ŕ",
		S: "Š",
		T: "Ţ",
		U: "Ú",
		V: "Ṽ",
		W: "Ŵ",
		X: "Ẋ",
		Y: "Ý",
		Z: "Ž"
	};
	var PROTECTED = /(\{\{[^}]+\}\}|`[^`]*`)/;
	/** One pseudo-localized message: accents and padding outside placeholders, wrapped in ⟦ ⟧. */
	function pseudoLocalize(message) {
		const pieces = message.split(PROTECTED);
		const text = pieces.filter((_, index) => index % 2 === 0);
		const parts = pieces.map((part, index) => index % 2 ? part : part.replace(/[A-Za-z]/g, (ch) => ACCENTED[ch] ?? ch));
		const letters = text.join("").replace(/[^A-Za-z]/g, "").length;
		const padding = ("~".repeat(Math.ceil(letters * .4)).match(/~{1,8}/g) ?? []).join(" ");
		return `⟦${parts.join("")}${padding ? ` ${padding}` : ""}⟧`;
	}
	/** A catalog tree with every message pseudo-localized. */
	function pseudoCatalog(tree) {
		const out = {};
		for (const [key, value] of Object.entries(tree)) out[key] = typeof value === "string" ? pseudoLocalize(value) : pseudoCatalog(value);
		return out;
	}
	// src/i18n/format.ts
	/** A Date for a Date, epoch milliseconds or an ISO string; null when it does not name a real instant. */
	function toInstant(value) {
		let date;
		if (value instanceof Date) date = new Date(value.getTime());
		else if (typeof value === "number") date = new Date(value);
		else if (typeof value === "string" && value.trim()) date = new Date(value.trim());
		else return null;
		return Number.isNaN(date.getTime()) ? null : date;
	}
	var RELATIVE_UNITS = [
		["year", 31536e3],
		["month", 2592e3],
		["week", 604800],
		["day", 86400],
		["hour", 3600],
		["minute", 60],
		["second", 1]
	];
	function createFormatters(locale) {
		const cache = /* @__PURE__ */ new Map();
		function cached(key, make) {
			let value = cache.get(key);
			if (value === void 0) {
				value = make();
				cache.set(key, value);
			}
			return value;
		}
		const dateTimeFormat = (options) => new Intl.DateTimeFormat(locale, options);
		return {
			locale,
			date(value, dateStyle = "medium") {
				const date = toInstant(value);
				return date ? dateTimeFormat({ dateStyle }).format(date) : "";
			},
			dateTime(value, options = {}) {
				const date = toInstant(value);
				return date ? dateTimeFormat({
					dateStyle: options.date ?? "medium",
					timeStyle: options.time ?? "short"
				}).format(date) : "";
			},
			time(value, options = {}) {
				const date = toInstant(value);
				return date ? dateTimeFormat({ timeStyle: options.seconds ? "medium" : "short" }).format(date) : "";
			},
			number(value, options = {}) {
				return cached(`n:${JSON.stringify(options)}`, () => new Intl.NumberFormat(locale, options)).format(value);
			},
			relativeTime(value, now = Date.now()) {
				const date = toInstant(value);
				if (!date) return "";
				const seconds = Math.round((date.getTime() - now) / 1e3);
				const format = cached("rt", () => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }));
				for (const [unit, size] of RELATIVE_UNITS) if (Math.abs(seconds) >= size || unit === "second") return format.format(Math.round(seconds / size), unit);
				return "";
			},
			list(items, type = "conjunction") {
				return cached(`l:${type}`, () => new Intl.ListFormat(locale, { type })).format(items);
			},
			languageName(code) {
				try {
					return cached("dn", () => new Intl.DisplayNames([locale], { type: "language" })).of(code) ?? code;
				} catch {
					return code;
				}
			}
		};
	}
	/**
	* Pseudo-locale for tests and manual review: English with accented letters,
	* brackets and about 40% extra length. Text that stays plain English under it
	* is not translated. It is never offered in the picker or chosen from the
	* browser languages.
	*/
	var PSEUDO_LOCALE = "en-XA";
	/** Locales offered in Settings. Keep in sync with the directories under `locales/`. */
	var LOCALES = [{
		code: "en",
		nativeName: "English",
		dir: "ltr"
	}];
	var SYSTEM_PREFERENCE = "system";
	function canonical(code) {
		try {
			return Intl.getCanonicalLocales(code)[0] ?? null;
		} catch {
			return null;
		}
	}
	function language(code) {
		return code.split("-")[0].toLowerCase();
	}
	function dirOf(code, supported) {
		return supported.find((info) => info.code === code)?.dir ?? "ltr";
	}
	/** The supported locale that best serves one requested tag, or null. */
	function matchLocale(requested, supported) {
		const tag = canonical(requested);
		if (!tag) return null;
		const exact = supported.find((info) => info.code.toLowerCase() === tag.toLowerCase());
		if (exact) return exact.code;
		const base = supported.find((info) => info.code.toLowerCase() === language(tag));
		if (base) return base.code;
		return supported.find((info) => language(info.code) === language(tag))?.code ?? null;
	}
	/**
	* The message and formatting locales for a preference and the browser's
	* languages. An unknown or retired preference counts as `system`.
	*/
	function resolveLocale(preference, systemLanguages, supported = LOCALES) {
		let messages = null;
		if (preference === "en-XA") return {
			messages: PSEUDO_LOCALE,
			formatting: "en",
			dir: "ltr"
		};
		if (preference && preference !== "system") messages = matchLocale(preference, supported);
		if (!messages) for (const requested of systemLanguages) {
			messages = matchLocale(requested, supported);
			if (messages) break;
		}
		const tags = systemLanguages.map(canonical).filter((tag) => tag !== null);
		if (!messages) return {
			messages: "en",
			formatting: tags[0] ?? "en",
			dir: dirOf("en", supported)
		};
		const sameLanguage = tags.filter((tag) => language(tag) === language(messages));
		const regional = sameLanguage.find((tag) => new Intl.Locale(tag).region) ?? sameLanguage[0];
		return {
			messages,
			formatting: regional ?? messages,
			dir: dirOf(messages, supported)
		};
	}
	// src/i18n/runtime.ts
	/**
	* The PRKS message runtime: one per page, shared by classic scripts and Vue.
	*
	* i18next is the lookup and plural engine only. Callers use `t`, the
	* formatters and the preference API here, never i18next directly, so key
	* typing, fallback and formatting stay one contract.
	*/
	/** Device-local preference, like the theme. Absent means `system`. */
	var LOCALE_STORAGE_KEY = "prks.locale";
	function readPreference(storage) {
		try {
			return storage?.getItem("prks.locale") || "system";
		} catch {
			return SYSTEM_PREFERENCE;
		}
	}
	function writePreference(storage, preference) {
		try {
			if (preference === "system") storage?.removeItem(LOCALE_STORAGE_KEY);
			else storage?.setItem(LOCALE_STORAGE_KEY, preference);
		} catch {}
	}
	var PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
	/** Every message key of a catalog. A plural group also answers to its base key. */
	function messageKeys(tree, prefix = "", keys = /* @__PURE__ */ new Set()) {
		for (const [name, value] of Object.entries(tree)) {
			const key = prefix + name;
			if (typeof value === "string") {
				keys.add(key);
				keys.add(key.replace(PLURAL_SUFFIX, ""));
			} else messageKeys(value, key + ".", keys);
		}
		return keys;
	}
	/** A stored preference the picker cannot show counts as `system`. */
	function normalizePreference(preference, locales) {
		if (preference === "en-XA") return preference;
		return locales.find((info) => info.code === preference)?.code ?? "system";
	}
	var ATTRIBUTE_ENTRY = /^\s*([a-z][a-z0-9-]*)\s*:\s*([A-Za-z0-9_.]+)\s*$/;
	function createI18nRuntime(options) {
		const locales = options.locales ?? LOCALES;
		const languages = options.languages ?? (() => []);
		const doc = options.document ?? null;
		const listeners = /* @__PURE__ */ new Set();
		const reported = /* @__PURE__ */ new Set();
		const onMissingKey = options.onMissingKey ?? ((key) => {
			if (reported.has(key)) return;
			reported.add(key);
			console.warn(`PRKS i18n: no English message for "${key}"`);
		});
		const source = options.catalogs["en"];
		if (!source) throw new Error("PRKS i18n: the English source catalog is missing");
		const resources = {};
		for (const [code, tree] of Object.entries(options.catalogs)) resources[code] = { translation: tree };
		resources[PSEUDO_LOCALE] = { translation: pseudoCatalog(source) };
		const sourceKeys = messageKeys(source);
		let preference = normalizePreference(readPreference(options.storage), locales);
		let resolved = resolveLocale(preference, languages(), locales);
		let format = createFormatters(resolved.formatting);
		const engine = instance.createInstance();
		engine.use({
			type: "formatter",
			init() {},
			add() {},
			addCached() {},
			format: (value) => typeof value === "number" ? format.number(value) : value
		}).init({
			resources,
			lng: "en",
			fallbackLng: "en",
			load: "currentOnly",
			initAsync: false,
			nsSeparator: false,
			keySeparator: ".",
			returnEmptyString: false,
			returnObjects: false,
			interpolation: {
				escapeValue: false,
				alwaysFormat: true
			}
		});
		function lookup(key, lng, params) {
			const count = params?.count;
			return engine.t(key, {
				lng,
				replace: params ?? {},
				...typeof count === "number" ? { count } : {}
			});
		}
		function applyDocument() {
			if (!doc?.documentElement) return;
			doc.documentElement.lang = resolved.messages;
			doc.documentElement.dir = resolved.dir;
		}
		const runtime = {
			get locale() {
				return resolved.messages;
			},
			get formattingLocale() {
				return resolved.formatting;
			},
			get dir() {
				return resolved.dir;
			},
			get preference() {
				return preference;
			},
			get systemLocale() {
				return resolveLocale(SYSTEM_PREFERENCE, languages(), locales).messages;
			},
			locales,
			get format() {
				return format;
			},
			has(key) {
				return sourceKeys.has(key);
			},
			t(key, params) {
				if (!runtime.has(key)) {
					onMissingKey(key);
					return key;
				}
				return lookup(key, resolved.messages, params);
			},
			english(key, params) {
				if (!runtime.has(key)) {
					onMissingKey(key);
					return key;
				}
				return lookup(key, "en", params);
			},
			setPreference(next) {
				const normalized = normalizePreference(next || "system", locales);
				writePreference(options.storage, normalized);
				const before = resolved;
				preference = normalized;
				resolved = resolveLocale(preference, languages(), locales);
				if (before.messages === resolved.messages && before.formatting === resolved.formatting) {
					for (const listener of [...listeners]) listener();
					return;
				}
				format = createFormatters(resolved.formatting);
				applyDocument();
				if (doc) runtime.translateDom(doc);
				for (const listener of [...listeners]) listener();
			},
			subscribe(listener) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			translateDom(root = doc ?? void 0) {
				if (!root) return;
				for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = runtime.t(el.dataset.i18n ?? "");
				for (const el of root.querySelectorAll("[data-i18n-attr]")) for (const entry of (el.dataset.i18nAttr ?? "").split(";")) {
					const match = ATTRIBUTE_ENTRY.exec(entry);
					if (match) el.setAttribute(match[1], runtime.t(match[2]));
				}
			}
		};
		applyDocument();
		return runtime;
	}
	// src/i18n/runtime-entry.ts
	/**
	* Classic entry built to `frontend/js/i18n.js`. It loads before every other
	* script and installs the page's one message runtime as `prksI18n`. Under
	* Node (classic script tests) it only creates the runtime.
	*/
	var page = typeof document === "undefined" ? null : document;
	function localStorageOrNull() {
		try {
			return globalThis.localStorage ?? null;
		} catch {
			return null;
		}
	}
	function browserLanguages() {
		if (typeof navigator === "undefined") return [];
		return navigator.languages?.length ? navigator.languages : [navigator.language];
	}
	var runtime = createI18nRuntime({
		catalogs: bundledCatalogs(),
		storage: localStorageOrNull(),
		languages: browserLanguages,
		document: page
	});
	globalThis.prksI18n = runtime;
	if (page?.readyState === "loading") page.addEventListener("DOMContentLoaded", () => runtime.translateDom(page), { once: true });
	else if (page) runtime.translateDom(page);
	return runtime;
})();
if (typeof module === "object" && module != null && module.exports) module.exports = prksI18nRuntime;
