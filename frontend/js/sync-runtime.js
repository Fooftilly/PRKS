/* Single semantic-operation coordinator. No component owns transport retries.
 *
 * This module is deliberately family-agnostic. It owns transport, claiming,
 * backoff, cross-tab locking, replay, status transitions and retirement --
 * everything that is identical no matter what the operation means. What a
 * server answer MEANS belongs to that operation family's handler, so adding a
 * family is a registration rather than another branch in here.
 *
 * A handler provides:
 *   isResult(data, op)  is this a well-formed answer for this operation?
 *   reconcile(data, op) apply an acknowledgement to the disposable cache
 *   terminal(data, op)  {conflict: <bounded structured result>} for an outcome
 *                       the user must resolve, or {discard: <code>} for one
 *                       with no resolution worth offering.
 *   failDependentsOnConflict  true when any conflict in this family means its
 *                       prerequisites can never succeed (e.g. refused CREATE_FOLDER).
 *
 * deps.reconcileWorkMerged({work_id, target_work_id}, op) stales the cache for a
 * WORK_MERGED refusal, whichever family was refused; false keeps the row.
 * deps.reconcilePersonMerged does the same for PERSON_MERGED.
 */
(function (root) {
    'use strict';
    /** @type {ReadonlyArray<keyof PrksSyncOperation>} */
    const fields = ['op_id', 'device_id', 'operation', 'entity_type', 'entity_id', 'payload',
        'base_revision', 'occurred_at', 'created_at', 'depends_on'];
    /* Envelope-level refusals: the server never executed the operation, so no
     * family can salvage it by retrying the same bytes. */
    /* Terminal protocol refusals: the server will answer the same way forever,
     * so retrying is a loop rather than a recovery. UNSATISFIED_DEPENDENCY
     * belongs here for the same reason -- the coordinator only sends an
     * operation whose prerequisites it believes are ACKed, so a server that
     * disagrees is describing a state this device cannot argue its way out of. */
    const PROTOCOL_ERRORS = ['OP_ID_REUSE', 'INVALID_ENVELOPE', 'INVALID_BASE_REVISION',
        'UNSUPPORTED_DEPENDENCIES', 'UNSATISFIED_DEPENDENCY'];
    /** The body was read and is not storable JSON (a lone surrogate): the same
     * bytes get the same answer. `invalid_request` also answers a body the
     * server could not read, which a retry can fix.
     * @param {PrksSyncResponse} response
     * @param {PrksSyncAnswer} data */
    function contentRefused(response, data) {
        return response.status === 400 && data.code === 'invalid_request' && data.error === 'invalid_json';
    }
    const MAX_DISCARD_NOTES = 10;
    /* An entity the operation names was merged into another. The answer is
     * the same for every family and forever, so it is settled here: the
     * family only says whether its outcome is worth a conflict or a discard.
     * The refusal names `<kind>_id` and `target_<kind>_id`. */
    /** @typedef {{ kind: string, id: RegExp, reconcile: 'reconcileWorkMerged' | 'reconcilePersonMerged' }} MergeRule */
    /** @type {ReadonlyMap<string, MergeRule>} */
    const MERGED = new Map([
        // Either Work generator form (entity_ids.is_generated): legacy 8-hex or 32-hex.
        ['WORK_MERGED', { kind: 'work', id: /^W-[0-9A-F]{8}(?:[0-9A-F]{24})?$/, reconcile: 'reconcileWorkMerged' }],
        ['PERSON_MERGED', { kind: 'person', id: /^P-[0-9A-F]{32}$/, reconcile: 'reconcilePersonMerged' }],
    ]);
    /** @param {unknown} value @returns {value is PrksSyncAnswer} */
    function isAnswer(value) {
        return value !== null && typeof value === 'object';
    }
    /** A string `code`, or null.
     * @param {PrksSyncAnswer | null | undefined} data */
    function codeOf(data) {
        return data && typeof data.code === 'string' ? data.code : null;
    }
    /** The rule and both ids of a well-formed merged refusal; null for anything else.
     * @param {PrksSyncResponse} response
     * @param {PrksSyncAnswer} data
     * @returns {{ rule: MergeRule, ids: PrksMergedIds } | null} */
    function mergedRefusal(response, data) {
        const code = codeOf(data);
        const rule = response.status === 409 && code ? MERGED.get(code) : null;
        if (!rule) return null;
        const sourceKey = rule.kind + '_id';
        const targetKey = 'target_' + rule.kind + '_id';
        const source = data[sourceKey];
        const target = data[targetKey];
        if (typeof source !== 'string' || !rule.id.test(source) ||
            typeof target !== 'string' || !rule.id.test(target)) return null;
        return { rule, ids: { [sourceKey]: source, [targetKey]: target } };
    }
    /** @param {PrksSyncAnswer | null | undefined} result */
    function blocksDependents(result) {
        const code = codeOf(result);
        return code === 'DEPENDENCY_FAILED' || (code !== null && MERGED.has(code));
    }
    /* Refusals the server answers before any route runs (backend/api/session.py
     * admission): the operation was never executed, so it is HELD -- kept
     * pending, never settled or retired -- until the session is good again.
     * An expired session pauses the queue; it never drops it (§10.4). */
    const HOLD_RETRY_MS = 30000;
    /** @typedef {'signed_out' | 'refused' | 'epoch'} AdmissionHold */
    /** @type {Readonly<Record<AdmissionHold, string>>} */
    const HOLD_LABELS = {
        signed_out: 'Waiting for sign-in.',
        refused: 'Refused for this account; waiting.',
        epoch: 'Waiting for the Library to be confirmed.',
    };
    const EPOCH_HEADER = 'PRKS-Library-Epoch';
    // Not renewed: a request still live when the lease lapses may be sent again
    // by the tab that recovers the claim, and the server applies it once.
    const CLAIM_LEASE_MS = 120000;
    /**
     * @param {PrksSyncResponse} response
     * @param {PrksSyncAnswer | null} data
     * @returns {AdmissionHold | null} */
    function admissionHold(response, data) {
        const code = data && (data.code || data.error);
        if (response.status === 401) return 'signed_out';
        if (response.status === 403) return 'refused';
        if (response.status === 400 && code === 'LIBRARY_EPOCH_REQUIRED') return 'epoch';
        if (response.status === 409 && code === 'LIBRARY_EPOCH_CHANGED') return 'epoch';
        return null;
    }
    /** @param {string} a @param {string} b */
    function newerEpoch(a, b) {
        if (a.length !== b.length) return a.length > b.length;
        return a > b;
    }
    // The coordinator hands the answer over at its headers and does not pass
    // the request's signal on, so the body has a deadline of its own.
    const BODY_DEADLINE_MS = 20000;
    /** The parsed body, or null when it is not JSON. Rejects when it stalls,
     * and ends the download, which would keep one of the browser's connections.
     * @param {PrksSyncResponse} response
     * @param {AbortController} download
     * @returns {Promise<unknown>} */
    async function readBody(response, download) {
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        const stalled = new Promise((_resolve, reject) => {
            timer = setTimeout(() => {
                reject(new Error('answer_stalled'));
                download.abort();
            }, BODY_DEADLINE_MS);
        });
        try {
            return await Promise.race([response.json().catch(() => null), stalled]);
        } finally { clearTimeout(timer); }
    }
    const SETTLE_POLL_MS = 100;
    // A browser runs a timer with a longer delay at once.
    const MAX_TIMER_MS = 2 ** 31 - 1;
    /**
     * @param {PrksSyncRuntimeDeps} deps
     * @returns {PrksSyncRuntime} */
    function createRuntime(deps) {
        const store = deps.store;
        /** @type {Readonly<Record<string, PrksSyncHandler>>} */
        const handlers = deps.handlers || {};
        /** @param {PrksSyncOperation} op */
        const supported = op => Object.prototype.hasOwnProperty.call(handlers, op.operation);
        /** @type {Set<(event: PrksSyncEvent) => void>} */
        const listeners = new Set();
        /** @type {{ operation: string, entity_id: string, code: string }[]} */
        const discarded = [];
        // Why delivery is paused, or null. 'changed', 'logged_out' and
        // 'unbound' last for the page: its store belongs to a scope that is
        // no longer signed in here.
        const PERMANENT = ['changed', 'logged_out', 'unbound'];
        /** @type {string | null} */
        let held = null;
        let running = false, wakeAgain = false, recovered = false, stopped = false;
        // Transport failures since the server last answered.
        let failures = 0;
        /** @type {number | undefined} */
        let timer;
        /** @type {number | undefined} */
        let leaseTimer;
        const now = deps.now || Date.now;
        // Web Locks make this runtime the only sender; without them every tab
        // sends, and a claim names its sender.
        const owner = deps.lock ? null : 'r-' + Math.random().toString(36).slice(2) + now().toString(36);
        /** @param {string} reason */
        function hold(reason) {
            const changed = held !== reason;
            held = reason;
            if (changed) emit({ held: reason });
            if (PERMANENT.indexOf(reason) === -1) schedule(HOLD_RETRY_MS);
        }
        function release() {
            if (held === null) return;
            held = null;
            emit({ held: null });
        }
        function permanentlyHeld() {
            return held !== null && PERMANENT.indexOf(held) !== -1;
        }
        /** @type {(() => void) | null} */
        let stopConflictRelay = null;
        // Web Locks let one tab send another tab's row: the sender relays the
        // server's answer, so the tab that made the change can learn it. An
        // ACK arrives as `relayed`, never as `acknowledged`: only an owner
        // that proves the change is its own may take it. A refusal, from the
        // server or from a local change, is already in the shared store, so
        // subscribers only read it again.
        const relay = deps.relay;
        if (relay) {
            relay.subscribe(event => {
                if (!event || permanentlyHeld()) return;
                if (event.acknowledged && event.op) emit({ relayed: event });
                else if (event.undoRefused) emit({ undoRefused: event.undoRefused });
                else if (event.conflicted) emit(event.op ? { refused: event.op } : {});
                else if (event.heldChanged) emit({ heldChanged: true });
            });
            if (typeof store.onConflictsChanged === 'function') {
                stopConflictRelay = store.onConflictsChanged(() => relay.post({ conflicted: true }));
            }
        }
        const stopHeldRelay = typeof store.onHeldChanged === 'function' ? store.onHeldChanged(() => {
            emit({ heldChanged: true });
            if (relay) relay.post({ heldChanged: true });
        }) : null;
        // Another account signed in here, or this one signed out: nothing
        // more is sent from this page.
        if (deps.session && typeof deps.session.subscribe === 'function') {
            deps.session.subscribe(/** @param {PrksScopeEvent} event */ event => {
                if (event && event.type === 'signed-in' && held === 'signed_out') release();
                if (event && (event.type === 'epoch' || event.type === 'role' || event.type === 'signed-in')) { void wake(); return; }
                if (event && event.type === 'signed-out') { hold('signed_out'); return; }
                if (!event || event.type !== 'retired') return;
                hold(event.reason === 'logged_out' ? 'logged_out' : 'changed');
            });
        }
        /* The Library was restored (§10.4, §11.4): the server named a newer
         * epoch than the queue's. Every operation of an older epoch leaves the
         * queue for review before anything else is sent. */
        async function fenceEpoch() {
            const latest = deps.session && typeof deps.session.latestEpoch === 'function'
                ? deps.session.latestEpoch() : null;
            if (!latest || typeof store.advanceEpoch !== 'function') return;
            const moved = await store.advanceEpoch(latest);
            if (moved > 0) emit({ restored: moved });
        }
        /* A Reader sends nothing. What waits leaves the queue until the user,
         * with a role that can edit, asks to send it. A page in the background
         * can know an old role, and the queue is shared with every page of the
         * account, so the server confirms the role first unless `checked`. That
         * read is for a change that waits: an offline or idle page asks nothing. */
        async function heldForRole(checked = false) {
            const reader = () => !!deps.session && typeof deps.session.readOnly === 'function' && deps.session.readOnly();
            if (!reader()) return false;
            if (!checked) {
                if (!deps.online() || !(await store.listOperations()).some(op => op.status !== 'acknowledged')) return true;
                if (!await sessionAllowsSend()) return true;
            }
            if (!reader()) return false;
            if (typeof store.holdForRole === 'function') {
                const moved = await store.holdForRole();
                if (moved > 0) emit({ roleHeld: moved });
            }
            return true;
        }
        /** @param {PrksSyncSession} session */
        function retiredReason(session) {
            const reason = typeof session.retiredReason === 'function' ? session.retiredReason() : null;
            return reason === 'logged_out' ? 'logged_out' : 'changed';
        }
        /* Before a send: is the session still this store's scope? Without a
         * session check (Node tests) every send is allowed. */
        async function sessionAllowsSend() {
            if (!deps.session) return true;
            const state = await deps.session.verify();
            if (state === 'same') { release(); return true; }
            if (state === 'unreachable') { schedule(5000); return false; }
            hold(PERMANENT.indexOf(state) !== -1 ? state : 'signed_out');
            return false;
        }
        /** @param {PrksSyncEvent} [event] */
        function emit(event) {
            listeners.forEach(fn => { try { fn(event || {}); } catch (_) { /* subscriber isolation */ } });
        }
        /** @param {number} ms */
        function schedule(ms) {
            clearTimeout(timer);
            if (stopped) return;
            timer = setTimeout(wake, Math.min(ms, MAX_TIMER_MS));
        }
        /* One startup pass over residue an interrupted process left behind:
         * `acknowledged` means reconciliation had already committed before the
         * crash, so the row is retired. */
        async function retireResidue() {
            for (const op of await store.listOperations()) {
                if (supported(op) && op.status === 'acknowledged') await retire(op.op_id);
            }
            recovered = true;
        }
        /* The Web Lock is held for a whole send, so a `syncing` row seen while
         * holding it belongs to a sender that is gone: a closed tab, or a
         * crashed one. It resumes under its ORIGINAL op_id -- the server
         * ledger decides whether that envelope already applied, so minting a
         * replacement would be the one way to apply it twice. */
        async function resumeOrphans() {
            for (const op of await store.listOperations()) {
                if (supported(op) && op.status === 'syncing') {
                    await store.updateOperationSyncState(op.op_id, { status: 'pending' });
                }
            }
        }
        /* Without Web Locks a syncing row may be another tab's live send. It
         * is recovered only once its lease has lapsed. */
        /** Resolves true when it returned a lapsed claim to pending. */
        async function recoverLapsedClaims() {
            let next = Infinity, freed = false;
            for (const op of await store.listOperations()) {
                if (!supported(op) || op.status !== 'syncing') continue;
                const until = op.claim_until;
                const live = until !== undefined && until > now() ? until
                    : await store.recoverLapsedClaim(op.op_id, now());
                if (live) next = Math.min(next, live);
                else freed = true;
            }
            clearTimeout(leaseTimer);
            if (next !== Infinity && !stopped) leaseTimer = setTimeout(wake, Math.min(next - now() + Math.random() * 500, MAX_TIMER_MS));
            return freed;
        }
        /* The server's `sync_operations` ledger is the durable idempotency
         * history; the browser keeps no record of completed operations. A
         * failed retirement is harmless residue the next startup clears. */
        /** @param {string} opId @returns {Promise<void>} */
        async function retire(opId) {
            const all = await store.listOperations();
            const row = all.find(op => op && op.op_id === opId);
            if (all.some(op => op && op.op_id !== opId &&
                    Array.isArray(op.depends_on) && op.depends_on.indexOf(opId) !== -1)) {
                return;
            }
            try { await store.deleteAcknowledgedOperation(opId); } catch (_) { /* cleared on next startup */ }
            if (row && Array.isArray(row.depends_on)) {
                for (let i = 0; i < row.depends_on.length; i += 1) {
                    await retire(row.depends_on[i]);
                }
            }
        }
        /* A terminal semantic outcome is not a transport failure, and what it
         * is worth to the user is the family's call. A deliberate edit becomes
         * a conflict the user resolves. An activity event has no resolution to
         * offer -- "apply my open event to a Work that no longer exists" is not
         * a choice anyone can make -- so it is consumed and noted instead.
         *
         * A consumed row passes through `acknowledged` on its way out: in this
         * store that status means "the server has spoken and nothing further is
         * owed", which is exactly true here, and it keeps the local store's
         * guard that only such a row may ever be deleted. */
        /**
         * @param {PrksSyncOperation} op
         * @param {PrksSyncDisposition | null | undefined} disposition */
        async function settle(op, disposition) {
            const undone = !!op.local_context && op.local_context.undo === true;
            let outcome = disposition || {};
            if (undone && outcome.conflict) {
                if (deps.discardOperation) deps.discardOperation(op);
                outcome = { discard: String(outcome.conflict.code) };
            }
            if (outcome.conflict) {
                if (!await store.updateOperationSyncState(op.op_id, {
                    status: 'conflict', server_result: outcome.conflict, last_error: null }, op)) return;
                // A terminal construction refusal cannot satisfy its
                // dependents. The family's policy also drives crash recovery.
                if (handlers[op.operation].failDependentsOnConflict === true ||
                    blocksDependents(outcome.conflict)) {
                    await blockDependents(op.op_id);
                }
                const refused = Object.assign({}, op, { status: 'conflict', server_result: outcome.conflict });
                emit({ refused });
                if (deps.relay) deps.relay.post({ conflicted: true, op: refused });
                return;
            }
            /* The consumed row records WHY it was consumed.
             *
             * `acknowledged` here means "the server has spoken and nothing
             * further is owed", which covers both a successful apply and a
             * terminal refusal -- and a dependent operation must be able to
             * tell those apart. Without this marker a FAILED prerequisite
             * looked exactly like a successful one, so a link to a Person
             * whose creation the server refused became eligible to send, and
             * the server then refused that too. */
            if (!await store.updateOperationSyncState(op.op_id, {
                status: 'acknowledged', last_error: null,
                server_result: { code: String(outcome.discard || 'unknown') } }, op)) return;
            /* Anything waiting on it can never succeed now. Surfaced as a
             * conflict rather than left silently stuck: the user's intent is
             * still real, and Diagnostics is where they can discard it. */
            await blockDependents(op.op_id);
            await retire(op.op_id);
            // In-memory and bounded: worth surfacing in Diagnostics, not worth
            // durable storage of its own.
            discarded.unshift({ operation: op.operation, entity_id: op.entity_id,
                code: String(outcome.discard || 'unknown') });
            discarded.length = Math.min(discarded.length, MAX_DISCARD_NOTES);
            if (undone && deps.relay) deps.relay.post({ undoRefused: op });
            emit(undone ? { undoRefused: op } : undefined);
        }
        /* A prerequisite that SUCCEEDED. `acknowledged` alone is not enough:
         * a terminally refused operation is also marked acknowledged on its way
         * out, and treating that as ready would send a dependent the server is
         * certain to reject. The recorded result is what separates them. */
        /** @param {PrksSyncOperation | undefined} dep */
        function dependencySucceeded(dep) {
            return !!dep && dep.status === 'acknowledged' && !dep.server_result;
        }
        /**
         * @param {PrksSyncOperation} op
         * @param {ReadonlyMap<string, PrksSyncOperation>} byId */
        function dependenciesReady(op, byId) {
            const deps = Array.isArray(op.depends_on) ? op.depends_on : [];
            for (let i = 0; i < deps.length; i += 1) {
                if (!dependencySucceeded(byId.get(deps[i]))) return false;
            }
            /* A family may declare an additional read-only ordering barrier
             * beyond mandatory successful dependencies. The handler owns its
             * domain's semantics; the coordinator supplies the current queue
             * snapshot and never interprets family-specific operation names
             * or payloads. The predicate must not mutate the queue. */
            const handler = handlers[op.operation];
            return !handler || typeof handler.readyToSend !== 'function' ||
                handler.readyToSend(op, byId);
        }
        /* Everything waiting on a failed prerequisite becomes unresolvable --
         * TRANSITIVELY, and in one atomic step, which is why the store does the
         * walk rather than this module.
         *
         * Marking only the direct dependents was a half-propagation: in a chain
         * A -> B -> C, refusing A turned B into a conflict but left C pending
         * forever, waiting on a prerequisite that had itself become a decision
         * the user still has to make. The store owns the dependency graph, so
         * it is the only place that can settle all of it at once. */
        /** @param {string} opId */
        async function blockDependents(opId) {
            try {
                await store.markDependentsFailed(opId);
            } catch (_) {
                // The parent was already durably settled. Never revert it to
                // pending or silently abandon dependents on a failed IDB write.
                schedule(5000);
            }
        }
        /* A crash or failed IDB transaction can interrupt the dependent walk
         * after its parent is durably refused. Repair those pending descendants
         * on each wake (even offline), including consumed/acknowledged refusals.
         * A terminal DEPENDENCY_FAILED descendant is also a repair root.
         *
         * Only open a readwrite transaction when a direct dependent remains
         * unsettled; settled conflicts otherwise cost nothing on every wake.
         * Failure is isolated per root: one broken/quota-limited write must not
         * starve unrelated operations or acknowledgements that free storage. */
        async function repairTerminalConflictDependents() {
            const all = await store.listOperations();
            /** @type {Set<string>} */
            const waitingOn = new Set();
            all.forEach(op => {
                if (!op || (op.status !== 'pending' && op.status !== 'syncing')) return;
                (op.depends_on || []).forEach(id => waitingOn.add(id));
            });
            for (const op of all) {
                if (!op || !waitingOn.has(op.op_id)) continue;
                const terminalConflict = op.status === 'conflict' && (
                    (supported(op) && handlers[op.operation].failDependentsOnConflict === true) ||
                    blocksDependents(op.server_result));
                const consumedRefusal = op.status === 'acknowledged' && !!op.server_result;
                if (!terminalConflict && !consumedRefusal) continue;
                try {
                    const marked = await store.markDependentsFailed(op.op_id);
                    if (marked.length) {
                        emit();
                        if (deps.relay) deps.relay.post({ conflicted: true, op });
                    }
                } catch (_) {
                    // Keep trying after durable write failures without blocking
                    // unrelated pending work in the send loop below.
                    schedule(5000);
                }
            }
        }
        /** @param {number} failed */
        function backoffMs(failed) {
            return Math.min(60000, 1000 * 2 ** Math.min(failed, 6));
        }
        /** How long `op` still waits after its last attempt.
         * @param {PrksSyncOperation} op */
        function retryWaitMs(op) {
            if (!op.attempt_count) return 0;
            const elapsed = now() - Date.parse(op.last_attempt_at || '1970-01-01');
            // A stamp ahead of the clock measures nothing (the clock was
            // set back). The row is due; its claim stamps it afresh.
            return elapsed >= 0 ? Math.max(0, backoffMs(op.attempt_count) - elapsed) : 0;
        }
        /* An operation passes an earlier one that waits for its retry only
         * when both are independent edits that touch no common record. Any other
         * pair keeps the queue's order: one may free the name, empty the
         * folder or drop the mention that the other needs. Of those that may
         * go now, the least attempted goes first, so one that always fails
         * cannot take every turn. */
        /** A credit on a Work also writes the Person's aliases.
         * @param {PrksSyncOperation} op
         * @returns {string[]} */
        function recordsOf(op) {
            const person = op.payload && /** @type {{person_id?: unknown}} */ (op.payload).person_id;
            return typeof person === 'string' ? [op.entity_id, person] : [op.entity_id];
        }
        /** @param {readonly PrksSyncOperation[]} ready in queue order */
        function chooseNext(ready) {
            /** @type {PrksSyncOperation | null} */
            let next = null;
            let waitMs = Infinity;
            /** @type {Set<string>} */
            const passed = new Set();
            for (const op of ready) {
                const free = !!deps.independent && deps.independent.has(op.operation);
                if (!free && passed.size) break;
                const records = recordsOf(op);
                const inTurn = !records.some(id => passed.has(id));
                records.forEach(id => passed.add(id));
                if (!inTurn) continue;
                const wait = retryWaitMs(op);
                if (wait > 0) waitMs = Math.min(waitMs, wait);
                else if (!next || (op.attempt_count || 0) < (next.attempt_count || 0)) next = op;
                if (!free || (next && !next.attempt_count)) break;
            }
            return { next, waitMs };
        }
        async function drain() {
            if (permanentlyHeld()) return;
            if (deps.session) {
                const bound = await deps.session.resolve();
                if (deps.session.isRetired()) { hold(retiredReason(deps.session)); return; }
                if (!bound) { hold('unbound'); return; }
            }
            await fenceEpoch();
            if (!recovered) await retireResidue();
            if (owner) await recoverLapsedClaims();
            else await resumeOrphans();
            if (await heldForRole()) return;
            await repairTerminalConflictDependents();
            let answered = false;
            while (deps.online()) {
                // A failed request leaves this loop.
                if (answered) failures = 0;
                const all = (await store.listOperations()).filter(supported);
                const pending = all.filter(op => op.status === 'pending');
                if (!pending.length) break;
                const byId = new Map(all.map(op => [op.op_id, op]));
                const { next: candidate, waitMs } = chooseNext(pending.filter(op => dependenciesReady(op, byId)));
                if (!candidate) {
                    if (waitMs !== Infinity) schedule(waitMs + Math.random() * 500);
                    break;
                }
                // Checked before the claim, so a held row's attempt count
                // stays where it was.
                if (!await sessionAllowsSend()) break;
                if (await heldForRole(true)) break;
                const priorAttempts = candidate.attempt_count || 0;
                // The async IndexedDB inventory above may have begun while
                // online and finished after a disconnection. Do not claim a
                // never-sent row after reachability was lost: claimOperation
                // increments attempt_count and irrevocably prevents safe
                // local coalescing even when no request left this browser.
                if (!deps.online()) break;
                // listOperations() may return references to mutable row objects
                // (notably in the in-memory IDB harness). claimOperation()
                // changes status and attempt_count: retain an immutable
                // pre-claim snapshot BEFORE awaiting that transaction, rather
                // than relying on candidate to retain its original values.
                const beforeClaim = {
                    op_id: candidate.op_id,
                    status: candidate.status,
                    attempt_count: candidate.attempt_count,
                    last_attempt_at: candidate.last_attempt_at,
                    sequence: candidate.sequence,
                    created_at: candidate.created_at,
                };
                const op = await store.claimOperation(candidate.op_id,
                    owner ? { owner, until: now() + CLAIM_LEASE_MS } : undefined);
                if (!op) continue;
                // The IDB claim may finish after connectivity closes. At this
                // boundary NO transport has started, so restoring the exact
                // previous row retains the right to coalesce never-sent edits.
                // Never undo a claim after request() begins: the server might
                // already have recorded this operation ID.
                if (!deps.online()) {
                    const restored = await store.releaseClaimBeforeDispatch(op, beforeClaim);
                    if (restored) emit();
                    // A rapid reconnect may have notified a running wake().
                    // One reschedule closes that lost notification without
                    // spinning or attempting a send while disconnected.
                    schedule(0);
                    break;
                }
                const family = handlers[op.operation];
                answered = true;
                emit();
                try {
                    const controller = new AbortController();
                    const timeout = setTimeout(() => controller.abort(), 20000);
                    const download = new AbortController();
                    let response;
                    try {
                        // Sent under the epoch it was made under, never the page's latest.
                        /** @type {Record<string, string>} */
                        const headers = { 'Content-Type': 'application/json' };
                        if (op.library_epoch) headers[EPOCH_HEADER] = op.library_epoch;
                        response = await deps.request('/api/sync/operations', {
                            method: 'POST', headers,
                            body: JSON.stringify(Object.fromEntries(fields.map(k => [k, op[k]]))), signal: controller.signal,
                        }, { bodySignal: download.signal });
                    } finally { clearTimeout(timeout); }
                    if (response.status >= 500) throw new Error('server_unavailable');
                    const parsed = await readBody(response, download);
                    const data = isAnswer(parsed) ? parsed : null;
                    const heldBy = admissionHold(response, data);
                    if (heldBy) {
                        // An admission refusal proves this attempt never ran,
                        // so the claim's attempt is given back: a never-sent
                        // row can still be revised or cancelled locally.
                        if (!await store.updateOperationSyncState(op.op_id, {
                            status: 'pending', attempt_count: priorAttempts, last_error: HOLD_LABELS[heldBy],
                        }, op)) continue;
                        // Another epoch: the session names the Library's, and
                        // a newer one sends this row to review on the next pass.
                        if (heldBy === 'epoch' && await epochMoved(op)) continue;
                        if (heldBy === 'refused' && deps.session) {
                            if (await deps.session.verify() === 'same' && await heldForRole(true)) break;
                        }
                        hold(heldBy);
                        break;
                    }
                    if (data === null) throw new Error('invalid_response');
                    const merged = mergedRefusal(response, data);
                    if (merged) {
                        // Another device merged it: what this device cached of
                        // either entity is stale before the refusal settles.
                        if (op.claim_owner && !await store.holdsClaim(op)) continue;
                        const reconcile = deps[merged.rule.reconcile];
                        if (reconcile && !await reconcile(merged.ids, op)) throw new Error('cache_write_failed');
                        const outcome = family.terminal({ code: data.code }, op) || {};
                        await settle(op, outcome.discard ? { discard: data.code }
                            : { conflict: Object.assign({ code: data.code }, merged.ids) });
                        continue;
                    }
                    if (!family.isResult(data, op)) {
                        const code = codeOf(data);
                        if (response.status >= 400 && code !== null && PROTOCOL_ERRORS.includes(code)) {
                            await settle(op, family.terminal({ code: data.code }, op));
                            continue;
                        }
                        if (contentRefused(response, data)) {
                            await settle(op, family.terminal({ code: 'INVALID_ENVELOPE' }, op));
                            continue;
                        }
                        throw new Error('invalid_response');
                    }
                    if (response.ok && data.code === 'ACKNOWLEDGED') {
                        // A sender whose lease lapsed answers late: the tab
                        // that recovered the claim settles it.
                        if (op.claim_owner && !await store.holdsClaim(op)) continue;
                        if (!await family.reconcile(data, op)) throw new Error('cache_write_failed');
                        if (!await store.updateOperationSyncState(op.op_id,
                            { status: 'acknowledged', last_error: null, server_revision: data.server_revision }, op)) continue;
                        // The operation travels with its acknowledgement: a
                        // family whose ACK deliberately omits part of the
                        // result reconstructs it from the immutable envelope,
                        // and the coordinator needs to know nothing about that.
                        const ack = { acknowledged: data, operation: op.operation, op };
                        emit(ack);
                        if (deps.relay) deps.relay.post(ack);
                        // Only now: the cache is reconciled and the live UI has
                        // seen the ACK, so nothing still needs this row.
                        await retire(op.op_id);
                    } else {
                        await settle(op, family.terminal(data, op));
                    }
                } catch (_) {
                    await store.updateOperationSyncState(op.op_id, { status: 'pending', last_error: 'Sync failed; retry scheduled.' }, op);
                    emit();
                    schedule(backoffMs(failures) + Math.random() * 500);
                    failures += 1;
                    break;
                }
            }
            // Another tab may have claimed a row after the first scan.
            if (owner && await recoverLapsedClaims()) schedule(0);
        }
        /** After an epoch refusal: did a session read find a newer epoch than `op`'s?
         * @param {PrksSyncOperation} op */
        async function epochMoved(op) {
            if (!deps.session || typeof deps.session.latestEpoch !== 'function' || !op.library_epoch) return false;
            await deps.session.verify();
            const latest = deps.session.latestEpoch();
            if (!latest || !newerEpoch(latest, op.library_epoch)) return false;
            await fenceEpoch();
            return true;
        }
        async function wake() {
            // A drain that already read the queue would miss what this call is about.
            if (running) { wakeAgain = true; return; }
            running = true;
            try {
                do {
                    wakeAgain = false;
                    await lead();
                } while (wakeAgain);
            } finally { running = false; }
        }
        async function lead() {
            try {
                // One leader across browser tabs; recovery cannot reset a live
                // sender's syncing row. The IDB claim also arbitrates UI races.
                if (deps.lock) {
                    let acquired = false;
                    await deps.lock(async () => { acquired = true; await drain(); });
                    if (!acquired) schedule(1500 + Math.random() * 500);
                }
                else await drain();
            } catch (_) { schedule(5000); }
        }
        /** Resolves once no operation this page can send is waiting or in
         * flight, or after `timeoutMs`: a read taken after it sees the
         * acknowledged state instead of racing the acknowledgements.
         * @param {number} [timeoutMs] */
        async function settled(timeoutMs) {
            const deadline = Date.now() + (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : 0);
            for (;;) {
                let rows;
                try { rows = await store.listOperations(); } catch (_) { return; }
                if (!rows.some(op => supported(op) && (op.status === 'pending' || op.status === 'syncing'))) return;
                if (Date.now() >= deadline) return;
                await new Promise(resolve => { setTimeout(resolve, SETTLE_POLL_MS); });
            }
        }
        /** The one way out of a conflict. 'apply' queues the intent again
         * on the server's revision. 'discard' first stales what the operation
         * covered, so a refused discard keeps the row. 'adopted' is for a
         * caller that already reconciled the server's answer into the cache.
         * @param {PrksSyncOperation} op
         * @param {'apply' | 'discard' | 'adopted'} choice */
        async function resolveConflict(op, choice) {
            if (choice !== 'apply' && choice !== 'discard' && choice !== 'adopted') {
                throw new TypeError('Unknown conflict resolution: ' + String(choice));
            }
            if (typeof store.resolveConflict !== 'function') throw new TypeError('The durable queue cannot resolve a conflict.');
            try {
                if (choice === 'discard') {
                    const discardOperation = deps.discardOperation;
                    if (typeof discardOperation !== 'function') throw new TypeError('No owner decides what a discard stales.');
                    // Inside the removing transaction: a conflict another tab
                    // resolved first must not stale the cache it refreshed.
                    await store.resolveConflict(op.op_id, false, row => { discardOperation(row); });
                } else {
                    await store.resolveConflict(op.op_id, choice === 'apply');
                }
            } finally {
                emit();
                void wake();
            }
        }
        return { wake, settled, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
            store, resolveConflict, changed() { emit(); void wake(); },
            stop() { stopped = true; clearTimeout(timer); clearTimeout(leaseTimer); if (stopConflictRelay) stopConflictRelay(); if (stopHeldRelay) stopHeldRelay(); },
            discarded: () => discarded.slice(), held: () => held };
    }
    /* Reachability is OBSERVED, never assumed. The offline runtime starts in a
     * provisional `online` state before any probe has answered, and
     * navigator.onLine reports link state rather than PRKS reachability.
     * Sending on either would claim a never-sent operation -- moving its
     * attempt_count off 0 -- and the client would then have to assume the
     * server may already hold it, permanently forfeiting the local right to
     * coalesce or cancel it. So the gate stays shut until the offline runtime
     * publishes its first real connectivity result. */
    /**
     * @param {(fn: () => void) => unknown} subscribe
     * @param {() => string} getState
     * @param {() => void} [onObserved] */
    function createConnectivityGate(subscribe, getState, onObserved) {
        let observed = false;
        subscribe(() => { observed = true; if (onObserved) onObserved(); });
        return () => observed && getState() === 'online';
    }
    /* Acknowledgements and refusals between the tabs of one signed-in scope.
     * A message names its scope's database; another scope's is ignored, and
     * so is one made under another Library epoch than this page's. */
    /**
     * @param {PrksAckRelayScope | null | undefined} scope
     * @returns {PrksSyncRelay | null} */
    function createAckRelay(scope) {
        if (typeof root.BroadcastChannel !== 'function' || !scope || typeof scope.dbName !== 'function') return null;
        /** @type {BroadcastChannel} */
        let channel;
        try { channel = new root.BroadcastChannel('prks-sync-acknowledged'); } catch (_) { return null; }
        const database = () => Promise.resolve().then(() => scope.dbName('local')).catch(() => null);
        return {
            post(event) {
                const epoch = typeof scope.pageEpoch === 'function' ? scope.pageEpoch() : null;
                void database().then(db => { if (db) channel.postMessage({ db, epoch, event }); }).catch(() => {});
            },
            subscribe(fn) {
                channel.addEventListener('message', /** @param {MessageEvent<PrksSyncRelayMessage | null>} message */ message => {
                    const data = message && message.data;
                    if (!data || !data.db) return;
                    void database().then(db => {
                        const op = data.event && data.event.op;
                        const made = op ? op.library_epoch : data.epoch;
                        const epoch = typeof scope.pageEpoch === 'function' ? scope.pageEpoch() : null;
                        if (db === data.db && epoch && made === epoch) fn(data.event);
                    });
                });
            },
        };
    }
    root.createPrksSyncRuntime = createRuntime;
    root.createPrksSyncAckRelay = createAckRelay;
    root.createPrksConnectivityGate = createConnectivityGate;
    if (!root.document) return;
    const store = root.createPrksLocalStore();
    root.prksSyncOrder = { readWatermark: store.readWatermark, operationOrder: store.operationOrder };
    root.prksMergeRepairs = { record: store.recordMergeRepair, list: store.listMergeRepairs,
        clear: store.clearMergeRepair };
    // Without a device id a read before the first save has no watermark.
    void store.getOrCreateDeviceId().catch(() => {});
    /** @type {PrksSyncRuntime | null} */
    let runtime = null;
    const online = createConnectivityGate(root.prksOfflineRuntimeSubscribe,
        root.prksOfflineRuntimeState, () => { if (runtime) runtime.changed(); });
    runtime = createRuntime({ store, online, session: root.prksBrowserScope,
        relay: createAckRelay(root.prksBrowserScope),
        request: (...args) => root.prksRequest(...args),
        discardOperation: op => {
            if (typeof root.prksOfflineDiscardOperation !== 'function') throw new TypeError('The offline runtime is not loaded.');
            root.prksOfflineDiscardOperation(op);
        },
        reconcileWorkMerged: (result, op) => typeof root.prksOfflineReconcileMergedWork === 'function'
            ? root.prksOfflineReconcileMergedWork(result, op) : true,
        reconcilePersonMerged: (result, op) => typeof root.prksOfflineReconcileMergedPerson === 'function'
            ? root.prksOfflineReconcileMergedPerson(result, op) : true,
        // Edits of one Work or Person that mean the same whatever another one's
        // edit does. A playlist append and every create, move and delete is
        // left out: those keep their place in the queue.
        independent: new Set(['MARK_WORK_OPENED', 'SET_WORK_METADATA_FIELD', 'SET_WORK_SOURCE',
            'SET_WORK_RESEARCH_NOTE', 'SET_WORK_PRIVATE_NOTE', 'ADD_WORK_TAG', 'REMOVE_WORK_TAG', 'SET_WORK_FOLDER',
            'ADD_WORK_PERSON_ROLE', 'REMOVE_WORK_PERSON_ROLE', 'SET_WORK_PERSON_ROLE_CREDIT',
            'CREATE_PDF_ANNOTATION', 'SET_PDF_ANNOTATION', 'DELETE_PDF_ANNOTATION', 'SET_PERSON_METADATA_FIELD']),
        // The registry, in one readable place. Families share a handler
        // when they share meaning, not when they share a code path.
        handlers: {
            // The Tag VOCABULARY, as opposed to the relationship below.
            // Folders. Moving one is a FIELD; which folder a Work is in is a
            // field on the WORK, because a Work is in at most one folder.
            CREATE_FOLDER: root.prksFolderCreateSyncHandler,
            SET_FOLDER_FIELD: root.prksFolderFieldSyncHandler,
            DELETE_FOLDER: root.prksFolderDeleteSyncHandler,
            SET_WORK_FOLDER: root.prksWorkFolderSyncHandler,
            CREATE_POSITION: root.prksPositionCreateSyncHandler,
            SET_POSITION_FIELD: root.prksPositionFieldSyncHandler,
            DELETE_POSITION: root.prksPositionDeleteSyncHandler,
            CREATE_NOTE: root.prksNoteCreateSyncHandler,
            SET_NOTE_FIELD: root.prksNoteFieldSyncHandler,
            DELETE_NOTE: root.prksNoteDeleteSyncHandler,
            CREATE_PASSAGE: root.prksPassageCreateSyncHandler,
            SET_PASSAGE_FIELDS: root.prksPassageFieldsSyncHandler,
            DELETE_PASSAGE: root.prksPassageDeleteSyncHandler,
            // Arguments and Stances. Construction carries the initial
            // sources and targets, so the server can never acknowledge a
            // half-connected record. The two lists are AGGREGATES, and
            // targets are one aggregate over both kinds of target.
            CREATE_ARGUMENT: root.prksArgumentCreateSyncHandler,
            SET_ARGUMENT_FIELD: root.prksArgumentFieldSyncHandler,
            SET_ARGUMENT_SOURCES: root.prksArgumentSourcesSyncHandler,
            SET_ARGUMENT_TARGETS: root.prksArgumentTargetsSyncHandler,
            DELETE_ARGUMENT: root.prksArgumentDeleteSyncHandler,
            CREATE_CONCEPT: root.prksConceptCreateSyncHandler,
            SET_CONCEPT_FIELD: root.prksConceptFieldSyncHandler,
            SET_CONCEPT_IDENTITY: root.prksConceptIdentitySyncHandler,
            SET_CONCEPT_PARENTS: root.prksConceptParentsSyncHandler,
            DELETE_CONCEPT: root.prksConceptDeleteSyncHandler,
            CREATE_PLAYLIST: root.prksPlaylistCreateSyncHandler,
            SET_PLAYLIST_FIELD: root.prksPlaylistFieldSyncHandler,
            REORDER_PLAYLIST_ITEMS: root.prksPlaylistOrderSyncHandler,
            DELETE_PLAYLIST: root.prksPlaylistDeleteSyncHandler,
            SET_WORK_PLAYLIST: root.prksWorkPlaylistSyncHandler,
            CREATE_TAG: root.prksTagCreateSyncHandler,
            SET_TAG_FIELD: root.prksTagFieldSyncHandler,
            DELETE_TAG: root.prksTagDeleteSyncHandler,
            MERGE_TAG: root.prksTagMergeSyncHandler,
            ADD_WORK_TAG: root.prksWorkTagSyncHandler,
            REMOVE_WORK_TAG: root.prksWorkTagSyncHandler,
            ADD_FOLDER_TAG: root.prksFolderTagSyncHandler,
            REMOVE_FOLDER_TAG: root.prksFolderTagSyncHandler,
            MARK_WORK_OPENED: root.prksWorkOpenSyncHandler,
            SET_WORK_METADATA_FIELD: root.prksWorkMetadataSyncHandler,
            // Source identity is an AGGREGATE, not a field: one decision, one
            // revision, one conflict, four columns.
            SET_WORK_SOURCE: root.prksWorkSourceSyncHandler,
            CREATE_WORK: root.prksWorkCreateSyncHandler,
            DELETE_WORK: root.prksWorkDeleteSyncHandler,
            SET_WORK_RESEARCH_NOTE: root.prksNoteSyncHandler,
            SET_WORK_PRIVATE_NOTE: root.prksNoteSyncHandler,
            // A Work-Person link is an ELEMENT: one person, one role, its own
            // revision. All three name that element's state, so they share a
            // handler and a scope.
            ADD_WORK_PERSON_ROLE: root.prksWorkRoleSyncHandler,
            REMOVE_WORK_PERSON_ROLE: root.prksWorkRoleSyncHandler,
            SET_WORK_PERSON_ROLE_CREDIT: root.prksWorkRoleSyncHandler,
            CREATE_PDF_ANNOTATION: root.prksPdfAnnotationSyncHandler,
            SET_PDF_ANNOTATION: root.prksPdfAnnotationSyncHandler,
            DELETE_PDF_ANNOTATION: root.prksPdfAnnotationSyncHandler,
            CREATE_PERSON: root.prksPersonSyncHandler,
            DELETE_PERSON: root.prksPersonDeleteSyncHandler,
            // Editing a Person is FIELD-scoped, like Work metadata and for
            // the same reason: a biography and a birth date are separate
            // decisions, and a profile-wide unit would manufacture conflicts
            // between devices that changed different things.
            SET_PERSON_METADATA_FIELD: root.prksPersonMetadataSyncHandler,
            // Person Groups: four shapes over one entity. Membership is an
            // ELEMENT keyed by (group, person), so add and remove name the
            // same scope and share a handler.
            CREATE_PERSON_GROUP: root.prksPersonGroupCreateSyncHandler,
            SET_PERSON_GROUP_FIELD: root.prksPersonGroupFieldSyncHandler,
            ADD_PERSON_GROUP_MEMBER: root.prksPersonGroupMemberSyncHandler,
            REMOVE_PERSON_GROUP_MEMBER: root.prksPersonGroupMemberSyncHandler,
            DELETE_PERSON_GROUP: root.prksPersonGroupDeleteSyncHandler,
            // Research Projects. A Project, a question and a link are each
            // one aggregate on one revision; one handler reads every answer.
            CREATE_PROJECT: root.prksProjectCreateSyncHandler,
            SET_PROJECT_FIELDS: root.prksProjectSyncHandler,
            DELETE_PROJECT: root.prksProjectSyncHandler,
            CREATE_PROJECT_QUESTION: root.prksProjectCreateSyncHandler,
            SET_PROJECT_QUESTION_FIELDS: root.prksProjectSyncHandler,
            MOVE_PROJECT_QUESTION: root.prksProjectSyncHandler,
            DELETE_PROJECT_QUESTION: root.prksProjectSyncHandler,
            CREATE_PROJECT_LINK: root.prksProjectCreateSyncHandler,
            SET_PROJECT_LINK_FIELDS: root.prksProjectSyncHandler,
            DELETE_PROJECT_LINK: root.prksProjectSyncHandler,
            MOVE_PROJECT_LINK: root.prksProjectMoveSyncHandler,
        },
        lock: root.navigator.locks ? fn => root.navigator.locks.request('prks-sync', { ifAvailable: true }, lock => lock ? fn() : undefined) : null,
    });
    root.prksSync = runtime;
    root.addEventListener('focus', () => runtime.changed());
    // Durable rows, including conflicts, are discoverable after cache clearing.
    root.prksSyncDiagnostics = async () => Object.assign(await store.stats(),
        { discarded: runtime.discarded(), held: runtime.held() });
    if (typeof root.prksArmLiveWorkLifecycleHydration === 'function') {
        root.prksArmLiveWorkLifecycleHydration();
    }
    void runtime.wake();
})(typeof window === 'undefined' ? globalThis : window);
