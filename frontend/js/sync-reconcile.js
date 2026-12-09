var prksSyncReconcile = (function(exports) {
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
	// src/sync/reconcile.ts
	function isRevision(value) {
		return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
	}
	/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
	function compareRevisions(a, b) {
		if (!isRevision(a) || !isRevision(b)) throw new TypeError("revisions are non-negative safe integers");
		return a === b ? 0 : a < b ? -1 : 1;
	}
	/** One key per cached entity; the same encoding `offline-runtime.js` uses. */
	function entityKey(kind, id) {
		return String(kind) + "\0" + String(id);
	}
	/** `value` as a ReadOrder, or null when any part is missing or malformed. */
	function orderOf(value) {
		if (value === null || typeof value !== "object") return null;
		const { scope, epoch, device, sequence } = value;
		const text = (v) => typeof v === "string" && v !== "";
		if (!text(scope) || !text(epoch) || !text(device) || !isRevision(sequence)) return null;
		return {
			scope,
			epoch,
			device,
			sequence
		};
	}
	/** True when a read at `observed` provably predates the operation at `operation`. */
	function readBefore(observed, operation) {
		const read = orderOf(observed);
		const op = orderOf(operation);
		return read !== null && op !== null && read.scope === op.scope && read.epoch === op.epoch && read.device === op.device && read.sequence < op.sequence;
	}
	function decideAck(evidence) {
		if (!isRevision(evidence.ackRevision)) throw new TypeError("an ACK carries a revision");
		if (evidence.heldRevision !== void 0 && evidence.heldRevision !== null) {
			if (!isRevision(evidence.heldRevision)) return "unproven";
			return compareRevisions(evidence.ackRevision, evidence.heldRevision) < 0 ? "superseded" : "apply";
		}
		if (evidence.agrees === true) return "apply";
		return readBefore(evidence.observedOrder, evidence.operationOrder) ? "apply" : "unproven";
	}
	function planAck(evidence) {
		if (evidence.heldRevision !== void 0 && evidence.heldRevision !== null && decideAck({
			ackRevision: evidence.ackRevision,
			heldRevision: evidence.heldRevision
		}) === "superseded") return "superseded";
		if (evidence.agrees === true) return "unchanged";
		return decideAck({
			ackRevision: evidence.ackRevision,
			observedOrder: evidence.observedOrder,
			operationOrder: evidence.operationOrder
		});
	}
	/**
	* Re-read a live owner's value after an `unproven` ACK and adopt the server's
	* answer, but only while the owner still holds `expected`. Anything that
	* replaced it meanwhile brought its own ordering decision, and a read that
	* started before that change must not undo it. A cached or unavailable answer
	* is not authoritative and is ignored. Resolves true when adopted.
	*/
	async function adoptFresh(read, current, expected, adopt) {
		let fresh;
		try {
			fresh = await read();
		} catch {
			return false;
		}
		if (!fresh || fresh.source !== "server" || fresh.value === null || fresh.value === void 0) return false;
		if (current() !== expected) return false;
		adopt(fresh.value);
		return true;
	}
	function unsettled(op) {
		return op.status !== "acknowledged";
	}
	/**
	* The operations still to be applied over an acknowledged value, in queue
	* order. `exceptOpId` leaves out the operation whose ACK is being merged.
	*/
	function pendingFor(operations, match, exceptOpId) {
		if (!Array.isArray(operations)) return [];
		return operations.filter((op) => !!op && unsettled(op) && op.op_id !== exceptOpId && match(op)).map((op, index) => ({
			op,
			index
		})).sort((a, b) => {
			const left = a.op.sequence;
			const right = b.op.sequence;
			if (Number.isSafeInteger(left) && Number.isSafeInteger(right) && left !== right) return left - right;
			return a.index - b.index;
		}).map((row) => row.op);
	}
	/** The acknowledged base with every matching pending operation folded over it, oldest first. */
	function overlay(base, operations, match, apply) {
		return pendingFor(operations, match).reduce((value, op) => apply(value, op), base);
	}
	var observations = /* @__PURE__ */ new WeakMap();
	/** Record that `value` came from a read at `order` (a ReadOrder). */
	function observe(value, order) {
		const read = orderOf(order);
		if (value !== null && typeof value === "object" && read !== null) observations.set(value, read);
		return value;
	}
	/** Where `value` was read, or null when this page cannot prove it. */
	function observedOrder(value) {
		if (value === null || typeof value !== "object") return null;
		return observations.get(value) ?? null;
	}
	/**
	* Keep the read order of `from` on `to`. Use it when `to` is `from` with an
	* ACK or local edit applied: the rest of `to` is still only as new as `from`.
	*/
	function carryObservation(from, to) {
		const read = observedOrder(from);
		if (read !== null && to !== null && typeof to === "object") observations.set(to, read);
		return to;
	}
	var corrections = /* @__PURE__ */ new WeakMap();
	function correctionsOf(key) {
		let held = corrections.get(key.scope);
		if (!held || held.entity !== key.entity) {
			held = {
				entity: key.entity,
				parts: /* @__PURE__ */ new Map()
			};
			corrections.set(key.scope, held);
		}
		return held;
	}
	var correcting = /* @__PURE__ */ new WeakMap();
	var CORRECTION_RETRIES = 3;
	function correct(parts, owner, expected, retries = 0) {
		const run = (correcting.get(parts) ?? 0) + 1;
		correcting.set(parts, run);
		const answers = /* @__PURE__ */ new Map();
		const read = async () => {
			const reads = /* @__PURE__ */ new Map();
			parts.forEach((part) => {
				reads.delete(part.family);
				reads.set(part.family, part.read);
			});
			let last = null;
			for (const [family, next] of reads) {
				last = await next();
				if (!last || last.source !== "server" || last.value === null || last.value === void 0) return null;
				answers.set(family, last.value);
			}
			return last ?? null;
		};
		read().then((fresh) => {
			if (!fresh) return;
			const current = owner.get();
			if (current !== expected) {
				if (current && parts.size && correcting.get(parts) === run && retries < CORRECTION_RETRIES) correct(parts, owner, current, retries + 1);
				return;
			}
			const taken = Array.from(parts.values());
			parts.clear();
			const value = carryObservation(fresh.value, taken.reduce((held, part) => part.merge(held, fresh.value), expected));
			owner.set(value);
			taken.forEach((part) => part.adopted?.(value, fresh.value, answers.get(part.family) ?? fresh.value));
		}).catch(() => false);
	}
	/**
	* Merge one ACK into a live owner's value under the shared rule. The value's
	* read order comes from `observe` (stamped by the offline read path) and is
	* carried onto the patched copy. `evidence.heldRevision` is an optional
	* sibling revision (an editor's Tag-options base). Returns the plan used.
	*/
	function applyOwnerAck(evidence, owner) {
		const value = owner.get();
		if (!value) return "unchanged";
		const plan = planAck({
			ackRevision: evidence.ackRevision,
			heldRevision: evidence.heldRevision,
			operationOrder: evidence.operationOrder,
			agrees: owner.agrees(value),
			observedOrder: observedOrder(value)
		});
		if (plan !== "apply" && plan !== "unproven") return plan;
		const next = carryObservation(value, owner.patch(value));
		owner.set(next);
		if (owner.correction) {
			const parts = correctionsOf(owner.correction).parts;
			if (plan === "unproven" && owner.correction.part !== void 0) parts.set(owner.correction.part, {
				family: owner.correction.family,
				read: owner.read,
				merge: owner.merge ?? ((_held, fresh) => fresh),
				adopted: owner.adopted
			});
			if (parts.size) correct(parts, owner, next);
		} else if (plan === "unproven") adoptFresh(owner.read, owner.get, next, (fresh) => {
			const value = owner.merge ? carryObservation(fresh, owner.merge(next, fresh)) : fresh;
			owner.set(value);
			if (owner.adopted) owner.adopted(value, fresh, fresh);
		}).catch(() => false);
		return plan;
	}
	function isFieldBase(value) {
		if (!value || typeof value !== "object") return false;
		const entry = value;
		return typeof entry.value === "string" && isRevision(entry.revision);
	}
	/**
	* Pin each field's base when an editor opens. A field keeps the revision that
	* was read only where that read holds the value the form shows: a read that
	* already holds another value is newer than the form, so the revision the form
	* was shown at is unknown and that field is null. Null when nothing was read.
	*
	* `pending` holds this device's own unsent edit per field (its value and the
	* revision it was measured against). The form shows that value, and the field
	* keeps that revision, so editing it again replaces the unsent edit rather
	* than measuring it against a base the form never showed.
	*/
	function pinEditBase(shown, read, pending) {
		if (!read || typeof read !== "object") return null;
		const pinned = {};
		for (const field of Object.keys(shown)) {
			const entry = read[field];
			const own = pending ? pending[field] : void 0;
			const value = shown[field] == null ? "" : String(shown[field]);
			if (!isFieldBase(entry)) pinned[field] = null;
			else if (own !== void 0) {
				if (!isFieldBase(own) || own.value !== value) pinned[field] = null;
				else if (own.value === entry.value) pinned[field] = {
					value: entry.value,
					revision: Math.max(entry.revision, own.revision),
					...typeof own.pendingOp === "string" ? { pendingOp: own.pendingOp } : {}
				};
				else pinned[field] = entry.revision === own.revision ? {
					value: entry.value,
					revision: own.revision,
					pending: own.value,
					...typeof own.pendingOp === "string" ? { pendingOp: own.pendingOp } : {}
				} : null;
			} else pinned[field] = entry.value === value ? {
				value: entry.value,
				revision: entry.revision
			} : null;
		}
		return pinned;
	}
	/**
	* The entry an edit-base snapshot keeps when a read finishes: a read that
	* started before a newer acknowledgement must not roll the pair back.
	*/
	function newerEditBase(held, read) {
		if (!isFieldBase(held) || !isFieldBase(read)) return read;
		if (held.revision > read.revision) return held;
		if (held.revision === read.revision && typeof held.ackOp === "string") return {
			...read,
			ackOp: held.ackOp
		};
		return read;
	}
	/**
	* The cached edit-base snapshot of record `id` after a read. `read` maps each
	* group (`fields`, and `lists` on an Argument) to the pair read per name, or
	* null where the read holds none. A null keeps the held pair. A name the read
	* does not list is dropped.
	*/
	function editBaseAfterRead(held, idKey, id, read) {
		const own = !!held && typeof held === "object" && held[idKey] === id;
		const next = { [idKey]: id };
		for (const [group, entries] of Object.entries(read)) {
			const keptGroup = own ? held[group] : void 0;
			const kept = keptGroup && typeof keptGroup === "object" ? keptGroup : {};
			const out = {};
			for (const [name, entry] of Object.entries(entries)) out[name] = entry ? newerEditBase(kept[name], entry) : kept[name] === void 0 ? null : kept[name];
			next[group] = out;
		}
		return next;
	}
	/** The cached order base of Playlist `id` after a read: a newer held pair stays. */
	function orderBaseAfterRead(held, id, read) {
		if (held && typeof held === "object") {
			const pair = held;
			if (pair.playlist_id === id && Array.isArray(pair.work_ids) && isRevision(pair.revision) && pair.revision > read.revision) return {
				playlist_id: id,
				work_ids: pair.work_ids.map(String),
				revision: pair.revision
			};
		}
		return {
			playlist_id: id,
			work_ids: read.work_ids.slice(),
			revision: read.revision
		};
	}
	/**
	* An edit base, read as one value/revision pair, after this device's own
	* write of that field is acknowledged. `undefined` keeps the entry: it is
	* past the ACK. An unstamped entry at the ACK revision comes back as it is,
	* for the caller to stamp. The write's value at the ACK revision replaces an entry the
	* write was measured against. Any other entry is null: a revision between the
	* two holds a value nobody here has read.
	*/
	function acknowledgeEditBase(entry, write) {
		if (!isFieldBase(entry)) return null;
		if (entry.revision > write.ackRevision) return void 0;
		if (entry.revision === write.ackRevision) return typeof entry.ackOp === "string" ? void 0 : {
			value: entry.value,
			revision: entry.revision
		};
		return entry.revision === write.baseRevision ? {
			value: write.value,
			revision: write.ackRevision
		} : null;
	}
	/**
	* The pin after this session saved `changes` and queued `writes`. Each written
	* field now shows its queued value as this session's own unsent edit, so the
	* next Save of the same session replaces it instead of refusing it as another
	* session's. A change that queued nothing returned the field to its base.
	*/
	function advanceEditBase(pinned, changes, writes) {
		const next = { ...pinned };
		for (const field of Object.keys(changes)) {
			const entry = pinned[field];
			const write = writes.find((w) => w.payload.field === field);
			if (!isFieldBase(entry)) next[field] = null;
			else if (!write) next[field] = changes[field] === entry.value ? {
				value: entry.value,
				revision: entry.revision
			} : null;
			else {
				const value = write.base_revision === entry.revision ? entry.value : typeof entry.pending === "string" ? entry.pending : null;
				next[field] = value === null || !isRevision(write.base_revision) ? null : {
					value,
					revision: write.base_revision,
					pendingOp: write.op_id,
					...write.payload.value === value ? {} : { pending: write.payload.value }
				};
			}
		}
		return next;
	}
	/** The acknowledged field write a sync event carries, local or relayed from another tab. */
	function fieldAckOf(event, operation) {
		const raw = event;
		const ev = raw && raw.relayed ? raw.relayed : raw;
		const op = ev && ev.op;
		if (!ev || !ev.acknowledged || !op || op.operation !== operation || typeof op.op_id !== "string") return null;
		const revision = ev.acknowledged.server_revision;
		if (!isRevision(revision)) return null;
		return {
			op_id: op.op_id,
			entity_id: String(op.entity_id ?? ""),
			server_revision: revision,
			value: String(op.payload?.value ?? "")
		};
	}
	/**
	* The unsent edits the form shows but the pin could not pair with the read, by field.
	* The server may store an edit in another spelling, so a read that already
	* holds it can differ from the queued value. Its ACK settles the field.
	*/
	function awaitedEditOps(shown, pinned, pending) {
		const out = {};
		for (const field of Object.keys(pinned)) {
			if (pinned[field]) continue;
			const own = pending ? pending[field] : void 0;
			const value = shown[field] == null ? "" : String(shown[field]);
			if (own && own.value === value && typeof own.pendingOp === "string") out[field] = own.pendingOp;
		}
		return out;
	}
	/**
	* The pin once the server acknowledged this session's own unsent edits: each
	* is the server's value at its acknowledged revision. Only an operation id the
	* pin holds, or one `awaiting` names for a field, is taken, so a newer
	* revision from anyone else never is.
	*/
	function settleEditBase(pinned, acks, awaiting) {
		const byOp = /* @__PURE__ */ new Map();
		for (const ack of acks) byOp.set(ack.op_id, ack);
		let next = null;
		for (const field of Object.keys(pinned)) {
			const entry = pinned[field];
			const opId = isFieldBase(entry) ? entry.pendingOp : entry ? void 0 : awaiting?.[field];
			const ack = typeof opId === "string" ? byOp.get(opId) : void 0;
			if (!ack) continue;
			next = next || { ...pinned };
			next[field] = {
				value: ack.value,
				revision: ack.server_revision
			};
		}
		return next || pinned;
	}
	/**
	* The fields this session changed, each measured against its pinned base. A
	* changed field whose base is unknown is listed in `unknown` and must not be
	* sent: the caller tells the user it changed elsewhere and keeps the draft.
	*/
	function pinnedEdits(shown, draft, pinned) {
		const changes = {};
		const base = {};
		const unknown = [];
		for (const field of Object.keys(shown)) {
			const entry = pinned[field];
			if (entry) base[field] = entry;
			if (!Object.prototype.hasOwnProperty.call(draft, field)) continue;
			const desired = draft[field] == null ? "" : String(draft[field]);
			if (desired === (shown[field] == null ? "" : String(shown[field]))) continue;
			changes[field] = desired;
			if (!entry) unknown.push(field);
		}
		return {
			changes,
			base,
			unknown
		};
	}
	exports.acknowledgeEditBase = acknowledgeEditBase;
	exports.adoptFresh = adoptFresh;
	exports.advanceEditBase = advanceEditBase;
	exports.applyOwnerAck = applyOwnerAck;
	exports.awaitedEditOps = awaitedEditOps;
	exports.carryObservation = carryObservation;
	exports.compareRevisions = compareRevisions;
	exports.decideAck = decideAck;
	exports.editBaseAfterRead = editBaseAfterRead;
	exports.entityKey = entityKey;
	exports.fieldAckOf = fieldAckOf;
	exports.isRevision = isRevision;
	exports.newerEditBase = newerEditBase;
	exports.observe = observe;
	exports.observedOrder = observedOrder;
	exports.orderBaseAfterRead = orderBaseAfterRead;
	exports.orderOf = orderOf;
	exports.overlay = overlay;
	exports.pendingFor = pendingFor;
	exports.pinEditBase = pinEditBase;
	exports.pinnedEdits = pinnedEdits;
	exports.planAck = planAck;
	exports.readBefore = readBefore;
	exports.settleEditBase = settleEditBase;
	return exports;
})({});
if (typeof module === "object" && module != null && module.exports) module.exports = prksSyncReconcile;
