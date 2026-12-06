var prksNoteSave = (function(exports) {
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
	// src/lifecycle/note-save.ts
	var OUTCOMES = [
		"saved",
		"scope_busy",
		"retry",
		"refused"
	];
	var STATES = [
		"committed",
		"drafting",
		"saving",
		"blocked",
		"error"
	];
	function count(value, name) {
		if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(name + " is a non-negative safe integer");
		return value;
	}
	function check(save) {
		if (!save || typeof save.text !== "string" || !STATES.includes(save.state)) throw new TypeError("not a note save session");
		count(save.editGeneration, "editGeneration");
		count(save.latestSaveToken, "latestSaveToken");
		count(save.latestSaveEditGeneration, "latestSaveEditGeneration");
		count(save.settledSaveToken, "settledSaveToken");
		if (save.settledSaveToken > save.latestSaveToken) throw new TypeError("a settled save is newer than the latest save");
		if (save.latestSaveEditGeneration > save.editGeneration) throw new TypeError("a save holds an edit not yet typed");
		return save;
	}
	function createNoteSave(text) {
		return {
			text: String(text),
			state: "committed",
			editGeneration: 0,
			latestSaveToken: 0,
			latestSaveEditGeneration: 0,
			settledSaveToken: 0
		};
	}
	/** The person typed `text`. */
	function editNote(save, text) {
		check(save);
		save.text = String(text);
		save.editGeneration += 1;
		save.state = "drafting";
		return save.editGeneration;
	}
	/**
	* Recovery storage gave this session `text` at `generation`. `blocked` keeps
	* it behind the earlier save it waited for. Edit numbers never go back.
	*/
	function restoreNote(save, text, generation, state) {
		check(save);
		if (state !== "drafting" && state !== "blocked") throw new TypeError("a restored note is drafting or blocked");
		save.text = String(text);
		save.editGeneration = Math.max(count(generation, "generation"), save.editGeneration);
		save.state = state;
	}
	/** The recovery lineage already numbered edits up to `generation`. */
	function continueEdits(save, generation) {
		check(save);
		save.editGeneration = Math.max(save.editGeneration, count(generation, "generation"));
	}
	/** A save of `text`, the newest edit. Returns its token. */
	function beginSave(save, text) {
		check(save);
		if (String(text) !== save.text) save.editGeneration += 1;
		save.text = String(text);
		save.latestSaveToken += 1;
		save.latestSaveEditGeneration = save.editGeneration;
		save.state = "saving";
		return save.latestSaveToken;
	}
	/**
	* The save `token` ended. Returns false, and changes nothing, when a newer
	* save took over. Newer typing keeps the session drafting whatever the
	* outcome.
	*/
	function settleSave(save, token, outcome) {
		check(save);
		if (!OUTCOMES.includes(outcome)) throw new TypeError("unknown save outcome");
		if (token !== save.latestSaveToken || token <= save.settledSaveToken) return false;
		save.settledSaveToken = token;
		if (save.editGeneration > save.latestSaveEditGeneration || outcome === "retry") save.state = "drafting";
		else if (outcome === "saved") save.state = "committed";
		else if (outcome === "scope_busy") save.state = "blocked";
		else save.state = "error";
		return true;
	}
	/**
	* A session that carries a body another session of this tab saved. It
	* starts committed and keeps that save's token, so a later handoff can
	* prove the body was settled here.
	*/
	function handOffNoteSave(from) {
		check(from);
		if (from.state !== "committed" || from.latestSaveToken !== from.settledSaveToken) throw new TypeError("only a settled committed session hands off");
		return {
			...createNoteSave(from.text),
			latestSaveToken: from.settledSaveToken,
			settledSaveToken: from.settledSaveToken
		};
	}
	/**
	* Another save settled `text` as saved. A session with no save in flight
	* that shows exactly that text is committed. Returns whether it was.
	*/
	function adoptConfirmed(save, text) {
		check(save);
		if (saveInFlight(save) || save.text !== String(text)) return false;
		save.state = "committed";
		return true;
	}
	/**
	* A blocked body cannot be re-sent: the save that blocked it may have
	* changed the note, and nothing local proves otherwise. It is not saved.
	*/
	function abandonBlocked(save) {
		check(save);
		if (save.state !== "blocked") throw new TypeError("only a blocked note can be abandoned");
		save.state = "error";
	}
	/** Whether a save is still in flight. */
	function saveInFlight(save) {
		return check(save).latestSaveToken > save.settledSaveToken;
	}
	/** What the editor and its tab may claim. A missing session is a clean editor. */
	function noteSaveView(save) {
		if (!save) return {
			state: "committed",
			saving: false,
			drafting: false,
			error: false,
			tab: ""
		};
		check(save);
		const saving = save.latestSaveToken > save.settledSaveToken;
		const drafting = save.state === "drafting" || save.state === "blocked";
		const error = save.state === "error";
		return {
			state: save.state,
			saving,
			drafting,
			error,
			tab: error ? "error" : saving ? "saving" : drafting ? "drafting" : ""
		};
	}
	exports.abandonBlocked = abandonBlocked;
	exports.adoptConfirmed = adoptConfirmed;
	exports.beginSave = beginSave;
	exports.continueEdits = continueEdits;
	exports.createNoteSave = createNoteSave;
	exports.editNote = editNote;
	exports.handOffNoteSave = handOffNoteSave;
	exports.noteSaveView = noteSaveView;
	exports.restoreNote = restoreNote;
	exports.saveInFlight = saveInFlight;
	exports.settleSave = settleSave;
	return exports;
})({});
if (typeof module === "object" && module != null && module.exports) module.exports = prksNoteSave;
