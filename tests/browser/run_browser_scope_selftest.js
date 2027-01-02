#!/usr/bin/env node
/**
 * Browser scope (#629 L-F-1): which account's browser storage a page may open.
 *
 * Fail closed: only a confirmed session gives a scope; an unreachable server
 * reuses the last confirmed one; every other answer gives none and forgets
 * it. The service worker reads the same record.
 */
'use strict';

require('./lib/virtual_time.js').installVirtualTime();
const path = require('path');

const rootDir = path.resolve(__dirname, '..', '..');
const scopeApi = require(path.join(rootDir, 'frontend/js/browser-scope.js'));
require(path.join(rootDir, 'frontend/js/i18n.js'));
const { createPrksRequestCoordinator } = require(path.join(rootDir, 'frontend/js/request-coordinator.js'));
const signInApi = require(path.join(rootDir, 'frontend/js/sign-in.js'));
const sw = require(path.join(rootDir, 'frontend/sw.source.js'));
const { createFakeIndexedDBFactory } = require(path.join(rootDir, 'tests/browser/lib/fake_indexeddb.js'));
const { createPrksLocalStore } = require(path.join(rootDir, 'frontend/js/local-store.js'));
const { createPrksOfflineStore } = require(path.join(rootDir, 'frontend/js/offline-store.js'));
require(path.join(rootDir, 'frontend/js/sync-runtime.js'));
const createPrksSyncRuntime = globalThis.createPrksSyncRuntime;

let passed = 0;
let failed = 0;

function record(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? ' ' + detail : ''));
}

const SESSION_A = {
    auth_mode: 'session',
    instance_id: '11111111-1111-4111-8111-111111111111',
    user: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', login: 'alice', display_name: 'A' },
    library: { id: '22222222-2222-4222-8222-222222222222', name: 'L', role: 'owner', epoch: 1 },
    expires_at: '2026-11-01T00:00:00+00:00',
};
const SESSION_B = Object.assign({}, SESSION_A, {
    user: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', display_name: 'B' },
});
const KEY_A = SESSION_A.instance_id + '.' + SESSION_A.library.id + '.' + SESSION_A.user.id;
// The body of a successful sign-in answer (`_signed_in`): the account is in `session`.
const signInAnswer = (session) => ({ signed_in: true, session: session });

function json(body, status) {
    return new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
}

/** A fetch that answers /api/session from `answers` in order (the last one repeats). */
function sessionFetch(answers) {
    const calls = [];
    const fetchImpl = function (url) {
        calls.push(url);
        const next = answers.length > 1 ? answers.shift() : answers[0];
        return typeof next === 'function' ? next() : Promise.resolve(next());
    };
    fetchImpl.calls = calls;
    return fetchImpl;
}

/** Only a session read that starts after a recorded sign-out ends it. */
const afterSignOut = () => new Promise((resolve) => setTimeout(resolve, 1));

const ok = (body) => () => json(body, 200);
const status = (code, body) => () => json(body || { error: 'x' }, code);
const offline = () => () => Promise.reject(new TypeError('Failed to fetch'));

async function testResolve() {
    const idb = createFakeIndexedDBFactory();
    const a = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([ok(SESSION_A)]) });
    const scope = await a.resolve();
    record('a confirmed session gives its scope', !!scope && scope.key === KEY_A, scope && scope.key);
    record('the scoped store name carries the scope key',
        (await a.dbName('local')) === 'prks-local-v2:' + KEY_A
        && (await a.dbName('offline')) === 'prks-offline-v3:' + KEY_A
        && (await a.dbName('pdf')) === 'prks-pdf-v3:' + KEY_A + ':1');
    record('an unknown store kind has no name', (await a.dbName('other')) === null);
    record('a session sign-in with no recorded choice is a shared device', (await a.trustedDevice()) === false);

    // A shared device opens nothing without the server.
    const shared = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([offline()]) });
    record('a shared device opens no scope offline', (await shared.resolve()) === null);
    record('a shared device names no store offline', (await shared.dbName('local')) === null);

    // Loopback-owner mode has no sign-in: its browser is trusted.
    const ownerIdb = createFakeIndexedDBFactory();
    const ownerBody = Object.assign({}, SESSION_A, { auth_mode: 'loopback-owner' });
    const ownerPage = scopeApi.createPrksBrowserScope({ indexedDB: ownerIdb, fetchImpl: sessionFetch([ok(ownerBody)]) });
    await ownerPage.resolve();
    const ownerOffline = scopeApi.createPrksBrowserScope({ indexedDB: ownerIdb, fetchImpl: sessionFetch([offline()]) });
    record('a loopback-owner browser is trusted and opens its scope offline',
        (await ownerPage.trustedDevice()) === true && !!(await ownerOffline.resolve()));

    const pageOf = (db, answers) => scopeApi.createPrksBrowserScope({ indexedDB: db, fetchImpl: sessionFetch(answers) });

    // The last choice wins: a later sign-in as a shared device takes the trust back, also when the
    // session read after it is not answered.
    const again = createFakeIndexedDBFactory();
    await pageOf(again, [ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
    record('a trusted sign-in opens its account offline', !!(await pageOf(again, [offline()]).resolve()));
    await pageOf(again, [offline()]).confirmSession({ trusted: false, signedIn: signInAnswer(SESSION_A) });
    record('a later sign-in as a shared device opens nothing offline, though its session read failed',
        (await pageOf(again, [offline()]).resolve()) === null);
    const sharedAgain = pageOf(again, [ok(SESSION_A)]);
    await sharedAgain.resolve();
    record('and the next confirmed start finds it shared', (await sharedAgain.trustedDevice()) === false);

    // A sign-in answer that did not arrive names no account: a shared choice is held for the next
    // confirmed start, and no account opens offline before it.
    const lost = createFakeIndexedDBFactory();
    await pageOf(lost, [ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
    await pageOf(lost, [offline()]).confirmSession({ trusted: false, signedIn: {} });
    record('a shared sign-in whose answer was lost opens no trusted account offline',
        (await pageOf(lost, [offline()]).resolve()) === null);
    const heldFor = pageOf(lost, [ok(SESSION_A)]);
    await heldFor.resolve();
    record('the next confirmed start records the held shared choice', (await heldFor.trustedDevice()) === false);
    await pageOf(lost, [ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
    const usedOnce = pageOf(lost, [ok(SESSION_A)]);
    await usedOnce.resolve();
    record('a held shared choice is recorded once', (await usedOnce.trustedDevice()) === true);
    await pageOf(lost, [ok(SESSION_A)]).confirmSession({ trusted: false });
    record('a shared sign-in without an answer body is held too', (await pageOf(lost, [offline()]).resolve()) === null);

    // The choice is recorded only for the account the sign-in answer names.
    const other = createFakeIndexedDBFactory();
    await pageOf(other, [ok(SESSION_A)]).resolve();
    await pageOf(other, [ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_B) });
    await pageOf(other, [ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: {} });
    await pageOf(other, [ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: SESSION_A });
    const otherA = pageOf(other, [ok(SESSION_A)]);
    await otherA.resolve();
    record('a trusted choice made for another account, for no named account or in a session body records nothing',
        (await otherA.trustedDevice()) === false);
    const otherB = pageOf(other, [ok(SESSION_B)]);
    await otherB.resolve();
    record('the account the sign-in answer named records its choice', (await otherB.trustedDevice()) === true);

    // Offline reload on a trusted device: the last confirmed scope, read from the record.
    const before = await a.trustedDevice();
    await a.confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
    record('a page reads the device choice again after another tab changed it',
        before === false && (await a.trustedDevice()) === true);
    const b = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([offline()]) });
    const reused = await b.resolve();
    record('an unreachable server reuses the last confirmed scope of a trusted device', !!reused && reused.key === KEY_A);
    record('an offline start on a trusted device knows it is trusted', (await b.trustedDevice()) === true);
    const c = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([status(503)]) });
    record('a 503 is unreachable too', !!(await c.resolve()));

    // The service worker reads the same record.
    record('the worker reads the last confirmed scope from the record',
        (await sw.readScopeState(idb)).pointerKey === KEY_A);

    // Any refusal gives no scope and forgets the record.
    for (const [label, answer] of [['401', status(401, { error: 'not_authenticated' })],
        ['403', status(403, { error: 'forbidden' })], ['404', status(404, { error: 'not_found' })]]) {
        const fresh = createFakeIndexedDBFactory();
        await scopeApi.createPrksBrowserScope({ indexedDB: fresh, fetchImpl: sessionFetch([ok(SESSION_A)]) }).resolve();
        const refused = scopeApi.createPrksBrowserScope({ indexedDB: fresh, fetchImpl: sessionFetch([answer]) });
        record('a ' + label + ' gives no scope', (await refused.resolve()) === null);
        record('a ' + label + ' opens no store name', (await refused.dbName('local')) === null);
        const after = scopeApi.createPrksBrowserScope({ indexedDB: fresh, fetchImpl: sessionFetch([offline()]) });
        record('after a ' + label + ' an offline reload opens nothing', (await after.resolve()) === null);
        record('after a ' + label + ' the worker has no last confirmed scope', (await sw.readScopeState(fresh)).pointerKey === null);
    }

    const none = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([offline()]) });
    record('offline with no record gives no scope', (await none.resolve()) === null);

    for (const [label, body] of [['no user', Object.assign({}, SESSION_A, { user: null })],
        ['no library', Object.assign({}, SESSION_A, { library: {} })],
        ['an unsafe id', Object.assign({}, SESSION_A, { instance_id: 'a:b/c' })]]) {
        const odd = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([ok(body)]) });
        record('a session body with ' + label + ' gives no scope', (await odd.resolve()) === null);
    }

    const noIdb = scopeApi.createPrksBrowserScope({ indexedDB: null, fetchImpl: sessionFetch([ok(SESSION_A)]) });
    record('a confirmed session still scopes the page without the record',
        !!(await noIdb.resolve()));
}

async function testBoundedRead() {
    const idb = createFakeIndexedDBFactory();
    await scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([ok(SESSION_A)]) }).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
    let signal = null;
    const stalled = scopeApi.createPrksBrowserScope({
        indexedDB: idb, sessionTimeoutMs: 20,
        fetchImpl: (url, init) => { signal = init.signal; return new Promise(() => {}); },
    });
    const reused = await stalled.resolve();
    record('a session read that never settles counts as unreachable at its deadline',
        !!reused && reused.key === KEY_A, reused && reused.key);
    record('the stalled read is aborted', !!signal && signal.aborted === true);

    let answerLate = null;
    const late = scopeApi.createPrksBrowserScope({
        indexedDB: idb, sessionTimeoutMs: 20,
        fetchImpl: () => new Promise((res) => { answerLate = () => res(json(SESSION_B)); }),
    });
    const first = await late.resolve();
    answerLate();
    await new Promise((r) => setTimeout(r, 30));
    record('a late answer does not change the bound scope', first.key === KEY_A && late.current().key === KEY_A);
    record('a late answer does not overwrite the record', (await sw.readScopeState(idb)).pointerKey === KEY_A);

    const refusedLate = scopeApi.createPrksBrowserScope({
        indexedDB: idb, sessionTimeoutMs: 20,
        fetchImpl: () => new Promise((res) => setTimeout(() => res(json({ error: 'not_authenticated' }, 401)), 40)),
    });
    await refusedLate.resolve();
    await new Promise((r) => setTimeout(r, 50));
    record('a late refusal does not forget the record either', (await sw.readScopeState(idb)).pointerKey === KEY_A);
}

function channelPair() {
    const members = [];
    function make() {
        const ch = {
            onmessage: null,
            postMessage: (data) => members.filter((m) => m !== ch).forEach((m) => m.onmessage && m.onmessage({ data })),
        };
        members.push(ch);
        return ch;
    }
    return make;
}

async function testSignOut() {
    const idb = createFakeIndexedDBFactory();
    const channel = channelPair();
    const posted = [];
    const fetchFor = (answers) => {
        const f = sessionFetch(answers);
        return (url, init) => {
            if (url === '/api/logout') { posted.push(init.method); return Promise.resolve(json({ signed_out: true })); }
            return f(url, init);
        };
    };
    const signedOut = status(401, { error: 'not_authenticated' });
    const tab1 = scopeApi.createPrksBrowserScope({ indexedDB: idb, channel: channel(), fetchImpl: fetchFor([ok(SESSION_A)]) });
    const tab2 = scopeApi.createPrksBrowserScope({ indexedDB: idb, channel: channel(), fetchImpl: fetchFor([ok(SESSION_A), signedOut]) });
    const asleep = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: fetchFor([ok(SESSION_A), signedOut]) });
    await Promise.all([tab1.resolve(), tab2.resolve(), asleep.resolve()]);
    const events = [];
    tab2.subscribe((e) => events.push(e.reason));

    await tab1.signOut();
    record('sign-out ends the server session', posted.length === 1 && posted[0] === 'POST');
    record('sign-out retires its own page', tab1.isRetired() && tab1.retiredReason() === 'logged_out');
    record('sign-out retires every other open page of the scope at once',
        tab2.isRetired() && events.join(',') === 'logged_out', events.join(','));
    record('a retired signed-out page opens no store', (await tab2.dbName('local')) === null);
    record('sign-out forgets the last confirmed scope', (await sw.readScopeState(idb)).pointerKey === null);
    record('a page that missed the broadcast retires when it next checks',
        (await asleep.verify()) === 'logged_out' && asleep.isRetired());

    // The same account signing in again ends the sign-out record: a later
    // expiry holds again instead of retiring.
    await afterSignOut();
    const again = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: fetchFor([ok(SESSION_A), signedOut]) });
    await again.resolve();
    record('after signing in again an expiry only holds', (await again.verify()) === 'signed_out' && !again.isRetired());

    // Another account's sign-out leaves this one alone.
    const idb2 = createFakeIndexedDBFactory();
    const ch = channelPair();
    const b = scopeApi.createPrksBrowserScope({ indexedDB: idb2, channel: ch(), fetchImpl: fetchFor([ok(SESSION_B)]) });
    const a = scopeApi.createPrksBrowserScope({ indexedDB: idb2, channel: ch(), fetchImpl: fetchFor([ok(SESSION_A)]) });
    await a.resolve();
    await b.resolve();
    await b.signOut();
    record("another account's sign-out does not retire this page", !a.isRetired());

    // Another tab's session read was answered before a sign-out but recorded
    // after it: the sign-out wins, in every tab.
    {
        const idb3 = createFakeIndexedDBFactory();
        let clock = 1000;
        const now = () => clock;
        let releaseLate;
        const late = new Promise((r) => { releaseLate = r; });
        const signer = scopeApi.createPrksBrowserScope({ indexedDB: idb3, now, fetchImpl: fetchFor([ok(SESSION_A)]) });
        const slow = scopeApi.createPrksBrowserScope({
            indexedDB: idb3, now, fetchImpl: fetchFor([ok(SESSION_A), () => late.then(() => json(SESSION_A, 200))]),
        });
        await signer.resolve();
        await slow.resolve();
        clock = 2000;
        const pending = slow.verify(); // its read begins now, before the sign-out
        clock = 3000;
        await signer.signOut();
        clock = 4000;
        releaseLate();
        const verdict = await pending;
        record('a session answer older than another tab\'s sign-out retires the page',
            verdict === 'logged_out' && slow.isRetired(), verdict);
        record('it does not restore the last confirmed scope', (await sw.readScopeState(idb3)).pointerKey === null);
        const reload = scopeApi.createPrksBrowserScope({ indexedDB: idb3, now, fetchImpl: fetchFor([offline()]) });
        record('an offline reload after it opens no store', (await reload.resolve()) === null && (await reload.dbName('local')) === null);
        const missed = scopeApi.createPrksBrowserScope({ indexedDB: idb3, now, fetchImpl: fetchFor([ok(SESSION_A), signedOut]) });
        clock = 4500;
        // A read that begins after the sign-out is a new session.
        await missed.resolve();
        record('a session confirmed after the sign-out ends it', (await sw.readScopeState(idb3)).pointerKey === KEY_A);
        record('and a later expiry only holds', (await missed.verify()) === 'signed_out' && !missed.isRetired());
    }

    // An older answer from one tab never undoes a newer confirmation by another.
    {
        const KEY_B = SESSION_B.instance_id + '.' + SESSION_B.library.id + '.' + SESSION_B.user.id;
        const idb4 = createFakeIndexedDBFactory();
        let clock = 1000;
        const now = () => clock;
        const deferred = () => {
            let release;
            const gate = new Promise((r) => { release = r; });
            return { release, answer: (body, code) => () => gate.then(() => json(body, code)) };
        };
        const late401 = deferred();
        // The browser's one session cookie: after B signs in, a new read in
        // this tab answers B too.
        const expired = scopeApi.createPrksBrowserScope({
            indexedDB: idb4, now,
            fetchImpl: fetchFor([ok(SESSION_A), late401.answer({ error: 'not_authenticated' }, 401), ok(SESSION_B)]),
        });
        await expired.resolve();
        clock = 2000;
        const pendingA = expired.verify(); // A's read begins; its 401 is held
        await new Promise((r) => setImmediate(r));
        clock = 3000;
        const tabB = scopeApi.createPrksBrowserScope({ indexedDB: idb4, now, fetchImpl: fetchFor([ok(SESSION_B)]) });
        await tabB.resolve(); // B signs in and is confirmed by a later read
        await scopeApi.createPrksBrowserScope({ indexedDB: idb4, fetchImpl: fetchFor([ok(SESSION_B)]) })
            .confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_B) });
        clock = 4000;
        late401.release();
        const verdictA = await pendingA;
        record('the older refusal is not acted on: the page reads again and sees the new account',
            verdictA === 'changed' && expired.isRetired(), verdictA);
        record("an older refusal does not forget another account's newer record",
            (await sw.readScopeState(idb4)).pointerKey === KEY_B);
        const reloadB = scopeApi.createPrksBrowserScope({ indexedDB: idb4, now, fetchImpl: fetchFor([offline()]) });
        const boundB = await reloadB.resolve();
        record('an offline reload still binds the newer account', !!boundB && boundB.key === KEY_B);

        const late200 = deferred();
        const old = scopeApi.createPrksBrowserScope({
            indexedDB: idb4, now, fetchImpl: fetchFor([ok(SESSION_B), late200.answer(SESSION_A, 200), ok(SESSION_B)]),
        });
        clock = 5000;
        await old.resolve();
        clock = 6000;
        const pendingOld = old.verify(); // reads A's session from 6000; answer held
        await new Promise((r) => setImmediate(r));
        clock = 7000;
        const tabB2 = scopeApi.createPrksBrowserScope({ indexedDB: idb4, now, fetchImpl: fetchFor([ok(SESSION_B)]) });
        await tabB2.resolve();
        late200.release();
        const verdictOld = await pendingOld;
        record("an older confirmation does not replace a newer account's record",
            (await sw.readScopeState(idb4)).pointerKey === KEY_B);
        record('an older confirmation is not acted on: the page reads again',
            verdictOld === 'same' && !old.isRetired(), verdictOld);
    }

    // A page's first read, answered for A but delivered after another tab
    // confirmed B, never binds A.
    {
        const KEY_B = SESSION_B.instance_id + '.' + SESSION_B.library.id + '.' + SESSION_B.user.id;
        const idb5 = createFakeIndexedDBFactory();
        let clock = 1000;
        const now = () => clock;
        let releaseA;
        const gate = new Promise((r) => { releaseA = r; });
        const bindings = [];
        const firstA = scopeApi.createPrksBrowserScope({
            indexedDB: idb5, now,
            fetchImpl: fetchFor([() => gate.then(() => json(SESSION_A, 200)), ok(SESSION_B)]),
            serviceWorker: { controller: { postMessage: (m) => bindings.push(m && m.key) }, addEventListener() {} },
        });
        const resolving = firstA.resolve(); // its read begins at 1000
        await new Promise((r) => setImmediate(r));
        clock = 2000;
        const tabB = scopeApi.createPrksBrowserScope({ indexedDB: idb5, now, fetchImpl: fetchFor([ok(SESSION_B)]) });
        await tabB.resolve();
        clock = 3000;
        releaseA();
        const bound = await resolving;
        record("a superseded first answer does not bind the older account",
            !!bound && bound.key === KEY_B, bound && bound.key);
        record("the page opens the newer account's stores, never the older one's",
            (await firstA.dbName('local')) === 'prks-local-v2:' + KEY_B && bindings.indexOf(KEY_A) === -1,
            JSON.stringify(bindings));
        record("the newer account's record survives", (await sw.readScopeState(idb5)).pointerKey === KEY_B);

        // Every answer outranked by a newer read: the page binds nothing.
        let n = 0;
        const always = scopeApi.createPrksBrowserScope({
            indexedDB: idb5, now,
            fetchImpl: () => {
                const began = clock;
                return (async () => {
                    clock = began + 10;
                    const other = scopeApi.createPrksBrowserScope({ indexedDB: idb5, now, fetchImpl: fetchFor([ok(SESSION_B)]) });
                    await other.resolve();
                    n += 1;
                    return json(SESSION_A, 200);
                })();
            },
        });
        clock = 4000;
        const none = await always.resolve();
        record('an answer outranked on every read binds nothing', none === null && n === 3, String(n));
    }

    // A confirmation delivered after a newer refusal in another tab never
    // brings the refused account back.
    {
        const idb6 = createFakeIndexedDBFactory();
        let clock = 1000;
        const now = () => clock;
        let releaseA;
        const gate = new Promise((r) => { releaseA = r; });
        const signedOut = status(401, { error: 'not_authenticated' });
        const seed = scopeApi.createPrksBrowserScope({ indexedDB: idb6, now, fetchImpl: fetchFor([ok(SESSION_A)]) });
        await seed.resolve();
        clock = 2000;
        const lateA = scopeApi.createPrksBrowserScope({
            indexedDB: idb6, now, fetchImpl: fetchFor([() => gate.then(() => json(SESSION_A, 200)), signedOut]),
        });
        const resolving = lateA.resolve(); // its read begins at 2000
        await new Promise((r) => setImmediate(r));
        clock = 3000;
        const refused = scopeApi.createPrksBrowserScope({ indexedDB: idb6, now, fetchImpl: fetchFor([signedOut]) });
        record('the newer refusal binds nothing', (await refused.resolve()) === null);
        clock = 4000;
        releaseA();
        const bound = await resolving;
        record('an older confirmation after a newer refusal binds nothing', bound === null, bound && bound.key);
        record('it does not restore the refused account', (await sw.readScopeState(idb6)).pointerKey === null);
        const reload = scopeApi.createPrksBrowserScope({ indexedDB: idb6, now, fetchImpl: fetchFor([offline()]) });
        record('an offline reload after it opens no store',
            (await reload.resolve()) === null && (await reload.dbName('local')) === null);
    }
}

async function testAnnounceAndLifecycle() {
    const messages = [];
    const listeners = {};
    const serviceWorker = {
        controller: { postMessage: (m) => messages.push(m) },
        addEventListener: (name, fn) => { listeners[name] = fn; },
    };
    const scope = scopeApi.createPrksBrowserScope({
        indexedDB: createFakeIndexedDBFactory(), serviceWorker,
        fetchImpl: sessionFetch([ok(SESSION_A), ok(SESSION_A), ok(SESSION_B)]),
    });
    await scope.resolve();
    record('a bound page tells the worker its scope',
        messages.length === 1 && messages[0].type === scopeApi.PRKS_SCOPE_BIND_MESSAGE && messages[0].key === KEY_A && !messages[0].retired);
    record('with the Library epoch it bound with', messages[0].epoch === '1');
    listeners.controllerchange();
    await new Promise((r) => setTimeout(r, 0));
    record('a new controlling worker is told again', messages.length === 2 && messages[1].key === KEY_A);
    await scope.verify();
    await scope.verify();
    const last = messages[messages.length - 1];
    record('a retired page tells the worker it has no scope', last.key === null && last.epoch === null && last.retired === true);

    const unboundMessages = [];
    const unbound = scopeApi.createPrksBrowserScope({
        indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([status(401)]),
        serviceWorker: { controller: { postMessage: (m) => unboundMessages.push(m) } },
    });
    await unbound.resolve();
    record('a page without a scope tells the worker so', unboundMessages.length === 1 && unboundMessages[0].key === null);

    // Lifecycle re-verification, independent of the queue.
    function target() {
        const fns = {};
        return {
            fns,
            addEventListener: (n, f) => { (fns[n] = fns[n] || []).push(f); },
            removeEventListener: (n, f) => { fns[n] = (fns[n] || []).filter((x) => x !== f); },
            fire: (n) => (fns[n] || []).forEach((f) => f()),
        };
    }
    const win = target();
    const doc = Object.assign(target(), { visibilityState: 'visible' });
    let verifies = 0;
    let clock = 0;
    const fake = { isRetired: () => false, verify: async () => { verifies += 1; return 'same'; } };
    const detach = scopeApi.prksWatchBrowserScopeLifecycle(fake, win, doc, { minIntervalMs: 1000, pollMs: 3600000, now: () => clock });
    win.fire('focus');
    record('focus re-verifies the session', verifies === 1);
    win.fire('online');
    record('checks closer than the minimum interval collapse', verifies === 1);
    clock = 5000;
    doc.fire('visibilitychange');
    record('becoming visible re-verifies', verifies === 2);
    clock = 10000;
    doc.visibilityState = 'hidden';
    doc.fire('visibilitychange');
    record('a hidden page does not check', verifies === 2);
    doc.visibilityState = 'visible';
    clock = 20000;
    win.fire('pageshow');
    record('page show re-verifies', verifies === 3);
    detach();
    clock = 30000;
    win.fire('focus');
    record('a detached watcher checks nothing', verifies === 3);

    // A page that awaits the server asks again every `reconnectMs`, which a 502 needs: it fires no event.
    let awaiting = true;
    let asked = 0;
    const waiting = { isRetired: () => false, awaitingServer: () => awaiting, verify: async () => { asked += 1; return 'unbound'; } };
    const stopWaiting = scopeApi.prksWatchBrowserScopeLifecycle(waiting, target(), null,
        { minIntervalMs: 0, pollMs: 3600000, reconnectMs: 5 });
    await new Promise((r) => setTimeout(r, 40));
    record('a page that awaits the server asks again soon', asked >= 2, String(asked));
    awaiting = false;
    asked = 0;
    await new Promise((r) => setTimeout(r, 40));
    stopWaiting();
    record('a bound page keeps the long poll', asked === 0, String(asked));

    // An idle page with an empty queue notices another account on focus.
    const idle = scopeApi.createPrksBrowserScope({
        indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([ok(SESSION_A), ok(SESSION_B)]),
    });
    await idle.resolve();
    const w2 = target();
    const stop = scopeApi.prksWatchBrowserScopeLifecycle(idle, w2, null, { minIntervalMs: 0, pollMs: 3600000 });
    w2.fire('focus');
    await new Promise((r) => setTimeout(r, 10));
    stop();
    record('focus retires an idle page another account replaced', idle.isRetired() && idle.retiredReason() === 'changed');
}

async function testVerify() {
    const answers = [ok(SESSION_A), ok(SESSION_A), status(401, { error: 'not_authenticated' }), offline(), ok(SESSION_A), ok(SESSION_B), ok(SESSION_A)];
    const scope = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch(answers) });
    const events = [];
    const announced = [];
    scope.subscribe((event) => { events.push(event.type); announced.push(event); });
    await scope.resolve();
    scope.noteEpoch(SESSION_A.library.epoch);
    record('verify: the same session', (await scope.verify()) === 'same');
    record('verify: signed out', (await scope.verify()) === 'signed_out');
    record('signed out does not retire the page', !scope.isRetired() && !!scope.current());
    record('the page is signed out and still knows its account', scope.signedOut() && scope.login() === 'alice', scope.login());
    record('verify: unreachable', (await scope.verify()) === 'unreachable');
    record('verify: signed in again as the same account', (await scope.verify()) === 'same');
    record('the page is signed in again', !scope.signedOut());
    record('the end names the last answer before it', announced[1].lastAnswerAt > 0);
    record('verify: another account', (await scope.verify()) === 'changed');
    record('another account retires the page', scope.isRetired() && scope.current() === null);
    record('each change of the session is announced once', events.join() === 'signed-out,signed-in,retired', events.join(','));
    record('a retired page names no account', !scope.signedOut() && scope.login() === '');
    record('a retired page opens no store', (await scope.dbName('local')) === null);
    record('a retired page stays retired', (await scope.verify()) === 'changed');

    const unbound = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([status(401)]) });
    record('a page without a scope is unbound', (await unbound.verify()) === 'unbound');

    // The page's own transport: a check that joined a read sent before the sign-in would get its old answer.
    let releaseOld;
    const old = new Promise((resolve) => { releaseOld = () => resolve(json(SESSION_A)); });
    const transport = createPrksRequestCoordinator({ fetchImpl: sessionFetch([ok(SESSION_A), () => old, ok(SESSION_B)]) });
    globalThis.prksRequest = transport.prksRequest;
    try {
        const page = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory() });
        await page.resolve();
        const before = transport.prksRequest('/api/session', {
            method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' },
        });
        const check = page.verify();
        setImmediate(() => setImmediate(releaseOld));
        record('verify sends its own read', (await check) === 'changed');
        await before;
    } finally {
        delete globalThis.prksRequest;
    }

    record('a page that found nobody signed in does not await the server', !unbound.awaitingServer());

    // A shared device opens nothing while the server is away, and reloads once the server answers.
    const idb = createFakeIndexedDBFactory();
    await scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([ok(SESSION_A)]) }).resolve();
    const away = scopeApi.createPrksBrowserScope({
        indexedDB: idb, fetchImpl: sessionFetch([offline(), status(502), ok(SESSION_A)]),
    });
    const awayEvents = [];
    away.subscribe((event) => awayEvents.push(event.type));
    record('an unreachable start on a shared device binds nothing and awaits the server',
        (await away.resolve()) === null && away.awaitingServer());
    record('it stays unbound while the server does not answer',
        (await away.verify()) === 'unbound' && away.awaitingServer() && awayEvents.length === 0);
    record('the first answer asks for one reload',
        (await away.verify()) === 'reachable' && !away.awaitingServer() && awayEvents.join(',') === 'reachable',
        awayEvents.join(','));
    record('after that it is unbound until the reload', (await away.verify()) === 'unbound' && awayEvents.length === 1);
    const nobody = scopeApi.createPrksBrowserScope({
        indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([offline(), status(401, { error: 'not_authenticated' })]),
    });
    await nobody.resolve();
    record('a 401 after an unreachable start also asks for the reload', (await nobody.verify()) === 'reachable');
}

/** A session stub for stores and the runtime. */
function stubScope(key) {
    const listeners = new Set();
    let retired = false;
    let reason = null;
    const scope = { key: key };
    return {
        verifyAnswers: [],
        resolve: async () => (key ? scope : null),
        current: () => (retired || !key ? null : scope),
        epoch: '1',
        pageEpoch() { return retired || !key ? null : this.epoch; },
        latestEpoch() { return retired || !key ? null : this.epoch; },
        isRetired: () => retired,
        dbName: async (kind) => (key && !retired ? scopeApi.PRKS_SCOPE_STORE_BASES[kind] + ':' + key : null),
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        async verify() { return this.verifyAnswers.length ? this.verifyAnswers.shift() : 'same'; },
        retiredReason: () => (retired ? reason : null),
        retire(why) { retired = true; reason = why || 'changed'; listeners.forEach((fn) => fn({ type: 'retired', reason })); },
        announce(event) { listeners.forEach((fn) => fn(event)); },
    };
}

async function testStores() {
    const idb = createFakeIndexedDBFactory();
    const uuid = (() => { let n = 0; return () => '00000000-0000-4000-8000-' + String(++n).padStart(12, '0'); })();
    const a = createPrksLocalStore({ indexedDB: idb, uuid, scope: stubScope('A') });
    const b = createPrksLocalStore({ indexedDB: idb, uuid, scope: stubScope('B') });
    await a.recordWorkOpened('W-1', '2026-10-31T09:00:00.000Z');
    record('each scope has its own queue database',
        idb.__databases.has('prks-local-v2:A') && !idb.__databases.has('prks-local-v2:B'));
    record('another scope never sees the queue', (await b.listOperations()).length === 0
        && (await a.listOperations()).length === 1);
    record('no unscoped queue database exists', !idb.__databases.has('prks-local-v1'));

    const none = createPrksLocalStore({ indexedDB: idb, uuid, scope: stubScope(null) });
    let refused = null;
    try { await none.recordWorkOpened('W-2', '2026-10-31T09:00:00.000Z'); } catch (err) { refused = err; }
    record('without a scope a write is refused, never kept unscoped', !!refused && refused.prksLocalStoreCode === 'unavailable',
        refused && refused.prksLocalStoreCode);
    record('without a scope the store is unavailable', (await none.isAvailable()) === false);

    const retiring = stubScope('C');
    const c = createPrksLocalStore({ indexedDB: idb, uuid, scope: retiring });
    await c.recordWorkOpened('W-3', '2026-10-31T09:00:00.000Z');
    retiring.retire();
    let afterRetire = null;
    try { await c.listOperations(); } catch (err) { afterRetire = err; }
    record('a retired scope closes its queue', !!afterRetire);
    const reopened = createPrksLocalStore({ indexedDB: idb, uuid, scope: stubScope('C') });
    record('retiring keeps every row', (await reopened.listOperations()).length === 1);

    const cacheA = createPrksOfflineStore({ indexedDB: idb, scope: stubScope('A') });
    const cacheNone = createPrksOfflineStore({ indexedDB: idb, scope: stubScope(null) });
    await cacheA.putEntity('work', 'W-1', { title: 'T' }, '1');
    record('each scope has its own offline cache', idb.__databases.has('prks-offline-v3:A'));
    record('without a scope the cache is unavailable', (await cacheNone.isAvailable()) === false
        && (await cacheNone.putEntity('work', 'W-1', { title: 'T' }, '1')) === false);

    // The scope retires while a database open is still in flight: the open
    // that completes afterwards must not be used.
    const retiringOnOpen = (scope) => new Proxy(idb, {
        get(target, prop) {
            if (prop !== 'open') {
                const value = target[prop];
                return typeof value === 'function' ? value.bind(target) : value;
            }
            return function (name, version) {
                const req = target.open(name, version);
                scope.retire();
                return req;
            };
        },
    });
    const midOpen = stubScope('D');
    const d = createPrksLocalStore({ indexedDB: retiringOnOpen(midOpen), uuid, scope: midOpen });
    let midRefused = null;
    try { await d.recordWorkOpened('W-4', '2026-10-31T09:00:00.000Z'); } catch (err) { midRefused = err; }
    record('a queue open that completes after retirement is refused',
        !!midRefused && midRefused.prksLocalStoreCode === 'unavailable', midRefused && midRefused.prksLocalStoreCode);
    const dAgain = createPrksLocalStore({ indexedDB: idb, uuid, scope: stubScope('D') });
    record('and writes nothing into the retired queue', (await dAgain.listOperations()).length === 0);

    const midCacheScope = stubScope('E');
    const cacheE = createPrksOfflineStore({ indexedDB: retiringOnOpen(midCacheScope), scope: midCacheScope });
    record('a cache open that completes after retirement is refused',
        (await cacheE.putEntity('work', 'W-1', { title: 'T' }, '1')) === false);
    const cacheEAgain = createPrksOfflineStore({ indexedDB: idb, scope: stubScope('E') });
    record('and writes nothing into the retired cache', (await cacheEAgain.getEntity('work', 'W-1')) == null);
}

function fakeOp(store) {
    return store.recordWorkOpened('W-1', '2026-10-31T09:00:00.000Z');
}

async function testHold() {
    const handlers = {
        MARK_WORK_OPENED: {
            isResult: (data) => !!data && typeof data.code === 'string' && (data.code === 'ACKNOWLEDGED' || data.code === 'REJECTED'),
            reconcile: async () => true,
            terminal: () => ({ discard: 'refused' }),
        },
    };
    const uuid = (() => { let n = 0; return () => '00000000-0000-4000-8000-' + String(++n).padStart(12, '0'); })();

    async function runWith(answer, verifyAnswers) {
        const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
        await fakeOp(store);
        const session = stubScope('A');
        session.verifyAnswers = (verifyAnswers || []).slice();
        const sent = [];
        const runtime = createPrksSyncRuntime({
            store, handlers, online: () => true, session,
            request: async (url, init) => { sent.push(JSON.parse(init.body)); return answer(); },
        });
        await runtime.wake();
        runtime.stop();
        return { store, runtime, sent, rows: await store.listOperations() };
    }

    for (const [label, answer, reason] of [
        ['401', () => json({ error: 'not_authenticated', code: 'not_authenticated' }, 401), 'signed_out'],
        ['403', () => json({ error: 'forbidden', code: 'forbidden' }, 403), 'refused'],
        ['an epoch refusal', () => json({ error: 'LIBRARY_EPOCH_CHANGED', code: 'LIBRARY_EPOCH_CHANGED' }, 409), 'epoch'],
        ['a missing epoch', () => json({ error: 'LIBRARY_EPOCH_REQUIRED', code: 'LIBRARY_EPOCH_REQUIRED' }, 400), 'epoch'],
    ]) {
        const r = await runWith(answer);
        record('a ' + label + ' holds the queue', r.runtime.held() === reason, String(r.runtime.held()));
        record('a ' + label + ' keeps the row pending, never settled',
            r.rows.length === 1 && r.rows[0].status === 'pending' && !r.rows[0].server_result, JSON.stringify(r.rows[0] && r.rows[0].status));
        record('a ' + label + ' gives back the never-run attempt', r.sent.length === 1 && r.rows[0].attempt_count === 0,
            String(r.rows[0] && r.rows[0].attempt_count));
    }

    const signedOut = await runWith(() => json({ code: 'ACKNOWLEDGED' }), ['signed_out']);
    record('a signed-out session sends nothing', signedOut.sent.length === 0 && signedOut.runtime.held() === 'signed_out');
    record('a held row keeps its attempt count', signedOut.rows[0].attempt_count === 0, String(signedOut.rows[0].attempt_count));

    const changed = await runWith(() => json({ code: 'ACKNOWLEDGED' }), ['changed']);
    record('another account signed in: nothing is sent', changed.sent.length === 0 && changed.runtime.held() === 'changed');
    record('another account signed in: the row stays', changed.rows.length === 1 && changed.rows[0].status === 'pending');

    const unreachable = await runWith(() => json({ code: 'ACKNOWLEDGED' }), ['unreachable']);
    record('an unreachable session check sends nothing and does not hold',
        unreachable.sent.length === 0 && unreachable.runtime.held() === null);

    // Held, then signed in again: delivered.
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    await fakeOp(store);
    const session = stubScope('A');
    session.verifyAnswers = ['signed_out'];
    const sent = [];
    const runtime = createPrksSyncRuntime({
        store, handlers, online: () => true, session,
        request: async (url, init) => { sent.push(init.body); return json({ code: 'ACKNOWLEDGED', server_revision: 1 }); },
    });
    await runtime.wake();
    record('held while signed out', runtime.held() === 'signed_out' && sent.length === 0);
    await runtime.wake();
    runtime.stop();
    record('signed in again: the held row is delivered', sent.length === 1 && runtime.held() === null
        && (await store.listOperations()).length === 0);

    // A page whose scope another account replaced sends nothing from then on.
    const retiring = stubScope('A');
    const store2 = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    await fakeOp(store2);
    const sent2 = [];
    const runtime2 = createPrksSyncRuntime({
        store: store2, handlers, online: () => true, session: retiring,
        request: async (url, init) => { sent2.push(init.body); return json({ code: 'ACKNOWLEDGED' }); },
    });
    retiring.retire();
    await runtime2.wake();
    runtime2.stop();
    record('a retired scope holds for good and sends nothing', runtime2.held() === 'changed' && sent2.length === 0);

    // Learning the sign-in mode is not a scope change.
    const learning = stubScope('A');
    const store4 = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    await fakeOp(store4);
    const sent4 = [];
    const runtime4 = createPrksSyncRuntime({
        store: store4, handlers, online: () => true, session: learning,
        request: async (url, init) => { sent4.push(init.body); return json({ code: 'ACKNOWLEDGED', server_revision: 1 }); },
    });
    learning.announce({ type: 'auth-mode', authMode: 'session' });
    await runtime4.wake();
    runtime4.stop();
    record('learning the sign-in mode does not hold the queue', runtime4.held() === null && sent4.length === 1,
        String(runtime4.held()));

    const unbound = createPrksSyncRuntime({
        store: { listOperations: async () => { throw new Error('must not open'); } },
        handlers, online: () => true, session: stubScope(null),
        request: async () => { throw new Error('must not send'); },
    });
    await unbound.wake();
    unbound.stop();
    record('a page without a scope never opens its store', unbound.held() === 'unbound');

    // Signed out on purpose: held for good, like another account.
    const loggingOut = stubScope('A');
    const store3 = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    await fakeOp(store3);
    const sent3 = [];
    const runtime3 = createPrksSyncRuntime({
        store: store3, handlers, online: () => true, session: loggingOut,
        request: async (url, init) => { sent3.push(init.body); return json({ code: 'ACKNOWLEDGED' }); },
    });
    loggingOut.retire('logged_out');
    await runtime3.wake();
    runtime3.stop();
    record('an explicit sign-out holds for good and sends nothing', runtime3.held() === 'logged_out' && sent3.length === 0);
    record('an explicit sign-out keeps the row', (await store3.listOperations()).length === 1);
}

async function testWorker() {
    const name = 'prks-pdf-v3:' + KEY_A + ':1';
    function cacheStorage() {
        const caches = new Map();
        return {
            caches,
            open: async (n) => {
                if (!caches.has(n)) {
                    const entries = new Map();
                    caches.set(n, {
                        entries,
                        match: async (k) => entries.get(String(k && k.url ? new URL(k.url).pathname : k)),
                        put: async (k, v) => { entries.set(String(k && k.url ? new URL(k.url).pathname : k), v); },
                    });
                }
                return caches.get(n);
            },
        };
    }
    const storage = cacheStorage();
    const wrong = await sw.handlePdfCacheMessage({
        type: sw.PDF_CACHE_INSTALL_MESSAGE, pathname: '/api/assets/AS-a-pdf/content', cacheName: 'prks-pdf-v3:other',
        buffer: Buffer.from('X'),
    }, storage, async () => name);
    record('the worker refuses an install naming another scope', wrong === false && storage.caches.size === 0);
    const none = await sw.handlePdfCacheMessage({
        type: sw.PDF_CACHE_INSTALL_MESSAGE, pathname: '/api/assets/AS-a-pdf/content', cacheName: name, buffer: Buffer.from('X'),
    }, storage, async () => null);
    record('the worker refuses an install without a signed-in scope', none === false && storage.caches.size === 0);

    let fetched = 0;
    const handlers = sw.createHandlers({
        caches: storage,
        fetchImpl: async () => { fetched += 1; throw new TypeError('offline'); },
        pdfCacheName: async () => null,
    });
    const request = { url: 'https://prks.example/api/assets/AS-a-pdf/content', method: 'GET', headers: { get: () => null } };
    const res = await handlers.handlePdfRequest(request, '/api/assets/AS-a-pdf/content');
    record('without a scope the worker opens no pdf cache', storage.caches.size === 0 && fetched === 1 && res.status === 503);

    // Per-client selection.
    const KEY_B = SESSION_B.instance_id + '.' + SESSION_B.library.id + '.' + SESSION_B.user.id;
    const nameB = 'prks-pdf-v3:' + KEY_B + ':1';
    const bindings = new Map([
        ['tab-a', { key: KEY_A, epoch: '1', retired: false }],
        ['tab-b', { key: KEY_B, epoch: '1', retired: false }],
        ['tab-old', { key: null, epoch: null, retired: true }],
    ]);
    const state = { pointerKey: KEY_B, pointerEpoch: '1', bindings };
    const live = new Set(['tab-a', 'tab-b', 'tab-old']);
    record("a bound page gets its own scope's cache, not the last confirmed one",
        sw.selectPdfCacheName(state, 'tab-a', live, false) === name);
    record('the current account gets its cache', sw.selectPdfCacheName(state, 'tab-b', live, false) === nameB);
    record('a retired page gets no cache', sw.selectPdfCacheName(state, 'tab-old', live, false) === null);
    record('an unbound client gets no cache while live pages disagree',
        sw.selectPdfCacheName(state, 'worker-1', live, false) === null);
    record('an unbound client gets the last confirmed scope when every live page agrees',
        sw.selectPdfCacheName(state, 'worker-1', new Set(['tab-b']), false) === nameB);
    record('an install needs the sender bound to that scope',
        sw.selectPdfCacheName(state, 'worker-1', new Set(['tab-b']), true) === null
        && sw.selectPdfCacheName(state, 'tab-b', live, true) === nameB);
    // A live page that has not bound yet (still loading, or its bind is lost)
    // never borrows the last confirmed account's cache.
    const gap = { pointerKey: KEY_B, pointerEpoch: '1', bindings: new Map([['tab-b', { key: KEY_B, epoch: '1', retired: false }]]) };
    const gapLive = new Set(['tab-a', 'tab-b']);
    record('an unbound live page gets no cache even when every bound page agrees',
        sw.selectPdfCacheName(gap, 'tab-a', gapLive, false) === null);
    record('a worker gets no cache while any live page is unbound',
        sw.selectPdfCacheName(gap, 'worker-1', gapLive, false) === null);
    record('a client with no id gets no cache', sw.selectPdfCacheName(gap, '', new Set(['tab-b']), false) === null);
    record('a worker gets no cache with no live page at all', sw.selectPdfCacheName(gap, 'worker-1', new Set(), false) === null);
    record('no record and no binding: no cache',
        sw.selectPdfCacheName({ pointerKey: null, pointerEpoch: null, bindings: new Map() }, 'x', new Set(), false) === null);

    const storage2 = cacheStorage();
    const byClient = (clientId, strict) => Promise.resolve(sw.selectPdfCacheName(state, clientId, live, strict));
    const foreign = await sw.handlePdfCacheMessage({
        type: sw.PDF_CACHE_INSTALL_MESSAGE, pathname: '/api/assets/AS-a-pdf/content', cacheName: nameB, buffer: Buffer.from('X'),
    }, storage2, byClient, 'tab-a');
    record("a page cannot install into another scope's cache", foreign === false && storage2.caches.size === 0);

    // A post-save install is stored only while the session is still the
    // cache's own scope: the save ran under whichever session the browser
    // holds, so another account's bytes never enter this page's cache.
    {
        const path = '/api/assets/AS-post-save-switch-pdf/content';
        const storage4 = cacheStorage();
        const seed = await storage4.open(name);
        await seed.put(path, new Response('%PDF-A-OLD'));
        const own = async () => name;
        const install = (body, confirm) => sw.handlePdfCacheMessage({
            type: sw.PDF_CACHE_INSTALL_MESSAGE, pathname: path, cacheName: name, buffer: Buffer.from(body),
        }, storage4, own, 'tab-a', confirm);
        const headOf = async () => (await (await (await storage4.open(name)).match(path)).clone().text());
        const asked = [];
        const switched = await install('%PDF-B-SAVED', async (n) => { asked.push(n); return false; });
        record('an install after another account signed in is refused',
            switched === false && asked.length === 1 && asked[0] === name);
        record("the refused install leaves the page's cached bytes unchanged", (await headOf()) === '%PDF-A-OLD');
        const failing = await install('%PDF-B-SAVED', async () => { throw new TypeError('offline'); });
        record('an install whose session check fails is refused', failing === false && (await headOf()) === '%PDF-A-OLD');
        const unchecked = await install('%PDF-B-SAVED');
        record('an install without a session check is refused', unchecked === false && (await headOf()) === '%PDF-A-OLD');
        const before = sw.wholeFilePdfGeneration(path, name);
        const confirmed = await install('%PDF-A-NEW', async () => true);
        record('an install under the same session is stored', confirmed === true && (await headOf()) === '%PDF-A-NEW');
        record('a refused install still advances the generation', before === 3);
    }

    // A network PDF is cached only while the session is still the cache's scope.
    for (const [label, confirmed, stored] of [['confirmed', [true, true], true],
        ['changed before the fetch', [false, true], false], ['changed during the fetch', [true, false], false]]) {
        const storage3 = cacheStorage();
        const answers = confirmed.slice();
        const h = sw.createHandlers({
            caches: storage3,
            fetchImpl: async () => new Response('%PDF-NEW', { status: 200, headers: { 'Content-Type': 'application/pdf' } }),
            pdfCacheName: async () => name,
            confirmScope: async (cacheName) => cacheName === name && answers.shift(),
        });
        const got = await h.handlePdfRequest(request, '/api/assets/AS-a-pdf/content', 'tab-a');
        await new Promise((r) => setTimeout(r, 20));
        const cache = storage3.caches.get(name);
        const has = !!(cache && cache.entries.get('/api/assets/AS-a-pdf/content'));
        record('a network PDF, session ' + label + ': ' + (stored ? 'cached' : 'never cached') + ', still served',
            got.status === 200 && has === stored, String(has));
    }
    record('the worker reads a session body as its scope key',
        sw.sessionScopeKey(SESSION_A) === KEY_A && sw.sessionScopeKey({ user: null }) === null);
}

/** Bindings persist in the scope database and drop clients that are gone. */
async function testWorkerBindings() {
    const KEY_B = SESSION_B.instance_id + '.' + SESSION_B.library.id + '.' + SESSION_B.user.id;
    const idb = createFakeIndexedDBFactory();
    await scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([ok(SESSION_A)]) }).resolve();
    await sw.writeClientBinding(idb, 'tab-a', KEY_A, '1', false, new Set(['tab-a']));
    await sw.writeClientBinding(idb, 'tab-gone', KEY_A, '1', false, new Set(['tab-a', 'tab-gone']));
    await sw.writeClientBinding(idb, 'tab-b', KEY_B, '2', false, new Set(['tab-a', 'tab-b']));
    const read = await sw.readScopeState(idb);
    record('the worker keeps each live binding', read.bindings.get('tab-a').key === KEY_A && read.bindings.get('tab-b').key === KEY_B);
    record('with the epoch each page bound with', read.bindings.get('tab-a').epoch === '1' && read.bindings.get('tab-b').epoch === '2');
    record('and the last confirmed scope\'s epoch', read.pointerKey === KEY_A && read.pointerEpoch === '1');
    record('the binding of a client that is gone is dropped', !read.bindings.has('tab-gone'));
    await sw.writeClientBinding(idb, 'tab-a', null, null, true, null);
    record('a retired page is recorded as retired', (await sw.readScopeState(idb)).bindings.get('tab-a').retired === true);
    await sw.writeClientBinding(idb, 'tab-x', 'not a key', '1', false, null);
    record('an invalid key binds no scope', (await sw.readScopeState(idb)).bindings.get('tab-x').key === null);
}

/** Library epoch (#629, §10.4): each epoch has its own PDF cache. */
async function testWorkerEpochs() {
    const KEY_B = SESSION_B.instance_id + '.' + SESSION_B.library.id + '.' + SESSION_B.user.id;
    const name = 'prks-pdf-v3:' + KEY_A + ':1';
    const nameB = 'prks-pdf-v3:' + KEY_B + ':1';
    const epochs = new Map([
        ['tab-old-lib', { key: KEY_B, epoch: '1', retired: false }],
        ['tab-new-lib', { key: KEY_B, epoch: '2', retired: false }],
        ['tab-no-epoch', { key: KEY_B, epoch: null, retired: false }],
    ]);
    const restored = { pointerKey: KEY_B, pointerEpoch: '2', bindings: epochs };
    const all = new Set(['tab-old-lib', 'tab-new-lib', 'tab-no-epoch']);
    record('a page of the restored Library gets its epoch\'s cache',
        sw.selectPdfCacheName(restored, 'tab-new-lib', all, false) === 'prks-pdf-v3:' + KEY_B + ':2');
    record('a page of the earlier Library keeps its own, never the newer one',
        sw.selectPdfCacheName(restored, 'tab-old-lib', all, false) === nameB);
    record('a page bound without an epoch gets no cache', sw.selectPdfCacheName(restored, 'tab-no-epoch', all, false) === null);
    record('a worker gets no cache while live pages are on different epochs',
        sw.selectPdfCacheName(restored, 'worker-1', new Set(['tab-old-lib', 'tab-new-lib']), false) === null);
    record('a worker borrows the confirmed epoch when every page is on it',
        sw.selectPdfCacheName(restored, 'worker-1', new Set(['tab-new-lib']), false) === 'prks-pdf-v3:' + KEY_B + ':2');
    record('a record without an epoch lends no cache',
        sw.selectPdfCacheName({ pointerKey: KEY_B, pointerEpoch: null, bindings: new Map() }, 'worker-1', new Set(['tab-new-lib']), false) === null);
    const names = ['prks-pdf-v3:' + KEY_B + ':1', 'prks-pdf-v3:' + KEY_B + ':9', 'prks-pdf-v3:' + KEY_B + ':10',
        'prks-pdf-v3:' + KEY_B + ':11', 'prks-pdf-v3:' + KEY_A + ':1', 'prks-static-x', 'prks-pdf-v3:' + KEY_B + ':x'];
    record('the caches of earlier epochs of that scope are the ones dropped',
        JSON.stringify(sw.olderEpochPdfCaches(names, KEY_B, '10'))
            === JSON.stringify(['prks-pdf-v3:' + KEY_B + ':1', 'prks-pdf-v3:' + KEY_B + ':9']));
    const deleted = [];
    await sw.dropOlderEpochPdfCaches({ keys: async () => names, delete: async (n) => { deleted.push(n); return true; } }, KEY_B, '2');
    record('a newer binding deletes them', JSON.stringify(deleted) === JSON.stringify(['prks-pdf-v3:' + KEY_B + ':1']));
    record('an invalid epoch drops nothing', sw.olderEpochPdfCaches(names, KEY_B, 'x').length === 0);
    record('a numeric epoch drops the same caches',
        JSON.stringify(sw.olderEpochPdfCaches(names, KEY_B, 10))
            === JSON.stringify(['prks-pdf-v3:' + KEY_B + ':1', 'prks-pdf-v3:' + KEY_B + ':9']));
    record('the session names the cache of its scope and epoch',
        sw.sessionPdfCacheName(SESSION_A) === name
        && sw.sessionPdfCacheName(Object.assign({}, SESSION_A, { library: Object.assign({}, SESSION_A.library, { epoch: 2 }) }))
            === 'prks-pdf-v3:' + KEY_A + ':2'
        && sw.sessionPdfCacheName(Object.assign({}, SESSION_A, { library: Object.assign({}, SESSION_A.library, { epoch: undefined }) })) === null);
    record('the per-scope caches of builds without an epoch are retired',
        sw.shouldRetireCache('prks-pdf-v2:' + KEY_A) && sw.shouldRetireCache('prks-pdf-v1')
        && !sw.shouldRetireCache('prks-pdf-v3:' + KEY_A + ':1'));
}

/** A session stub whose epochs the test sets. */
function epochScope(key, pageEpoch, latest) {
    const stub = stubScope(key);
    stub.epoch = pageEpoch;
    stub.latest = latest || pageEpoch;
    stub.latestEpoch = function () { return this.latest; };
    return stub;
}

async function testEpoch() {
    // The scope binds the epoch its session names, and records it for an offline reload.
    const idb = createFakeIndexedDBFactory();
    const a = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([ok(SESSION_A)]) });
    await a.resolve();
    await a.confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
    record('the page binds its session\'s epoch', a.pageEpoch() === '1' && a.latestEpoch() === '1',
        String(a.pageEpoch()) + '/' + String(a.latestEpoch()));
    const offlineReload = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([offline()]) });
    await offlineReload.resolve();
    record('an offline reload binds the recorded epoch', offlineReload.pageEpoch() === '1');
    record('a session without content names none, nor does an offline reload',
        a.libraryContent() === null && offlineReload.libraryContent() === null);
    const pg = Object.assign({}, SESSION_A, { library: Object.assign({}, SESSION_A.library, { content: 'postgres' }) });
    const pgPage = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([ok(pg)]) });
    await pgPage.resolve();
    record('a confirmed session names the Library content', pgPage.libraryContent() === 'postgres');
    const oddContent = Object.assign({}, SESSION_A, { library: Object.assign({}, SESSION_A.library, { content: 'mysql' }) });
    const oddPage = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([ok(oddContent)]) });
    await oddPage.resolve();
    record('an unknown content is not named', oddPage.libraryContent() === null && oddPage.current() !== null);
    // A page that started offline binds the recorded scope without content,
    // then learns it from its first confirmed same-scope answer, no reload.
    const pgIdb = createFakeIndexedDBFactory();
    await scopeApi.createPrksBrowserScope({ indexedDB: pgIdb, fetchImpl: sessionFetch([ok(pg)]) }).confirmSession({ trusted: true, signedIn: signInAnswer(pg) });
    const lateStart = scopeApi.createPrksBrowserScope({ indexedDB: pgIdb, fetchImpl: sessionFetch([offline(), ok(pg)]) });
    const lateBound = await lateStart.resolve();
    const lateBefore = lateStart.libraryContent();
    const lateEvents = [];
    lateStart.subscribe(function (event) { lateEvents.push(event); });
    const verdict = await lateStart.verify();
    record('an offline start learns the content once the session answers',
        lateBound !== null && lateBefore === null && verdict === 'same' && lateStart.libraryContent() === 'postgres',
        String(lateBefore) + '/' + verdict + '/' + String(lateStart.libraryContent()));
    record('a confirmed session names its sign-in mode; an offline reload does not',
        a.authMode() === 'session' && offlineReload.authMode() === null);
    const owner = Object.assign({}, SESSION_A, { auth_mode: 'loopback-owner' });
    const ownerPage = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([ok(owner)]) });
    await ownerPage.resolve();
    const oddMode = Object.assign({}, SESSION_A, { auth_mode: 'anonymous' });
    const oddModePage = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([ok(oddMode)]) });
    await oddModePage.resolve();
    record('loopback-owner is named, an unknown mode is not',
        ownerPage.authMode() === 'loopback-owner' && oddModePage.authMode() === null);
    record('an offline start learns the sign-in mode once the session answers, and says so',
        lateStart.authMode() === 'session'
        && JSON.stringify(lateEvents.filter(function (e) { return e.type === 'auth-mode'; })) === JSON.stringify([{ type: 'auth-mode', authMode: 'session' }]),
        JSON.stringify(lateEvents));
    const noEpoch = Object.assign({}, SESSION_A, { library: Object.assign({}, SESSION_A.library, { epoch: undefined }) });
    const odd = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([ok(noEpoch)]) });
    record('a session without an epoch binds no scope', (await odd.resolve()) === null && odd.pageEpoch() === null);

    // A later answer names a newer epoch: announced once, and the page's stays.
    const restored = Object.assign({}, SESSION_A, { library: Object.assign({}, SESSION_A.library, { epoch: 2 }) });
    const at10 = Object.assign({}, SESSION_A, { library: Object.assign({}, SESSION_A.library, { epoch: 10 }) });
    const pageFetch = sessionFetch([ok(SESSION_A), ok(restored), ok(at10)]);
    const page = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: pageFetch });
    await page.resolve();
    const events = [];
    page.subscribe((event) => events.push(event));
    record('a verify of the same account is still the same scope', (await page.verify()) === 'same');
    record('a newer epoch is announced', events.length === 1 && events[0].type === 'epoch' && events[0].epoch === '2',
        JSON.stringify(events));
    record('the page keeps the epoch it bound with', page.pageEpoch() === '1' && page.latestEpoch() === '2');
    const readsBefore = pageFetch.calls.length;
    page.noteEpoch('1');
    page.noteEpoch('abc');
    page.noteEpoch('2');
    record('an older, equal or malformed header epoch changes nothing and reads nothing',
        events.length === 1 && page.latestEpoch() === '2' && pageFetch.calls.length === readsBefore);
    page.noteEpoch('10');
    record('a higher header epoch alone raises nothing', page.latestEpoch() === '2');
    await new Promise((r) => setTimeout(r, 0));
    await page.verify();
    record('the same account\'s session read raises it, ordered as numbers',
        page.latestEpoch() === '10' && events.length === 2 && events[1].epoch === '10', JSON.stringify(events));

    // Another account signed in under the page: its header epoch is not this Library's (#1115 review).
    const switched = scopeApi.createPrksBrowserScope({
        indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([ok(SESSION_A), ok(Object.assign({}, SESSION_B, { library: at10.library }))]),
    });
    await switched.resolve();
    const seen = [];
    switched.subscribe((event) => seen.push(event.type));
    switched.noteEpoch('10');
    for (let i = 0; i < 5 && !switched.isRetired(); i++) await new Promise((r) => setTimeout(r, 0));
    record('another account\'s header epoch retires the page instead of raising its epoch',
        switched.isRetired() && seen.indexOf('epoch') === -1, JSON.stringify(seen));

    // The coordinator sends the page's epoch and reports newer ones to the scope.
    const { createPrksLibraryEpoch } = require(path.join(rootDir, 'frontend/js/request-coordinator.js'));
    const sent = [];
    const scopeLike = epochScope('A', '3');
    const noted = [];
    scopeLike.noteEpoch = (e) => noted.push(e);
    const coordinator = createPrksLibraryEpoch({
        scope: () => scopeLike,
        fetchImpl: async (url, init) => {
            sent.push(init && init.headers);
            return new Response('{}', { status: 200, headers: { 'PRKS-Library-Epoch': '4' } });
        },
    });
    await coordinator.fetch('/api/tags', { method: 'POST' });
    await coordinator.fetch('/api/tags', { method: 'POST' });
    record('a mutation names the scope\'s page epoch, also after a newer answer',
        sent.length === 2 && sent.every((h) => h['PRKS-Library-Epoch'] === '3'), JSON.stringify(sent));
    record('every answer\'s epoch is reported to the scope', noted.length === 2 && noted[0] === '4', JSON.stringify(noted));

    // The queue: every operation records the page's epoch.
    const uuid = (() => { let n = 0; return () => '00000000-0000-4000-8000-' + String(++n).padStart(12, '0'); })();
    const qdb = createFakeIndexedDBFactory();
    const before = epochScope('Q', '1');
    const store = createPrksLocalStore({ indexedDB: qdb, uuid, scope: before });
    const opened = await store.recordWorkOpened('W-1', '2026-11-04T09:00:00.000Z');
    await store.saveWorkNote('W-1', 'SET_WORK_PRIVATE_NOTE', 'Remember this', { value: '', revision: 0 });
    record('an operation records the page\'s epoch', opened.library_epoch === '1');
    record('the store records its epoch', (await store.libraryEpoch()) === '1');

    // The server names a newer epoch: the older operations leave the queue for review.
    const moved = await store.advanceEpoch('2');
    const kept = await store.listRestored();
    record('a newer epoch moves every older operation out of the queue',
        moved === 2 && (await store.listOperations()).length === 0, String(moved));
    record('their text is kept for review', kept.length === 2 && kept.some((op) => op.payload && op.payload.text === 'Remember this')
        && kept.every((op) => op.superseded_by_epoch === '2' && op.library_epoch === '1'), JSON.stringify(kept.map((op) => op.operation)));
    record('an equal or older epoch moves nothing', (await store.advanceEpoch('2')) === 0 && (await store.advanceEpoch('1')) === 0);

    // A page loaded before the restore records nothing more.
    let refused = null;
    try { await store.saveWorkNote('W-1', 'SET_WORK_PRIVATE_NOTE', 'Typed on the old page', { value: '', revision: 0 }); } catch (err) { refused = err; }
    record('a page of an older epoch is refused', !!refused && refused.prksLocalStoreCode === 'library_restored',
        refused && refused.prksLocalStoreCode);
    record('and nothing of it is queued', (await store.listOperations()).length === 0);

    // A reloaded page of the new epoch queues again, under it.
    const reloaded = createPrksLocalStore({ indexedDB: qdb, uuid, scope: epochScope('Q', '2') });
    const fresh = await reloaded.saveWorkNote('W-1', 'SET_WORK_PRIVATE_NOTE', 'After the restore', { value: '', revision: 0 });
    record('a page of the new epoch queues under it', fresh.library_epoch === '2' && (await reloaded.listOperations()).length === 1);

    // A page of a newer epoch writing first moves the older operations itself.
    const pdb = createFakeIndexedDBFactory();
    const old = createPrksLocalStore({ indexedDB: pdb, uuid, scope: epochScope('P', '5') });
    await old.recordWorkOpened('W-9', '2026-11-04T09:00:00.000Z');
    const newer = createPrksLocalStore({ indexedDB: pdb, uuid, scope: epochScope('P', '6') });
    await newer.recordWorkOpened('W-2', '2026-11-04T10:00:00.000Z');
    const rows = await newer.listOperations();
    record('a write under a newer epoch first moves the older operations',
        rows.length === 1 && rows[0].library_epoch === '6' && (await newer.listRestored()).length === 1, JSON.stringify(rows.map((r) => r.library_epoch)));

    // Discarding is the user's choice, one change at a time.
    const first = kept[0].op_id;
    await store.discardRestored(first);
    record('a discarded change is gone from review', (await store.listRestored()).every((op) => op.op_id !== first));
    let gone = null;
    try { await store.discardRestored(first); } catch (err) { gone = err; }
    record('discarding it again is refused', !!gone && gone.prksLocalStoreCode === 'not_restored');

    // The runtime sends each operation under its own epoch.
    const handlers = {
        MARK_WORK_OPENED: {
            isResult: (data) => !!data && typeof data.code === 'string',
            reconcile: async () => true,
            terminal: () => ({ discard: 'refused' }),
        },
    };
    async function runtimeWith(latest, answers) {
        const db = createFakeIndexedDBFactory();
        const session = epochScope('R', '1', latest);
        const queue = createPrksLocalStore({ indexedDB: db, uuid, scope: session });
        await queue.recordWorkOpened('W-1', '2026-11-04T09:00:00.000Z');
        const requests = [];
        const runtime = createPrksSyncRuntime({
            store: queue, handlers, online: () => true, session,
            request: async (url, init) => {
                requests.push(init.headers);
                const next = answers.shift();
                return typeof next === 'function' ? next(session) : next;
            },
        });
        await runtime.wake();
        runtime.stop();
        return { requests, runtime, queue };
    }
    const same = await runtimeWith('1', [json({ code: 'ACKNOWLEDGED', server_revision: 1 })]);
    record('an operation is sent under its own epoch', same.requests.length === 1 && same.requests[0]['PRKS-Library-Epoch'] === '1',
        JSON.stringify(same.requests));
    const known = await runtimeWith('2', []);
    record('an operation of an older epoch than the server\'s is never sent', known.requests.length === 0);
    record('it waits for review instead', (await known.queue.listRestored()).length === 1
        && (await known.queue.listOperations()).length === 0);
    const refusedAnswer = (session) => { session.latest = '2'; return json({ error: 'LIBRARY_EPOCH_CHANGED', code: 'LIBRARY_EPOCH_CHANGED' }, 409); };
    const changed = await runtimeWith('1', [refusedAnswer]);
    record('after a 409 the session names the newer epoch and the operation goes to review',
        changed.requests.length === 1 && (await changed.queue.listRestored()).length === 1
        && (await changed.queue.listOperations()).length === 0 && changed.runtime.held() === null,
        String(changed.runtime.held()));
}

/** PG-C2 #641: a 401 at start offers sign-in; `signIn` posts the login and reports the answer. */
async function testSignIn() {
    const cases = [
        ['a 401', status(401, { error: 'not_authenticated' }), true],
        ['a 403', status(403, { error: 'forbidden' }), false],
        ['a confirmed session', ok(SESSION_A), false],
        ['an unreachable server', offline(), false],
        ['a 503', status(503), false],
    ];
    for (const [label, answer, expected] of cases) {
        const scope = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([answer]) });
        record('before resolve nothing asks for sign-in (' + label + ')', scope.needsSignIn() === false);
        await scope.resolve();
        record(label + (expected ? ' asks' : ' does not ask') + ' for sign-in', scope.needsSignIn() === expected);
    }

    const sent = [];
    function loginFetch(answer) {
        return function (url, init) {
            if (url === '/api/session') return Promise.resolve(json({ error: 'not_authenticated' }, 401));
            sent.push({ url: url, init: init });
            return typeof answer === 'function' ? answer() : Promise.resolve(answer);
        };
    }
    const good = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(), fetchImpl: loginFetch(json({ signed_in: true }, 200)) });
    const done = await good.signIn('alice', 'pw');
    const req = sent[0];
    record('a sign-in posts JSON to /api/login', !!req && req.url === '/api/login' && req.init.method === 'POST'
        && req.init.headers['Content-Type'] === 'application/json'
        && JSON.stringify(JSON.parse(req.init.body)) === JSON.stringify({ login: 'alice', password: 'pw' }));
    record('a 200 sign-in is ok and carries the answer', done.ok === true && done.body.signed_in === true);
    record('a sign-in binds nothing (the page reloads)', good.current() === null);

    const wrong = await scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(),
        fetchImpl: loginFetch(json({ error: 'invalid_credentials' }, 401)) }).signIn('alice', 'bad');
    record('a refused sign-in carries the server code', wrong.ok === false && wrong.error === 'invalid_credentials' && wrong.status === 401);
    const throttled = await scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(),
        fetchImpl: loginFetch(new Response(JSON.stringify({ error: 'throttled' }), { status: 429, headers: { 'Retry-After': '30' } })) }).signIn('a', 'b');
    record('a throttled sign-in carries Retry-After', throttled.status === 429 && throttled.retryAfter === 30);
    const odd = await scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(),
        fetchImpl: loginFetch(new Response('nope', { status: 429, headers: { 'Retry-After': 'soon' } })) }).signIn('a', 'b');
    record('a malformed answer is refused, with no Retry-After', odd.ok === false && odd.error === 'refused' && odd.retryAfter === null);
    const down = await scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(),
        fetchImpl: loginFetch(() => Promise.reject(new TypeError('Failed to fetch'))) }).signIn('a', 'b');
    record('a sign-in the server never answers is unreachable', down.ok === false && down.error === 'unreachable');
    const gateway = await scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(),
        fetchImpl: loginFetch(json({}, 502)) }).signIn('a', 'b');
    record('a 502 sign-in is unreachable', gateway.error === 'unreachable');

    const m = signInApi.prksSignInMessage;
    record('wrong credentials have a fixed message', m({ ok: false, error: 'invalid_credentials', status: 401 }) === 'The login or password is not right.');
    record('throttling names the wait', m({ ok: false, error: 'throttled', status: 429, retryAfter: 30 }) === 'Too many sign-in attempts. Try again in 30 seconds.');
    record('throttling with one second is singular', m({ ok: false, error: 'throttled', status: 429, retryAfter: 1 }).endsWith('1 second.'));
    record('throttling without a wait says later', m({ ok: false, status: 429, retryAfter: null }) === 'Too many sign-in attempts. Try again later.');
    record('an unreachable server has its message', m({ ok: false, error: 'unreachable' }).startsWith('PRKS did not answer.'));
    record('an unknown refusal never echoes the code', m({ ok: false, error: '<b>x</b>', status: 400 }) === 'PRKS could not sign you in. Try again.');
    record('success has no message', m({ ok: true }) === '');

    const sm = signInApi.prksSetupMessage;
    record('a spent or wrong code has a fixed message', sm({ ok: false, error: 'setup_code_invalid' }).startsWith('This code does not work.'));
    record('a refused password names the policy rule', sm({ ok: false, error: 'password_refused', reason: 'password_too_short' }) === 'Use at least 15 characters.');
    record('an unknown policy reason never echoes it', sm({ ok: false, error: 'password_refused', reason: '<b>x</b>' }).startsWith('This password cannot contain'));
    record('an unknown code refusal never echoes it', sm({ ok: false, error: '<b>x</b>' }) === 'PRKS could not finish the setup. Try again.');
    record('a cancelled passkey keeps the code', sm({ ok: false, error: 'passkey_cancelled' }).includes('the code still works'));
    record('a refused new passkey keeps the code', sm({ ok: false, error: 'passkey_refused' }).includes('the code still works'));
    record('no passkey support has its message', sm({ ok: false, error: 'passkey_unsupported' }).includes('host name'));
    record('a missing passkey says how to get one', m({ ok: false, error: 'passkey_setup_required', status: 403 }).includes('Set up with a code'));
    record('a refused passkey starts again', m({ ok: false, error: 'passkey_refused', status: 401 }) === 'That passkey did not work. Sign in again.');
    record('an expired sign-in starts again', m({ ok: false, error: 'sign_in_expired', status: 401 }) === 'The sign-in took too long. Sign in again.');

    const passkeyStep = await scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory(),
        fetchImpl: loginFetch(json({ signed_in: false, passkey: { challenge: 'AAAA', rpId: 'localhost' } }, 200)) }).signIn('a', 'b');
    record('a right password asks for the passkey step', passkeyStep.ok === false && passkeyStep.step === 'passkey'
        && passkeyStep.options.rpId === 'localhost');

    const routes = (answers) => {
        const calls = [];
        const fetchImpl = (url, init) => {
            calls.push({ url, body: JSON.parse(init.body), credentials: init.credentials });
            const [status, body] = answers[url];
            return Promise.resolve(json(body, status));
        };
        return { calls, fetchImpl };
    };
    const buffer = (text) => new TextEncoder().encode(text).buffer;
    const fakeWindow = (credentials) => ({ PublicKeyCredential: function () {}, isSecureContext: true, navigator: { credentials } });
    const created = [];
    const creator = fakeWindow({
        create: (opts) => { created.push(opts); return Promise.resolve({ id: 'cred', rawId: buffer('cred'), type: 'public-key',
            response: { clientDataJSON: buffer('{}'), attestationObject: buffer('att'), getTransports: () => ['internal'] } }); },
    });
    const creation = { challenge: 'AQID', rp: { id: 'localhost', name: 'PRKS' }, user: { id: 'VS0x', name: 'alice', displayName: 'alice' },
        excludeCredentials: [{ type: 'public-key', id: 'BAU' }] };
    const first = routes({ '/api/account/setup/passkey': [200, { passkey: creation }],
        '/api/account/setup': [200, { password_set: true, recovery_codes: ['AAAA-BBBB'] }] });
    const set = await signInApi.prksSetPasswordWithCode(first.fetchImpl, ' CODE ', 'a new long passphrase', creator);
    record('a first-passkey spend answers ok with the recovery codes', set.ok === true && set.recoveryCodes[0] === 'AAAA-BBBB');
    record('the spend asks for options with the trimmed code, then sends the passkey',
        first.calls.map((c) => c.url).join() === '/api/account/setup/passkey,/api/account/setup'
        && first.calls[0].body.code === 'CODE' && first.calls[0].body.new_password === 'a new long passphrase'
        && first.calls[1].body.code === 'CODE'
        && first.calls[1].body.new_password === 'a new long passphrase' && first.calls[1].credentials === 'same-origin'
        && first.calls[1].body.passkey.rawId === 'Y3JlZA' && first.calls[1].body.passkey.response.attestationObject === 'YXR0');
    const opts = created[0] && created[0].publicKey;
    record('the browser gets the challenge, user id and excluded ids as bytes',
        !!opts && new Uint8Array(opts.challenge).join() === '1,2,3' && new Uint8Array(opts.user.id).join() === '85,45,49'
        && new Uint8Array(opts.excludeCredentials[0].id).join() === '4,5');
    const reset = routes({ '/api/account/setup/passkey': [200, { passkey: null }],
        '/api/account/setup': [200, { password_set: true, recovery_codes: null }] });
    const resetDone = await signInApi.prksSetPasswordWithCode(reset.fetchImpl, 'CODE', 'a new long passphrase', fakeWindow(null));
    record('an account with a passkey resets only the password', resetDone.ok === true && resetDone.recoveryCodes === null
        && !('passkey' in reset.calls[1].body));
    const refusedRoutes = routes({ '/api/account/setup/passkey': [200, { passkey: null }],
        '/api/account/setup': [400, { error: 'password_refused', reason: 'password_common' }] });
    const refused = await signInApi.prksSetPasswordWithCode(refusedRoutes.fetchImpl, 'CODE', 'password', creator);
    record('a policy refusal carries its reason', refused.ok === false && refused.error === 'password_refused'
        && refused.reason === 'password_common');
    const weak = routes({ '/api/account/setup/passkey': [400, { error: 'password_refused', reason: 'password_common' }] });
    const before = created.length;
    const weakResult = await signInApi.prksSetPasswordWithCode(weak.fetchImpl, 'CODE', 'password', creator);
    record('a policy refusal of the options request makes no passkey', weakResult.error === 'password_refused'
        && weakResult.reason === 'password_common' && weak.calls.length === 1 && created.length === before);
    const finalAnswers = {
        'a cut-off 200': () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('cut')) }),
        'a 200 without password_set': () => Promise.resolve(json({ recovery_codes: ['AAAA'] }, 200)),
        'a connection lost after sending': () => Promise.reject(new TypeError('reset')),
        'a gateway 504': () => Promise.resolve(json({}, 504)),
        'a proxy 500 without a body': () => Promise.resolve({ ok: false, status: 500, json: () => Promise.reject(new SyntaxError('html')) }),
        'a server 500 with an error body': () => Promise.resolve(json({ error: 'internal_error' }, 500)),
        'a server 503 with an error body': () => Promise.resolve(json({ error: 'unavailable' }, 503)),
    };
    for (const [name, answer] of Object.entries(finalAnswers)) {
        const lostFetch = (url) => url === '/api/account/setup/passkey'
            ? Promise.resolve(json({ passkey: creation }, 200)) : answer();
        const lostResult = await signInApi.prksSetPasswordWithCode(lostFetch, 'CODE', 'a new long passphrase', creator);
        record('the final answer lost to ' + name + ' may have spent the code (result_lost)',
            lostResult.ok === false && lostResult.error === 'result_lost' && lostResult.passkeyId === 'Y3JlZA');
    }
    const resetLost = await signInApi.prksSetPasswordWithCode((url) => url === '/api/account/setup/passkey'
        ? Promise.resolve(json({ passkey: null }, 200)) : finalAnswers['a cut-off 200'](), 'CODE', 'a new long passphrase', creator);
    record('a lost answer to a password reset names no new passkey', resetLost.error === 'result_lost'
        && resetLost.passkeyId === null);
    const refusedFinal = routes({ '/api/account/setup/passkey': [200, { passkey: creation }],
        '/api/account/setup': [403, { error: 'setup_code_invalid' }] });
    const refusedFinalResult = await signInApi.prksSetPasswordWithCode(refusedFinal.fetchImpl, 'CODE', 'x', creator);
    record('a refused final answer stays a refusal', refusedFinalResult.error === 'setup_code_invalid');
    const badCode = routes({ '/api/account/setup/passkey': [403, { error: 'setup_code_invalid' }] });
    const invalid = await signInApi.prksSetPasswordWithCode(badCode.fetchImpl, 'CODE', 'x', creator);
    record('a wrong code stops before any passkey', invalid.error === 'setup_code_invalid' && badCode.calls.length === 1);
    for (const [name, expected] of [['NotAllowedError', 'passkey_cancelled'], ['SecurityError', 'passkey_unsupported']]) {
        const failing = routes({ '/api/account/setup/passkey': [200, { passkey: creation }] });
        const win = fakeWindow({ create: () => Promise.reject(Object.assign(new Error('x'), { name })) });
        const result = await signInApi.prksSetPasswordWithCode(failing.fetchImpl, 'CODE', 'x', win);
        record('a ' + name + ' spends nothing (' + expected + ')', result.error === expected && failing.calls.length === 1);
    }
    const noApi = routes({ '/api/account/setup/passkey': [200, { passkey: creation }] });
    const unsupported = await signInApi.prksSetPasswordWithCode(noApi.fetchImpl, 'CODE', 'x', { navigator: {} });
    record('a browser without passkeys spends nothing', unsupported.error === 'passkey_unsupported' && noApi.calls.length === 1);
    const lost = await signInApi.prksSetPasswordWithCode(() => Promise.reject(new TypeError('down')), 'CODE', 'x', creator);
    record('a code request the server never answers is unreachable', lost.error === 'unreachable');

    const asked = [];
    const getter = fakeWindow({ get: (o) => { asked.push(o); return Promise.resolve({ id: 'cred', rawId: buffer('cred'), type: 'public-key',
        response: { clientDataJSON: buffer('{}'), authenticatorData: buffer('ad'), signature: buffer('sig'), userHandle: null } }); } });
    const finish = routes({ '/api/login/passkey': [200, { signed_in: true }], '/api/login/recovery': [200, { signed_in: true }] });
    const byPasskey = await signInApi.prksFinishSignIn(finish.fetchImpl, getter,
        { challenge: 'AQID', rpId: 'localhost', allowCredentials: [{ type: 'public-key', id: 'BAU' }], userVerification: 'required' }, true);
    record('a passkey answer goes to /api/login/passkey and names its passkey', byPasskey.ok === true && byPasskey.passkeyId === 'Y3JlZA' && finish.calls[0].url === '/api/login/passkey'
        && finish.calls[0].body.trusted === true
        && finish.calls[0].body.credential.response.signature === 'c2ln' && finish.calls[0].body.credential.response.userHandle === null);
    record('the browser gets the request challenge and allowed ids as bytes', new Uint8Array(asked[0].publicKey.challenge).join() === '1,2,3'
        && new Uint8Array(asked[0].publicKey.allowCredentials[0].id).join() === '4,5' && asked[0].publicKey.userVerification === 'required');
    await signInApi.prksFinishSignIn(finish.fetchImpl, getter, null, false, ' abcd ');
    record('a recovery code goes to /api/login/recovery', finish.calls[1].url === '/api/login/recovery' && finish.calls[1].body.code === ' abcd '
        && finish.calls[1].body.trusted === false);
    const cancelled = await signInApi.prksFinishSignIn(finish.fetchImpl,
        fakeWindow({ get: () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })) }), { challenge: 'AQID' });
    record('a cancelled passkey sends nothing', cancelled.local === true && cancelled.error === 'passkey_cancelled' && finish.calls.length === 2);
    const cutOff = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('cut')) });
    const cutRecovery = await signInApi.prksFinishSignIn(cutOff, getter, null, false, 'abcd');
    record('a cut-off 200 to a recovery code is a sign-in, not a refusal', cutRecovery.ok === true && cutRecovery.unread === true);
    const cutPasskey = await signInApi.prksFinishSignIn(cutOff, getter, { challenge: 'AQID' });
    record('a cut-off 200 to a passkey answer is a sign-in with its passkey', cutPasskey.ok === true
        && cutPasskey.passkeyId === 'Y3JlZA');
    const refusedRecovery = await signInApi.prksFinishSignIn(
        () => Promise.resolve(json({ error: 'recovery_code_invalid' }, 401)), getter, null, false, 'abcd');
    record('a refused recovery code stays a refusal', refusedRecovery.ok === false
        && refusedRecovery.error === 'recovery_code_invalid');

    // Settings passes its Stop signal through prksGetPasskey to close the browser prompt.
    const saved = ['PublicKeyCredential', 'isSecureContext', 'navigator'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    const passed = [];
    try {
        Object.defineProperty(globalThis, 'PublicKeyCredential', { value: function () {}, configurable: true, writable: true });
        Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true, writable: true });
        Object.defineProperty(globalThis, 'navigator', { value: { credentials: { get: (o) => { passed.push(o); return new Promise(() => {}); } } },
            configurable: true, writable: true });
        const stop = new AbortController();
        void globalThis.prksGetPasskey({ challenge: 'AQID' }, stop.signal);
        void globalThis.prksGetPasskey({ challenge: 'AQID' });
        record('the Settings passkey prompt gets the Stop signal', passed[0].signal === stop.signal && !('signal' in passed[1]));
    } finally {
        for (const [k, d] of saved) {
            if (d) Object.defineProperty(globalThis, k, d);
            else delete globalThis[k];
        }
    }

    const lines = signInApi.prksSignInNoticeLines({ notices: [
        { kind: 'sign_in_failed', count: 3, first_at: '2026-12-17T08:00:00+00:00', last_at: '2026-12-17T09:00:00+00:00' },
        { kind: 'password_changed', count: 1, first_at: '2026-12-17T10:00:00+00:00', last_at: '2026-12-17T10:00:00+00:00' },
        { kind: 'constructor', count: 1, first_at: '2026-12-17T10:00:00+00:00', last_at: '2026-12-17T10:00:00+00:00' },
    ] });
    record('a sign-in answer shows one line per known notice, with its count', lines.length === 2
        && lines[0].startsWith('3 sign-ins failed at the password step. Last: ')
        && lines[1].startsWith('Your password was changed. Last: ') && lines.every((line) => line.includes('2026'))
        && !lines.join('').includes('{{'), JSON.stringify(lines));
    record('a sign-in answer without notices shows none', signInApi.prksSignInNoticeLines(undefined).length === 0);

    const fakeScope = (needs) => ({ resolve: () => Promise.resolve(null), needsSignIn: () => needs });
    record('startSignIn without a scope shows nothing', (await signInApi.prksStartSignIn(null, {}, () => {})) === false);
    record('startSignIn with a session shows nothing', (await signInApi.prksStartSignIn(fakeScope(false), {}, () => {})) === false);
}

/** The page keeps its first session answer, so a disconnect that ends
 * within the retries must still bind the scope or ask for sign-in. */
async function waitFor(done) {
    for (let turn = 0; turn < 200 && !done(); turn += 1) await new Promise((next) => setImmediate(next));
}

async function testSessionEnd() {
    const signedOut = status(401, { error: 'not_authenticated' });
    const idb = createFakeIndexedDBFactory();
    const channel = channelPair();
    const reads = [];
    const pageOf = (answers) => {
        const next = sessionFetch(answers);
        return scopeApi.createPrksBrowserScope({
            indexedDB: idb, channel: channel(),
            fetchImpl: (url, init) => { reads.push(url); return next(url, init); },
        });
    };
    const first = pageOf([ok(SESSION_A), signedOut, ok(SESSION_A), ok(SESSION_A)]);
    const second = pageOf([ok(SESSION_A), signedOut, ok(SESSION_A)]);
    const fresh = pageOf([signedOut]);
    const events = { first: [], second: [], fresh: [] };
    first.subscribe((e) => events.first.push(e.type));
    second.subscribe((e) => events.second.push(e.type));
    fresh.subscribe((e) => events.fresh.push(e.type));
    await Promise.all([first.resolve(), second.resolve(), fresh.resolve()]);

    const before = reads.length;
    first.noteUnauthorized();
    first.noteUnauthorized();
    await waitFor(() => first.signedOut());
    record('many refused requests read the session once', reads.length === before + 1, String(reads.length - before));
    first.noteUnauthorized();
    await second.verify();
    record('a page that already knows reads nothing', reads.length === before + 2, String(reads.length - before));

    await first.confirmSession({ trusted: true, signedIn: { session: SESSION_A } });
    record('the page that signed in checks for itself', (await first.verify()) === 'same' && !first.signedOut());
    await waitFor(() => !second.signedOut());
    record('a sign-in in one window ends the wait of the others', events.second.join() === 'signed-out,signed-in', events.second.join());
    record('a page that opened signed out learns of it', events.fresh.join() === 'signed-in', events.fresh.join());
    record('the first window announced each change once', events.first.join() === 'signed-out,signed-in', events.first.join());

    const away = pageOf([ok(SESSION_A), signedOut, offline(), offline(), offline()]);
    await away.resolve();
    await away.verify();
    record('an answer for the account of the page keeps it, also when the session cannot be read',
        (await away.confirmSession({ trusted: true, signedIn: { session: SESSION_A } })) === true && !away.isRetired());
    record('an answer for another account retires the page, also when the session cannot be read',
        (await away.confirmSession({ trusted: true, signedIn: { session: SESSION_B } })) === false && away.isRetired());
}

async function testBriefDisconnect() {
    const before = new Set(Object.keys(globalThis));
    const coordinatorApi = require(path.join(rootDir, 'frontend/js/request-coordinator.js'));
    try {
        for (const [label, answer, expectKey, expectSignIn] of [
            ['a session', ok(SESSION_A), KEY_A, false],
            ['a 401', status(401, { error: 'not_authenticated' }), null, true],
        ]) {
            const transport = sessionFetch([offline(), answer]);
            const coordinator = coordinatorApi.createPrksRequestCoordinator({
                fetchImpl: transport,
                sleep: () => Promise.resolve(),
                origin: 'http://127.0.0.1',
                online: () => false,
            });
            globalThis.prksRequest = coordinator.prksRequest;
            const scope = scopeApi.createPrksBrowserScope({ indexedDB: createFakeIndexedDBFactory() });
            const bound = await scope.resolve();
            record('a brief offline disconnect is retried and gives ' + label,
                transport.calls.length === 2 && (bound ? bound.key : null) === expectKey
                && scope.needsSignIn() === expectSignIn,
                JSON.stringify({ calls: transport.calls.length, key: bound && bound.key }));
        }
    } finally {
        for (const key of Object.keys(globalThis)) {
            if (!before.has(key)) delete globalThis[key];
        }
    }
}

/** localStorage of one browser profile. */
function memoryStorage() {
    const data = Object.create(null);
    return {
        data: data,
        getItem: (k) => (k in data ? data[k] : null),
        setItem: (k, v) => { data[k] = String(v); },
        removeItem: (k) => { delete data[k]; },
    };
}

/** Web storage that also lists its keys, as removal reads them. */
function listedStorage(entries) {
    const storage = memoryStorage();
    Object.keys(entries || {}).forEach((k) => storage.setItem(k, entries[k]));
    Object.defineProperty(storage, 'length', { get: () => Object.keys(storage.data).length });
    storage.key = (i) => Object.keys(storage.data)[i] || null;
    return storage;
}

function fakeCaches(names) {
    const held = new Set(names);
    return {
        held: held,
        keys: () => Promise.resolve(Array.from(held)),
        delete: (name) => Promise.resolve(held.delete(name)),
    };
}

function openDatabase(idb, name) {
    return new Promise((resolve, reject) => {
        const req = idb.open(name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore('rows', { keyPath: 'id' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function testRemoval() {
    const KEY_B = SESSION_B.instance_id + '.' + SESSION_B.library.id + '.' + SESSION_B.user.id;
    const recoveryNames = (key) => ({ databases: ['recovery:' + key], keys: ['recovery.runtime.' + key], prefixes: ['recovery.copy.' + key + '.'] });
    const owners = {
        recovery: { names: recoveryNames, settle: () => Promise.resolve('closed') },
        workspaces: { names: (key) => ({ databases: ['workspaces:' + key], keys: ['workspace:' + key], prefixes: ['workspace.unsaved:' + key + ':'] }) },
    };
    const stores = (key) => ['prks-local-v2:' + key, 'prks-offline-v3:' + key, 'recovery:' + key, 'workspaces:' + key];
    async function browser() {
        const idb = createFakeIndexedDBFactory();
        for (const name of stores(KEY_A).concat(stores(KEY_B))) (await openDatabase(idb, name)).close();
        const entries = {};
        [KEY_A, KEY_B].forEach((key) => {
            entries['recovery.runtime.' + key] = 'r';
            entries['recovery.copy.' + key + '.p1'] = 'text';
            entries['workspace:' + key] = 'layout';
            entries['workspace.unsaved:' + key + ':p1:1'] = 'change';
        });
        entries['prks.theme'] = 'dark';
        return {
            idb: idb,
            local: listedStorage(entries),
            session: listedStorage({ ['recovery.runtime.' + KEY_A]: 'r', ['recovery.runtime.' + KEY_B]: 'r' }),
            caches: fakeCaches(['prks-pdf-v3:' + KEY_A + ':1', 'prks-pdf-v3:' + KEY_A + ':2', 'prks-pdf-v3:' + KEY_B + ':1', 'prks-static-v9']),
        };
    }
    const env = (b, extra) => Object.assign({ indexedDB: b.idb, caches: b.caches, localStorage: b.local, sessionStorage: b.session, owners: owners }, extra);
    const held = (b, key) => stores(key).filter((name) => b.idb.__databases.has(name));
    const MARK_A = scopeApi.PRKS_SCOPE_REMOVED_PREFIX + KEY_A;
    const keysOf = (storage, key) => Object.keys(storage.data).filter((k) => k.indexOf(key) !== -1 && k !== MARK_A);
    {
        const b = await browser();
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b));
        record('removal reports a complete removal', result.removed === true && result.kept.length === 0, JSON.stringify(result));
        record('removal counts up the scope\'s removal generation, so another tab\'s late write stores nothing',
            scopeApi.prksScopeRemovalGeneration(KEY_A, b.local) === 1 && scopeApi.prksScopeRemovalGeneration(KEY_B, b.local) === 0);
        record('removal deletes every database of the scope', held(b, KEY_A).length === 0, held(b, KEY_A).join());
        record('removal deletes the scope\'s localStorage and sessionStorage names',
            keysOf(b.local, KEY_A).length === 0 && keysOf(b.session, KEY_A).length === 0, keysOf(b.local, KEY_A).join());
        record('removal deletes the PDF caches of every epoch of the scope',
            Array.from(b.caches.held).join() === 'prks-pdf-v3:' + KEY_B + ':1,prks-static-v9', Array.from(b.caches.held).join());
        record('removal keeps another account\'s stores',
            held(b, KEY_B).length === 4 && keysOf(b.local, KEY_B).length === 4 && keysOf(b.session, KEY_B).length === 1);
        record('removal keeps names of no scope', b.local.getItem('prks.theme') === 'dark');
    }
    {
        // The page's own owners: the tab's visited routes are named by no account, and go too.
        const b = await browser();
        b.session.setItem('prks.routeStates.v1', '{}');
        const saved = { prksEditorRecovery: global.prksEditorRecovery, prksWorkspaceStoredNames: global.prksWorkspaceStoredNames,
            prksNavigationStoredNames: global.prksNavigationStoredNames,
            prksResearchGraphStoredNames: global.prksResearchGraphStoredNames,
            prksHighlightMeaningStoredNames: global.prksHighlightMeaningStoredNames,
            prksReadingPlaceStoredNames: global.prksReadingPlaceStoredNames,
            prksTriedManifestStoredNames: global.prksTriedManifestStoredNames,
            prksActivityStoredNames: global.prksActivityStoredNames,
            prksPinsStoredNames: global.prksPinsStoredNames,
            prksPinChangesStoredNames: global.prksPinChangesStoredNames };
        global.prksHighlightMeaningStoredNames = (key) => ({ keys: ['prks.highlights.v1:' + key] });
        b.local.setItem('prks.highlights.v1:' + KEY_A, '{}');
        b.local.setItem('prks.highlights.v1:' + KEY_B, '{}');
        global.prksEditorRecovery = { storedNames: recoveryNames };
        global.prksWorkspaceStoredNames = owners.workspaces.names;
        global.prksNavigationStoredNames = () => ({ keys: ['prks.routeStates.v1'] });
        global.prksReadingPlaceStoredNames = (key) => ({ prefixes: ['places:' + key + ':'] });
        global.prksTriedManifestStoredNames = (key) => ({ prefixes: ['manifests:' + key + ':'] });
        global.prksActivityStoredNames = (key) => ({ prefixes: ['activity:' + key + ':'] });
        global.prksPinsStoredNames = (key) => ({ prefixes: ['pins:' + key + ':'] });
        global.prksPinChangesStoredNames = (key) => ({ prefixes: ['pin-changes:' + key + ':'] });
        require('../../frontend/js/research-graph-layout.js');
        b.local.setItem('prks.researchGraph.layout.v1:' + KEY_A, '{}');
        b.local.setItem('prks.researchGraph.layout.v1:' + KEY_B, '{}');
        [KEY_A, KEY_B].forEach((key) => { b.local.setItem('places:' + key + ':AS-1', '{}'); b.local.setItem('pins:' + key + ':own', '{}'); });
        [KEY_A, KEY_B].forEach((key) => b.local.setItem('manifests:' + key + ':tried', '{}'));
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b, { owners: undefined }));
        record('the default owners include the tab\'s visited routes',
            result.removed === true && b.session.getItem('prks.routeStates.v1') === null,
            JSON.stringify(result));
        record('the default owners include the account\'s graph layout, not another account\'s',
            b.local.getItem('prks.researchGraph.layout.v1:' + KEY_A) === null && b.local.getItem('prks.researchGraph.layout.v1:' + KEY_B) === '{}');
        record('the default owners include the account\'s highlight colors, not another account\'s',
            b.local.getItem('prks.highlights.v1:' + KEY_A) === null && b.local.getItem('prks.highlights.v1:' + KEY_B) === '{}');
        record('the default owners include the account\'s reading places, not another account\'s',
            b.local.getItem('places:' + KEY_A + ':AS-1') === null && b.local.getItem('places:' + KEY_B + ':AS-1') === '{}');
        record('the default owners include the account\'s manifests without pages, not another account\'s',
            b.local.getItem('manifests:' + KEY_A + ':tried') === null && b.local.getItem('manifests:' + KEY_B + ':tried') === '{}');
        record('the default owners include the account\'s pins, not another account\'s',
            b.local.getItem('pins:' + KEY_A + ':own') === null && b.local.getItem('pins:' + KEY_B + ':own') === '{}');
        global.prksWorkspaceSavedNames = (key) => ({ databases: ['workspaces:' + key], prefixes: ['workspace.unsaved:' + key + ':'] });
        const ended = await browser();
        ended.local.setItem('places:' + KEY_A + ':AS-1', '{}');
        ended.local.setItem('pins:' + KEY_A + ':own', '{}');
        ended.local.setItem('pin-changes:' + KEY_A + ':1', '{}');
        [KEY_A, KEY_B].forEach((key) => ended.local.setItem('activity:' + key + ':own', '{}'));
        const kept = await scopeApi.prksRemoveScopeStores(KEY_A, env(ended, { owners: undefined, keepDurable: true }));
        record('the default workspace owner keeps the named workspaces when a session only ended',
            kept.removed === true && ended.idb.__databases.has('workspaces:' + KEY_A) && ended.local.getItem('workspace:' + KEY_A) === null,
            JSON.stringify(kept));
        record('a page read offline waits for the next sign-in when a session only ended',
            ended.local.getItem('places:' + KEY_A + ':AS-1') === '{}');
        record('the titles of the pinned places go when the session ends',
            ended.local.getItem('pins:' + KEY_A + ':own') === null);
        record('a pin that the server did not get waits for the next sign-in',
            ended.local.getItem('pin-changes:' + KEY_A + ':1') === '{}');
        record('what the account opened and searched goes when the session ends, not another account\'s',
            ended.local.getItem('activity:' + KEY_A + ':own') === null && ended.local.getItem('activity:' + KEY_B + ':own') === '{}');
        delete global.prksWorkspaceSavedNames;
        delete global.prksNavigationStoredNames;
        const missing = await scopeApi.prksRemoveScopeStores(KEY_A, env(await browser(), { owners: undefined }));
        record('a page without the owner of the visited routes reports it as kept', missing.kept.indexOf('navigation') !== -1, JSON.stringify(missing));
        Object.keys(saved).forEach((name) => { if (saved[name] === undefined) delete global[name]; else global[name] = saved[name]; });
    }
    {
        const b = await browser();
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b, { owners: { recovery: owners.recovery, workspaces: null } }));
        record('an owner missing from the page is reported as kept, never as removed',
            result.removed === false && result.kept.indexOf('workspaces') !== -1, JSON.stringify(result));
        record('and its stores stay', b.idb.__databases.has('workspaces:' + KEY_A) && b.local.getItem('workspace:' + KEY_A) === 'layout');
    }
    {
        const b = await browser();
        const open = await openDatabase(b.idb, 'prks-local-v2:' + KEY_A);
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b, { blockedWaitMs: 20 }));
        record('a database a connection keeps open is reported as kept',
            result.removed === false && result.kept.join() === 'prks-local-v2:' + KEY_A, JSON.stringify(result));
        open.close();
    }
    {
        const b = await browser();
        const open = await openDatabase(b.idb, 'prks-local-v2:' + KEY_A);
        const deleteDatabase = b.idb.deleteDatabase;
        b.idb.deleteDatabase = (name) => {
            const req = deleteDatabase(name);
            // The last transaction of a closed connection ends after the delete was blocked.
            if (name === 'prks-local-v2:' + KEY_A) setTimeout(() => open.close(), 20);
            return req;
        };
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b));
        record('a database whose connection ends soon after the delete is removed',
            result.removed === true && held(b, KEY_A).length === 0, JSON.stringify(result));
    }
    {
        const b = await browser();
        const failing = { keys: () => Promise.reject(new Error('denied')), delete: () => Promise.resolve(true) };
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b, { caches: failing }));
        record('a cache list that fails is reported as kept', result.removed === false && result.kept.join() === 'prks-pdf-v3', JSON.stringify(result));
    }
    {
        const b = await browser();
        const pending = { recovery: { names: recoveryNames, settle: () => Promise.resolve('pending') }, workspaces: owners.workspaces };
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b, { owners: pending }));
        record('an owner whose writers have not stopped keeps its stores, reported as kept',
            result.removed === false && result.kept.join() === 'recovery' && b.idb.__databases.has('recovery:' + KEY_A)
            && b.local.getItem('recovery.runtime.' + KEY_A) === 'r', JSON.stringify(result));
        record('the other owners are still removed', !b.idb.__databases.has('workspaces:' + KEY_A));
        record('a removal that keeps recovery leaves the removal generation', scopeApi.prksScopeRemovalGeneration(KEY_A, b.local) === 0);
    }
    {
        const b = await browser();
        const setItem = b.local.setItem;
        b.local.setItem = (k, v) => { if (k === MARK_A) throw new Error('QuotaExceededError'); setItem(k, v); };
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b));
        record('a removal generation the browser refuses is reported as kept',
            result.removed === false && result.kept.join() === MARK_A && held(b, KEY_A).length === 0, JSON.stringify(result));
    }
    {
        const b = await browser();
        const listing = listedStorage({ ['workspace:' + KEY_A]: 'layout' });
        listing.key = () => { throw new Error('denied'); };
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b, { localStorage: listing }));
        record('a storage call that fails is reported as kept', result.removed === false && result.kept.join() === 'localStorage', JSON.stringify(result));
    }
    {
        // The browser refuses the storage APIs themselves: they may hold data, so they are kept; an API the browser lacks holds nothing.
        const b = await browser();
        const names = ['localStorage', 'sessionStorage', 'caches'];
        const saved = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
        names.forEach((name) => Object.defineProperty(globalThis, name, { configurable: true, get: () => { throw new Error('SecurityError'); } }));
        let result;
        try {
            result = await scopeApi.prksRemoveScopeStores(KEY_A, { indexedDB: b.idb, owners: owners });
        } finally {
            names.forEach((name, i) => {
                if (saved[i]) Object.defineProperty(globalThis, name, saved[i]);
                else delete globalThis[name];
            });
        }
        record('refused storage APIs are reported as kept',
            result.removed === false && result.kept.join() === 'localStorage,sessionStorage,prks-pdf-v3', JSON.stringify(result));
        const absent = await scopeApi.prksRemoveScopeStores(KEY_A, { indexedDB: b.idb, owners: owners, caches: null, localStorage: null, sessionStorage: null });
        record('storage APIs the browser lacks hold nothing', absent.removed === true, JSON.stringify(absent));
    }
    {
        const b = await browser();
        const logout = (url, init) => (url === '/api/logout' ? Promise.resolve(json({ signed_out: true })) : sessionFetch([ok(SESSION_A)])(url, init));
        const removal = { caches: b.caches, localStorage: b.local, sessionStorage: b.session, owners: owners };
        const page = scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: memoryStorage(), fetchImpl: logout, removal: removal });
        await page.resolve();
        const kept = scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: memoryStorage(), fetchImpl: logout, removal: removal });
        await kept.resolve();
        const plain = await kept.signOut();
        record('a sign-out without removal deletes nothing', plain === undefined && held(b, KEY_A).length === 4);
        await afterSignOut();
        const result = await page.signOut({ removeData: true });
        record('a sign-out with removal retires the page first', page.isRetired() && page.retiredReason() === 'logged_out');
        record('a sign-out with removal deletes the scope\'s stores',
            result && result.removal && result.removal.removed === true && held(b, KEY_A).length === 0, JSON.stringify(result));
        record('a sign-out with removal keeps the sign-out record', (await sw.readScopeState(b.idb)).pointerKey === null);
    }
    {
        // Page storage and removal storage are both the origin's localStorage.
        const b = await browser();
        const logout = (url, init) => (url === '/api/logout' ? Promise.resolve(json({ signed_out: true })) : sessionFetch([ok(SESSION_A)])(url, init));
        const removal = { caches: b.caches, localStorage: b.local, sessionStorage: b.session, owners: owners };
        const page = scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: b.local, fetchImpl: logout, removal: removal });
        await page.resolve();
        await page.signOut({ removeData: true });
        record('a sign-out with removal counts up the removal generation', scopeApi.prksScopeRemovalGeneration(KEY_A, b.local) === 1);
        await afterSignOut();
        const later = scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: b.local, fetchImpl: sessionFetch([ok(SESSION_A)]) });
        await later.resolve();
        record('a later session of the account keeps the generation, so a page of the ended session stays stopped',
            scopeApi.prksScopeRemovalGeneration(KEY_A, b.local) === 1);
        await afterSignOut();
        const again = scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: b.local, fetchImpl: logout, removal: removal });
        await again.resolve();
        await again.signOut({ removeData: true });
        record('each removal counts up again', scopeApi.prksScopeRemovalGeneration(KEY_A, b.local) === 2);
        b.local.setItem(MARK_A, 'x');
        record('an unreadable generation reads as unknown, never as no removal', scopeApi.prksScopeRemovalGeneration(KEY_A, b.local) === null);
    }
    {
        const b = await browser();
        const refused = (url, init) => (url === '/api/logout' ? Promise.resolve(json({ error: 'x' }, 500)) : sessionFetch([ok(SESSION_A)])(url, init));
        const page = scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: memoryStorage(), fetchImpl: refused, removal: { caches: b.caches, localStorage: b.local, sessionStorage: b.session, owners: owners } });
        await page.resolve();
        let threw = false;
        try { await page.signOut({ removeData: true }); } catch (_e) { threw = true; }
        record('a refused sign-out removes nothing', threw && !page.isRetired() && held(b, KEY_A).length === 4);
    }
    {
        // A page whose account another account replaced: its removal would end that account's session and delete this one's data.
        const b = await browser();
        const posted = [];
        const answers = sessionFetch([ok(SESSION_A), ok(SESSION_B)]);
        const fetchImpl = (url, init) => {
            if (url === '/api/logout') { posted.push(url); return Promise.resolve(json({ signed_out: true })); }
            return answers(url, init);
        };
        const page = scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: memoryStorage(), fetchImpl: fetchImpl, removal: { caches: b.caches, localStorage: b.local, sessionStorage: b.session, owners: owners } });
        await page.resolve();
        let error = null;
        try { await page.signOut({ removeData: true }); } catch (e) { error = e; }
        record('a removal from a page another account replaced is refused',
            error && error.message === 'scope_changed' && posted.length === 0 && held(b, KEY_A).length === 4 && held(b, KEY_B).length === 4,
            error && error.message);
    }
    const durableOwners = {
        recovery: Object.assign({ durable: true }, owners.recovery),
        workspaces: Object.assign({ durableNames: (key) => ({ databases: ['workspaces:' + key], prefixes: ['workspace.unsaved:' + key + ':'] }) }, owners.workspaces),
    };
    const signedOut = () => status(401, { error: 'not_authenticated' });
    const settled = () => new Promise((r) => setTimeout(r, 20));
    const pdfOf = (b, key) => Array.from(b.caches.held).filter((name) => name.indexOf(key) !== -1);
    {
        const b = await browser();
        const result = await scopeApi.prksRemoveScopeStores(KEY_A, env(b, { owners: durableOwners, keepDurable: true }));
        record('a removal that keeps unsent work removes the caches and the autosaved layout',
            result.removed === true && !b.idb.__databases.has('prks-offline-v3:' + KEY_A)
            && b.local.getItem('workspace:' + KEY_A) === null && pdfOf(b, KEY_A).length === 0, JSON.stringify(result));
        record('and keeps the operation queue and the recovery drafts',
            b.idb.__databases.has('prks-local-v2:' + KEY_A) && b.idb.__databases.has('recovery:' + KEY_A)
            && b.local.getItem('recovery.copy.' + KEY_A + '.p1') === 'text');
        record('and keeps the named workspaces with the changes left for them',
            b.idb.__databases.has('workspaces:' + KEY_A) && b.local.getItem('workspace.unsaved:' + KEY_A + ':p1:1') === 'change');
        record('and leaves the removal generation', scopeApi.prksScopeRemovalGeneration(KEY_A, b.local) === 0);
    }
    {
        // Two accounts signed in here; the shared one's session ended without a sign-out.
        const b = await browser();
        const removal = { caches: b.caches, localStorage: b.local, sessionStorage: b.session, owners: durableOwners };
        const page = (answers, extra) => scopeApi.createPrksBrowserScope(Object.assign(
            { indexedDB: b.idb, storage: memoryStorage(), fetchImpl: sessionFetch(answers), removal: removal }, extra));
        await page([ok(SESSION_A)]).confirmSession({ trusted: false, signedIn: signInAnswer(SESSION_A) });
        await page([ok(SESSION_B)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_B) });
        await page([signedOut()], { removal: Object.assign({}, removal, { owners: { recovery: durableOwners.recovery, workspaces: null } }) }).resolve();
        await settled();
        record('a cleanup that could not remove a layout owner keeps the caches it reached and tries again later',
            !b.idb.__databases.has('prks-offline-v3:' + KEY_A) && b.idb.__databases.has('workspaces:' + KEY_A));
        await page([signedOut()]).resolve();
        await settled();
        record('a start with nobody signed in removes a shared account\'s caches and autosaved layout',
            !b.idb.__databases.has('prks-offline-v3:' + KEY_A) && b.local.getItem('workspace:' + KEY_A) === null && pdfOf(b, KEY_A).length === 0);
        record('it keeps that account\'s unsent work and named workspaces',
            b.idb.__databases.has('prks-local-v2:' + KEY_A) && b.idb.__databases.has('recovery:' + KEY_A)
            && b.local.getItem('recovery.copy.' + KEY_A + '.p1') === 'text' && b.idb.__databases.has('workspaces:' + KEY_A));
        record('it keeps a trusted account\'s data', held(b, KEY_B).length === 4 && pdfOf(b, KEY_B).length === 1);
        // A tab still open on the ended session writes its layout and cache again after the cleanup.
        (await openDatabase(b.idb, 'prks-offline-v3:' + KEY_A)).close();
        b.local.setItem('workspace:' + KEY_A, 'layout');
        await page([signedOut()]).resolve();
        await settled();
        record('the next signed-out start removes what an open tab wrote after a cleanup',
            !b.idb.__databases.has('prks-offline-v3:' + KEY_A) && b.local.getItem('workspace:' + KEY_A) === null);
        (await openDatabase(b.idb, 'prks-offline-v3:' + KEY_A)).close();
        await page([ok(SESSION_A)]).resolve();
        await settled();
        record('a start with a live session cleans nothing', b.idb.__databases.has('prks-offline-v3:' + KEY_A));
    }
    {
        // No choice was recorded for the account: the first confirmed start records shared.
        const b = await browser();
        const removal = { caches: b.caches, localStorage: b.local, sessionStorage: b.session, owners: durableOwners };
        await scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: memoryStorage(), fetchImpl: sessionFetch([ok(SESSION_A)]), removal: removal }).resolve();
        await scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: memoryStorage(), fetchImpl: sessionFetch([signedOut()]), removal: removal }).resolve();
        await settled();
        record('an account with no recorded choice is cleaned at a signed-out start',
            !b.idb.__databases.has('prks-offline-v3:' + KEY_A) && b.idb.__databases.has('prks-local-v2:' + KEY_A));
    }
    {
        // A sign-in records trust while the cleanup runs: the record stays trusted.
        const b = await browser();
        let page = null;
        const racing = Object.assign({}, durableOwners.workspaces, {
            settle: () => page([ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) }).then(() => 'closed'),
        });
        const removal = { caches: b.caches, localStorage: b.local, sessionStorage: b.session, owners: { recovery: durableOwners.recovery, workspaces: racing } };
        page = (answers) => scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: memoryStorage(), fetchImpl: sessionFetch(answers), removal: removal });
        await page([ok(SESSION_A)]).confirmSession({ trusted: false, signedIn: signInAnswer(SESSION_A) });
        await page([signedOut()]).resolve();
        await settled();
        record('a cleanup keeps a trusted choice recorded while it ran',
            (await page([offline()]).resolve()) !== null);
    }
    {
        const b = await browser();
        const logout = (url, init) => (url === '/api/logout' ? Promise.resolve(json({ signed_out: true })) : sessionFetch([ok(SESSION_A)])(url, init));
        const removal = { caches: b.caches, localStorage: b.local, sessionStorage: b.session, owners: owners };
        const page = scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: memoryStorage(), fetchImpl: logout, removal: removal });
        await page.confirmSession({ trusted: false, signedIn: signInAnswer(SESSION_A) });
        await page.resolve();
        await page.signOut({ removeData: true });
        (await openDatabase(b.idb, 'prks-offline-v3:' + KEY_A)).close();
        await scopeApi.createPrksBrowserScope({ indexedDB: b.idb, storage: memoryStorage(), fetchImpl: sessionFetch([signedOut()]), removal: removal }).resolve();
        await settled();
        record('a sign-out that removed everything also drops the device record', b.idb.__databases.has('prks-offline-v3:' + KEY_A));
    }
}

async function testMirror() {
    const last = scopeApi.prksLastConfirmedScopeKey;
    const logoutOr = (answers) => {
        const f = sessionFetch(answers);
        return (url, init) => (url === '/api/logout' ? Promise.resolve(json({ signed_out: true })) : f(url, init));
    };
    {
        const idb = createFakeIndexedDBFactory();
        const storage = memoryStorage();
        record('a browser that never confirmed a session has no scope key', last(storage) === null);
        const a = scopeApi.createPrksBrowserScope({ indexedDB: idb, storage: storage, fetchImpl: logoutOr([ok(SESSION_A)]) });
        await a.resolve();
        record('a confirmed session copies its scope key', last(storage) === KEY_A, last(storage));
        const away = scopeApi.createPrksBrowserScope({ indexedDB: idb, storage: storage, fetchImpl: sessionFetch([offline()]) });
        await away.resolve();
        record('an unreachable server keeps the copy', last(storage) === KEY_A);
        await a.signOut();
        record('a sign-out removes the copied key', last(storage) === null);
        const b = scopeApi.createPrksBrowserScope({ indexedDB: idb, storage: storage, fetchImpl: sessionFetch([ok(SESSION_B)]) });
        await b.resolve();
        const refused = scopeApi.createPrksBrowserScope({ indexedDB: idb, storage: storage, fetchImpl: sessionFetch([status(401, { error: 'not_authenticated' })]) });
        await refused.resolve();
        record('a refusal removes the copied key', last(storage) === null);
    }
    {
        // The copy carries the device choice, so a shared device restores nothing before its session read.
        const copy = scopeApi.prksLastConfirmedScope;
        const idb = createFakeIndexedDBFactory();
        const storage = memoryStorage();
        const pageOf = (answers) => scopeApi.createPrksBrowserScope({ indexedDB: idb, storage: storage, fetchImpl: sessionFetch(answers) });
        await pageOf([ok(SESSION_A)]).resolve();
        record('a confirmed session of a shared device copies its key as not trusted', copy(storage).key === KEY_A && copy(storage).trusted === false);
        await pageOf([ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
        record('a trusted sign-in copies its choice', copy(storage).trusted === true);
        await pageOf([ok(SESSION_A)]).resolve();
        record('a later confirmed start of the same account keeps it', copy(storage).trusted === true);
        await pageOf([ok(SESSION_A)]).confirmSession({ trusted: false, signedIn: signInAnswer(SESSION_A) });
        record('a later shared sign-in takes it back', copy(storage).trusted === false);
        await pageOf([ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
        await pageOf([ok(SESSION_A)]).confirmSession({ trusted: false, signedIn: {} });
        const held = pageOf([ok(SESSION_A)]);
        await held.resolve();
        record('a held shared choice takes it back at the next confirmed start', copy(storage).trusted === false);
        await pageOf([ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
        await pageOf([offline()]).confirmSession({ trusted: false, signedIn: {} });
        record('a shared sign-in that names no account takes it back at once', copy(storage).trusted === false);
        await pageOf([offline()]).confirmSession({ trusted: true, signedIn: {} });
        record('a trusted sign-in that names no account copies nothing trusted', copy(storage).trusted === false);
        const denied = { open: () => { throw new Error('denied'); } };
        await scopeApi.createPrksBrowserScope({ indexedDB: denied, storage: storage, fetchImpl: sessionFetch([ok(SESSION_A)]) })
            .confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
        record('a trusted choice that was not recorded copies nothing trusted', copy(storage).trusted === false);
        const trustedIdb = createFakeIndexedDBFactory();
        const trustedStorage = memoryStorage();
        const trustedPage = (answers) => scopeApi.createPrksBrowserScope({ indexedDB: trustedIdb, storage: trustedStorage, fetchImpl: sessionFetch(answers) });
        await trustedPage([ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
        trustedStorage.setItem(scopeApi.PRKS_SCOPE_MIRROR_KEY, JSON.stringify({ key: KEY_A, at: copy(trustedStorage).at }));
        await trustedPage([offline()]).resolve();
        record('an offline start of a trusted device copies its choice', copy(trustedStorage).trusted === true);
        await pageOf([ok(SESSION_A)]).confirmSession({ trusted: true, signedIn: signInAnswer(SESSION_A) });
        await pageOf([ok(SESSION_B)]).resolve();
        record('another account starts as not trusted', copy(storage).key !== KEY_A && copy(storage).trusted === false);
        const owner = Object.assign({}, SESSION_A, { auth_mode: 'loopback-owner' });
        await pageOf([ok(owner)]).resolve();
        record('a loopback-owner start copies its key as trusted', copy(storage).key === KEY_A && copy(storage).trusted === true);
        storage.setItem(scopeApi.PRKS_SCOPE_MIRROR_KEY, JSON.stringify({ key: KEY_A, at: 1, trusted: 'yes' }));
        record('only a true trust flag counts', copy(storage).trusted === false);
    }
    {
        // The copy follows the record: a record write that fails leaves the copy as it was.
        const idb = createFakeIndexedDBFactory();
        const storage = memoryStorage();
        await scopeApi.createPrksBrowserScope({ indexedDB: idb, storage: storage, fetchImpl: sessionFetch([ok(SESSION_A)]) }).resolve();
        const denied = { open: () => { throw new Error('denied'); } };
        await scopeApi.createPrksBrowserScope({ indexedDB: denied, storage: storage, fetchImpl: sessionFetch([ok(SESSION_B)]) }).resolve();
        record('a failed record write keeps the earlier copy', last(storage) === KEY_A, last(storage));
        await scopeApi.createPrksBrowserScope({ indexedDB: denied, storage: storage, fetchImpl: sessionFetch([status(401, { error: 'not_authenticated' })]) }).resolve();
        record('a failed record removal keeps the earlier copy', last(storage) === KEY_A, last(storage));
    }
    {
        // A read that began first but answered last never overwrites the newer copy.
        const idb = createFakeIndexedDBFactory();
        const storage = memoryStorage();
        let release = null;
        const slow = scopeApi.createPrksBrowserScope({
            indexedDB: idb,
            storage: storage,
            fetchImpl: () => new Promise((resolve) => { release = () => resolve(json(SESSION_A)); }),
        });
        const slowRead = slow.resolve();
        await new Promise((r) => setTimeout(r, 5));
        const fast = scopeApi.createPrksBrowserScope({ indexedDB: idb, storage: storage, fetchImpl: sessionFetch([status(401, { error: 'not_authenticated' })]) });
        await fast.resolve();
        release();
        await slowRead;
        record('an older answer never brings back the copied key', last(storage) === null, last(storage));
    }
    {
        const idb = createFakeIndexedDBFactory();
        const storage = memoryStorage();
        const page = scopeApi.createPrksBrowserScope({ indexedDB: idb, storage: storage, fetchImpl: sessionFetch([status(401, { error: 'not_authenticated' }), ok(SESSION_B)]) });
        await page.resolve();
        await page.confirmSession();
        record('confirming the session after a sign-in copies the new account\'s key',
            last(storage) === SESSION_B.instance_id + '.' + SESSION_B.library.id + '.' + SESSION_B.user.id);
        record('and leaves the page as it bound', page.current() === null);
    }
    {
        const storage = memoryStorage();
        storage.setItem(scopeApi.PRKS_SCOPE_MIRROR_KEY, JSON.stringify({ key: 'a.b', at: 1 }));
        record('a malformed copied key names no scope', last(storage) === null);
        storage.setItem(scopeApi.PRKS_SCOPE_MIRROR_KEY, '{broken');
        record('a damaged copy names no scope', last(storage) === null);
        const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
        record('denied storage names no scope', last(throwing) === null);
        const idb = createFakeIndexedDBFactory();
        const page = scopeApi.createPrksBrowserScope({ indexedDB: idb, storage: throwing, fetchImpl: sessionFetch([ok(SESSION_A)]) });
        record('denied storage still binds the session', (await page.resolve()).key === KEY_A);
    }
}

/** The account's role: read with the session, kept for an offline start, and followed by the queue. */
async function testRole() {
    const as = (role) => Object.assign({}, SESSION_A, { auth_mode: 'loopback-owner', library: Object.assign({}, SESSION_A.library, { role }) });
    const idb = createFakeIndexedDBFactory();
    const answers = [ok(as('editor')), ok(as('editor')), ok(as('reader')), ok(as('reader')), ok(as('owner'))];
    const page = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch(answers) });
    const heard = [];
    page.subscribe((e) => { if (e.type === 'role') heard.push(e.previous + '>' + e.role); });
    await page.resolve();
    record('the session names the role', page.role() === 'editor' && !page.readOnly());
    await page.verify();
    record('the same role again is no news', heard.length === 0);
    await page.verify();
    record('a changed role is announced once', page.readOnly() && heard.join() === 'editor>reader', heard.join());
    const offlineStart = scopeApi.createPrksBrowserScope({ indexedDB: idb, fetchImpl: sessionFetch([offline()]) });
    await offlineStart.resolve();
    record('an offline start keeps the last confirmed role', offlineStart.readOnly());
    page.noteRefusal();
    await page.verify();
    record('a Reader does not read the session again for a refusal', heard.length === 1, heard.join());

    const prompted = scopeApi.createPrksBrowserScope({
        indexedDB: createFakeIndexedDBFactory(), fetchImpl: sessionFetch([ok(as('editor')), ok(as('reader'))]),
    });
    await prompted.resolve();
    const learned = new Promise((resolve) => { prompted.subscribe((e) => { if (e.type === 'role') resolve(e.role); }); });
    prompted.noteRefusal();
    record('a refused request makes the page read its role', (await learned) === 'reader');

    let uuidStart = '0';
    const uuid = (() => { let n = 0; return () => uuidStart + '0000000-0000-4000-8000-' + String(++n).padStart(12, '0'); })();
    const session = stubScope('R');
    let reader = false;
    session.readOnly = () => reader;
    const store = createPrksLocalStore({ indexedDB: createFakeIndexedDBFactory(), uuid, scope: session });
    const note = (text) => store.saveWorkNote('W-1', 'SET_WORK_PRIVATE_NOTE', text, { value: '', revision: 0 });
    const handler = { isResult: (d) => d.code === 'ACKNOWLEDGED', reconcile: async () => true, terminal: () => ({}) };
    const sent = [];
    let demoteOnSend = true;
    let connected = true;
    const runtime = createPrksSyncRuntime({
        store, session, online: () => connected, handlers: { SET_WORK_PRIVATE_NOTE: handler, MARK_WORK_OPENED: handler },
        request: async (url, init) => {
            const op = JSON.parse(init.body);
            sent.push(op.op_id);
            if (demoteOnSend) return json({ error: 'forbidden', code: 'forbidden' }, 403);
            return json({ code: 'ACKNOWLEDGED', server_revision: 1 });
        },
    });
    const events = [];
    runtime.subscribe((e) => { if (e.roleHeld) events.push(e.roleHeld); });
    const op = await note('Typed as an Editor');
    await store.recordWorkOpened('W-1', '2026-10-31T09:00:00.000Z');
    session.verify = async () => { reader = sent.length > 0; return 'same'; };
    await runtime.wake();
    const held = (await store.listRestored()).filter((r) => r.held_for === 'role');
    record('a change refused for the role leaves the queue', (await store.listOperations()).length === 0
        && held.length === 1 && held[0].op_id === op.op_id && held[0].payload.text === 'Typed as an Editor', JSON.stringify(held));
    record('the page hears how many changes were held', events.join() === '1', events.join());
    record('it is sent once, not retried', sent.length === 1, String(sent.length));
    let refused = null;
    try { await note('Typed as a Reader'); } catch (err) { refused = err.prksLocalStoreCode; }
    record('a Reader records no change', refused === 'read_only' && (await store.listOperations()).length === 0, refused);

    await store.keepOpenedHere('W-1', '2026-10-31T09:00:00.000Z', null);
    await store.keepOpenedHere('W-2', '2026-10-31T10:00:00.000Z', null);
    await store.keepOpenedHere('W-1', '2026-10-31T11:00:00.000Z', null);
    record('a Reader keeps one open per Work on this device', (await store.listOpenedHere())
        .map((r) => r.entity_id + '@' + r.occurred_at.slice(11, 13)).join() === 'W-1@11,W-2@10' &&
        (await store.listOperations()).length === 0);
    await store.forgetOpenedHere('W-2');
    for (let i = 0; i < 31; i += 1) await store.keepOpenedHere('X-' + i, '2026-11-01T00:00:' + String(i).padStart(2, '0') + '.000Z', null);
    const opened = await store.listOpenedHere();
    record('it keeps the latest thirty', opened.length === 30 && opened[0].entity_id === 'X-30' && opened[29].entity_id === 'X-1');

    demoteOnSend = false;
    session.verify = async () => 'same';
    reader = false;
    await runtime.wake();
    record('an Editor again: a held change waits for the answer', sent.length === 1 && (await store.listRestored()).length === 1);
    record('sending returns it to the queue under its own id', (await store.resumeHeld()) === 1
        && (await store.listOperations())[0].op_id === op.op_id && !('held_for' in (await store.listOperations())[0]));
    await runtime.wake();
    record('and the server gets it', sent.length === 2 && sent[1] === op.op_id && (await store.listOperations()).length === 0);

    // Another page of the account, an Editor by now, wrote this; this page still knows the old role.
    const theirs = await store.saveWorkNote('W-2', 'SET_WORK_PRIVATE_NOTE', 'Typed in the other tab', { value: '', revision: 0 });
    const waits = async () => (await store.listOperations()).some((r) => r.op_id === theirs.op_id);
    reader = true;
    session.verify = async () => 'unreachable';
    await runtime.wake();
    record('without an answer an old role holds nothing', await waits() && sent.length === 2, String(sent.length));
    let asked = 0;
    session.verify = async () => { asked += 1; return 'unreachable'; };
    connected = false;
    await runtime.wake();
    record('an offline Reader does not read the session', asked === 0 && await waits(), String(asked));
    connected = true;
    await runtime.wake();
    record('and reads it once connected', asked === 1, String(asked));
    session.verify = async () => { asked += 1; reader = false; return 'same'; };
    await runtime.wake();
    record('an old role is read again, and the change is sent', !await waits() && sent[2] === theirs.op_id
        && (await store.listRestored()).length === 0, String(sent.length));
    reader = true;
    asked = 0;
    await runtime.wake();
    record('a Reader with nothing to send does not read it either', asked === 0, String(asked));
    reader = false;

    let changes = 0;
    store.onHeldChanged(() => { changes += 1; });
    const child = async () => {
        const parent = await store.createFolder({ title: 'Parent' });
        const parentId = parent.entity_id;
        const inner = await store.createFolder({ title: 'Child', parent_id: parentId });
        return [parent, inner];
    };
    const queued = async (id) => (await store.listOperations()).find((r) => r.op_id === id);
    let [parent, inner] = await child();
    record('the child folder waits for its parent', inner.depends_on.join() === parent.op_id);
    await store.holdForRole();
    await store.discardRestored(parent.op_id);
    record('each move and discard is announced', changes === 2, String(changes));
    await store.resumeHeld();
    record('a change whose held prerequisite was discarded returns as a conflict',
        (await queued(inner.op_id)).status === 'conflict' &&
        (await queued(inner.op_id)).server_result.code === 'DEPENDENCY_FAILED');
    await store.resolveConflict(inner.op_id, false);

    [parent, inner] = await child();
    await store.updateOperationSyncState(parent.op_id, { status: 'syncing' });
    await store.holdForRole();
    await store.updateOperationSyncState(parent.op_id, { status: 'acknowledged' });
    record('an acknowledged prerequisite stays while a held change names it',
        (await store.deleteAcknowledgedOperation(parent.op_id)) === false && !!(await queued(parent.op_id)));
    await store.resumeHeld();
    record('the held change returns with its envelope unaltered',
        (await queued(inner.op_id)).status === 'pending' &&
        (await queued(inner.op_id)).depends_on.join() === parent.op_id);
    await store.holdForRole();
    await store.discardRestored(inner.op_id);
    record('without the held change the prerequisite goes',
        (await store.deleteAcknowledgedOperation(parent.op_id)) === true);

    [parent, inner] = await child();
    await store.updateOperationSyncState(parent.op_id, { status: 'syncing' });
    await store.holdForRole();
    record('a refused prerequisite marks a held dependent',
        (await store.markDependentsFailed(parent.op_id)).join() === inner.op_id &&
        (await store.listRestored())[0].status === 'conflict' && (await store.listRestored())[0].held_for === 'role');
    await store.updateOperationSyncState(parent.op_id, { status: 'acknowledged' });
    await store.deleteAcknowledgedOperation(parent.op_id);
    await store.discardRestored(inner.op_id);

    const openThenDelete = async (workId) => {
        const open = await store.recordWorkOpened(workId, '2026-11-02T00:00:00.000Z', null);
        await store.updateOperationSyncState(open.op_id, { status: 'syncing', attempt_count: 1 });
        await store.updateOperationSyncState(open.op_id, { status: 'pending' });
        return [open, await store.deleteWork(workId, 'Essay')];
    };
    const [open, removal] = await openThenDelete('W-20');
    record('a deletion waits for an open that was sent', removal.depends_on.join() === open.op_id);
    await store.recordWorkOpened('W-21', '2026-11-02T00:00:00.000Z', null);
    record('only the deletion counts as a held change', (await store.holdForRole()) === 1 &&
        (await store.listRestored()).map((r) => r.op_id).join() === removal.op_id);
    record('and it returns with the open it waits for', (await store.resumeHeld()) === 1 &&
        (await queued(open.op_id)).status === 'pending' && !(await queued(open.op_id)).held_for &&
        (await store.listOperations()).every((r) => r.entity_id !== 'W-21'));
    await store.holdForRole();
    await store.discardRestored(removal.op_id);
    record('without the deletion the open goes', (await store.resumeHeld()) === 0 && !(await queued(open.op_id)));

    uuidStart = 'f';
    globalThis.prksCanonicalWorkSource = (url) => ({ source_url: url });
    const video = await store.createWork({ title: 'Lecture', status: 'Not Started', source: { kind: 'video', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } });
    uuidStart = '0';
    delete globalThis.prksCanonicalWorkSource;
    const created = (await store.listOperations()).find((r) => r.operation === 'CREATE_WORK');
    await store.updateOperationSyncState(created.op_id, { status: 'syncing', attempt_count: 1 });
    await store.updateOperationSyncState(created.op_id, { status: 'pending' });
    const gone = await store.deleteWork(created.entity_id, 'Lecture');
    await store.holdForRole();
    await store.resumeHeld();
    record('a Work created and deleted before the hold is still deleted after it', !!video && gone.op_id < created.op_id &&
        (await store.getWorkLifecycle(created.entity_id)) === 'delete', await store.getWorkLifecycle(created.entity_id));
    await store.holdForRole();
    for (const row of await store.listRestored()) await store.discardRestored(row.op_id);

    await openThenDelete('W-22');
    await note('Before a restore');
    await store.holdForRole();
    record('a held change of an older epoch joins the restored ones', (await store.advanceEpoch('2')) === 2
        && (await store.listRestored()).map((r) => r.operation + r.held_for + r.superseded_by_epoch).sort().join()
            === 'DELETE_WORKundefined2,SET_WORK_PRIVATE_NOTEundefined2',
        (await store.listRestored()).map((r) => r.operation).join());
    session.pageEpoch = () => '2';
    record('an open from before the restore is not listed', (await store.listOpenedHere()).length === 0);
    await store.keepOpenedHere('W-3', '2026-11-02T00:00:00.000Z', null);
    record('an open after it is', (await store.listOpenedHere()).map((r) => r.entity_id).join() === 'W-3');
    session.pageEpoch = () => '1';
    await store.keepOpenedHere('W-3', '2026-11-03T00:00:00.000Z', null);
    await store.keepOpenedHere('W-4', '2026-11-03T00:00:00.000Z', null);
    session.pageEpoch = () => '2';
    const afterOlder = await store.listOpenedHere();
    record('a page from before the restore neither adds an open nor removes one',
        afterOlder.length === 1 && afterOlder[0].entity_id === 'W-3' && afterOlder[0].occurred_at === '2026-11-02T00:00:00.000Z');
    runtime.stop();
}

async function main() {
    await testResolve();
    await testBoundedRead();
    await testMirror();
    await testRemoval();
    await testSignOut();
    await testSignIn();
    await testAnnounceAndLifecycle();
    await testVerify();
    await testSessionEnd();
    await testStores();
    await testHold();
    await testRole();
    await testEpoch();
    await testWorker();
    await testWorkerBindings();
    await testWorkerEpochs();
    await testBriefDisconnect();
    console.log(passed + ' passed, ' + failed + ' failed');
    if (failed) process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
