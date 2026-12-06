'use strict';

/* Runs `hook(args)` before every `method` call on `cache`, also inside the
 * ACK units the cache hands out. `hook` may wait, write to the cache, or
 * resolve false to fail the call. A failed direct call resolves false. A
 * failed call inside a unit resolves true like any buffered write, and the
 * unit's commit answers 'failed' and writes nothing, as when IndexedDB aborts
 * the transaction. A hook that throws fails the call the same way. Returns a function that removes the hook. */
function hookCache(cache, method, hook) {
    let active = true;
    const fails = async args => {
        if (!active) return false;
        try {
            return await hook(args) === false;
        } catch (_e) {
            return true;
        }
    };
    return intercept(cache, method, () => { active = false; }, direct => async function (...args) {
        if (active && await hook(args) === false) return false;
        return direct.apply(cache, args);
    }, scoped => {
        const own = scoped[method];
        const commit = scoped.commit;
        let doomed = false;
        scoped[method] = async function (...args) {
            if (!await fails(args)) return own.apply(scoped, args);
            doomed = true;
            return true;
        };
        scoped.commit = function () {
            return doomed ? Promise.resolve('failed') : commit.call(scoped);
        };
    });
}

/* Runs `after(args, result)` once every `method` call on `cache` resolved,
 * also inside its units, before the caller sees the result. Returns a
 * function that removes it. */
function afterCacheCall(cache, method, after) {
    let active = true;
    const wrap = (target, call) => async function (...args) {
        const result = await call.apply(target, args);
        if (active) await after(args, result);
        return result;
    };
    return intercept(cache, method, () => { active = false; }, direct => wrap(cache, direct),
        scoped => { scoped[method] = wrap(scoped, scoped[method]); });
}

/* Installs `wrapDirect(cache[method])` and `wrapUnit` on every unit. The
 * returned remover stops this hook only, in any removal order: a later hook
 * that wraps this one keeps working and passes through it. */
function intercept(cache, method, stop, wrapDirect, wrapUnit) {
    const direct = cache[method];
    const unit = cache.unit;
    const hooked = wrapDirect(direct);
    cache[method] = hooked;
    let live = true;
    const hookedUnit = function () {
        const scoped = unit.call(cache);
        if (live) wrapUnit(scoped);
        return scoped;
    };
    if (typeof unit === 'function') cache.unit = hookedUnit;
    return function restore() {
        live = false;
        stop();
        if (cache[method] === hooked) cache[method] = direct;
        if (cache.unit === hookedUnit) cache.unit = unit;
    };
}

/* A view of `cache` whose `method` reads fail where `fails(args)` says so
 * (every one by default): they resolve null, and a unit that made one cannot
 * commit. */
function withFailingReads(cache, method, fails = () => true) {
    const view = Object.assign(Object.create(Object.getPrototypeOf(cache)), cache);
    view[method] = async (...args) => (fails(args) ? null : cache[method](...args));
    view.unit = function () {
        const scoped = cache.unit();
        const read = scoped[method];
        const commit = scoped.commit;
        let failed = false;
        scoped[method] = async (...args) => {
            if (!fails(args)) return read.apply(scoped, args);
            failed = true;
            return null;
        };
        scoped.commit = () => (failed ? Promise.resolve('failed') : commit.call(scoped));
        return scoped;
    };
    return view;
}

/* hookCache for each method in `methods`; one restore for all of them. */
function hookCacheMethods(cache, methods, hook) {
    const restores = methods.map(method => hookCache(cache, method, args => hook(method, args)));
    return function restore() {
        restores.reverse().forEach(fn => fn());
    };
}

/* hookCache, undone by the next unhookCache of the same method. */
function pushCacheHook(cache, method, hook) {
    const restores = HOOKS.get(cache) || new Map();
    HOOKS.set(cache, restores);
    const stack = restores.get(method) || [];
    restores.set(method, stack);
    stack.push(hookCache(cache, method, hook));
}

function unhookCache(cache, method) {
    const stack = HOOKS.get(cache) && HOOKS.get(cache).get(method);
    if (stack && stack.length) stack.pop()();
}

const HOOKS = new WeakMap();

module.exports = { afterCacheCall, hookCache, hookCacheMethods, pushCacheHook, unhookCache, withFailingReads };
