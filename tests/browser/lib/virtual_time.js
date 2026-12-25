'use strict';
/* A clock for Node selftests that never waits. Timers fire in due order, and
 * the clock (`Date`, `performance.now`) moves to the next one only when no
 * other work is left: a 30 s deadline costs nothing, and it cannot fire before
 * work that is still running. Install it before the code under test loads.
 *
 * A `vm` context keeps its own `Date`: pass the global one into it when the
 * code there reads the time. */

// Immediates, I/O callbacks and message ports each run in a turn of their own.
const IDLE_TURNS = 3;

function installVirtualTime() {
    const real = { setImmediate, clearImmediate, Date };
    const start = Date.now();
    let elapsed = 0;
    let sequence = 0;
    let running = false;
    let idle = 0;
    const timers = new Map();
    const immediates = new Set();

    class Timer {
        constructor(fn, ms, args, repeat) {
            this.id = ++sequence;
            this.fn = fn;
            this.args = args;
            // Node's own minimum: a loop of zero delays must still reach a deadline.
            this.ms = ms >= 1 ? Number(ms) : 1;
            this.repeat = repeat;
            this.held = true;
            this.refresh();
        }
        refresh() {
            this.due = elapsed + this.ms;
            this.order = ++sequence;
            timers.set(this.id, this);
            pump();
            return this;
        }
        ref() { this.held = true; pump(); return this; }
        unref() { this.held = false; return this; }
        hasRef() { return this.held; }
        close() { timers.delete(this.id); return this; }
        [Symbol.toPrimitive]() { return this.id; }
    }

    const clear = (timer) => {
        if (timer !== undefined && timer !== null) timers.delete(Number(timer));
    };
    // FSReqCallback, FSReqPromise and CloseReq (the close of a file handle).
    const busy = () => immediates.size > 0
        || process.getActiveResourcesInfo().some((name) => name.includes('Req'));

    function fireNext() {
        let next = null;
        for (const timer of timers.values()) {
            if (!next || timer.due < next.due || (timer.due === next.due && timer.order < next.order)) next = timer;
        }
        elapsed = Math.max(elapsed, next.due);
        if (next.repeat) next.refresh();
        else timers.delete(next.id);
        next.fn(...next.args);
    }

    function turn() {
        running = false;
        idle = busy() ? 0 : idle + 1;
        if (idle < IDLE_TURNS) {
            pump();
            return;
        }
        idle = 0;
        try {
            if (timers.size) fireNext();
        } finally {
            pump();
        }
    }

    function pump() {
        if (running || ![...timers.values()].some((timer) => timer.held)) return;
        running = true;
        real.setImmediate(turn);
    }

    globalThis.setTimeout = (fn, ms, ...args) => new Timer(fn, ms, args, false);
    globalThis.setInterval = (fn, ms, ...args) => new Timer(fn, ms, args, true);
    globalThis.clearTimeout = clear;
    globalThis.clearInterval = clear;
    globalThis.setImmediate = (fn, ...args) => {
        const handle = real.setImmediate(() => {
            immediates.delete(handle);
            fn(...args);
        });
        immediates.add(handle);
        return handle;
    };
    globalThis.clearImmediate = (handle) => {
        immediates.delete(handle);
        real.clearImmediate(handle);
    };
    const now = () => start + Math.floor(elapsed);
    globalThis.Date = new Proxy(real.Date, {
        construct: (target, args, self) => Reflect.construct(target, args.length ? args : [now()], self),
        get: (target, key, self) => (key === 'now' ? now : Reflect.get(target, key, self)),
    });
    performance.now = () => elapsed;
}

module.exports = { installVirtualTime };
