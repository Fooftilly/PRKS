'use strict';
/* offline-store.js `unit`: one reconciliation over the shared cache commits
 * every write or none, and only when nothing it read changed meanwhile. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');

const NAME = 'prks-offline-v2:test';

function twoTabs() {
    const indexedDB = createFakeIndexedDBFactory({ ordered: true });
    const tab = () => createPrksOfflineStore({ dbName: NAME, indexedDB });
    return { indexedDB, a: tab(), b: tab() };
}

const valueOf = async (store, kind, id) => {
    const held = await store.getEntity(kind, id);
    return held ? held.value : null;
};

async function commitsAllOrNothing() {
    const { a, b } = twoTabs();
    await a.putEntity('work', 'W-1', { title: 'one' }, '', null);
    await a.putList('folders:index', [{ id: 'F-1' }], '', null);
    const unit = a.unit();
    assert.deepEqual((await unit.getEntity('work', 'W-1')).value, { title: 'one' });
    await unit.putEntity('work', 'W-1', { title: 'two' }, '', null);
    await unit.putList('folders:index', [{ id: 'F-2' }], '', null);
    await unit.deleteEntity('work', 'W-2');
    assert.deepEqual((await unit.getEntity('work', 'W-1')).value, { title: 'two' }, 'a unit reads its own writes');
    assert.deepEqual(await valueOf(b, 'work', 'W-1'), { title: 'one' }, 'nothing is visible before the commit');
    let after = 0;
    unit.afterCommit(() => { after += 1; });
    assert.equal(await unit.commit(), 'committed');
    assert.equal(after, 1, 'a follow-up runs once the unit committed');
    assert.deepEqual(await valueOf(b, 'work', 'W-1'), { title: 'two' });
    assert.deepEqual((await b.getList('folders:index')).value, [{ id: 'F-2' }]);
    assert.throws(() => unit.getEntity('work', 'W-1'), /closed/, 'a committed unit is closed');
}

async function anotherTabsWriteIsAConflict() {
    for (const [name, read, write] of [
        ['entity', unit => unit.getEntity('work', 'W-1'), b => b.putEntity('work', 'W-1', { title: 'B' }, '', null)],
        ['entity read as missing', unit => unit.getEntity('work', 'W-9'),
            b => b.putEntity('work', 'W-9', { title: 'B' }, '', null)],
        ['deleted entity', unit => unit.getEntity('work', 'W-1'), b => b.deleteEntity('work', 'W-1')],
        ['list', unit => unit.getList('folders:index'), b => b.putList('folders:index', [], '', null)],
        ['kind scan, changed row', unit => unit.getEntitiesByKind('work'),
            b => b.putEntity('work', 'W-1', { title: 'B' }, '', null)],
        ['kind scan, new row', unit => unit.getEntitiesByKind('work'),
            b => b.putEntity('work', 'W-3', { title: 'B' }, '', null)],
        ['kind scan, swept kind', unit => unit.getEntitiesByKind('work'), b => b.deleteEntitiesByKind('work')],
        ['server read', unit => unit.getEntity('work', 'W-1'),
            b => b.putEntity('work', 'W-1', { title: 'B' }, '', null, { start: null, cacheStart: 99 })],
    ]) {
        const { a, b } = twoTabs();
        await a.putEntity('work', 'W-1', { title: 'one' }, '', null);
        await a.putList('folders:index', [{ id: 'F-1' }], '', null);
        const unit = a.unit();
        await read(unit);
        await unit.putEntity('work', 'W-2', { title: 'patched' }, '', null);
        await unit.putList('tags:index', [], '', null);
        assert.equal(await write(b), true, name);
        let after = 0;
        unit.afterCommit(() => { after += 1; });
        assert.equal(await unit.commit(), 'conflict', name);
        assert.equal(await valueOf(a, 'work', 'W-2'), null, name + ': nothing of the unit is written');
        assert.equal(await a.getList('tags:index'), null, name);
        assert.equal(after, 0, name + ': no follow-up runs');

        /* A unit that decided to write nothing from what it read still conflicts. */
        const { a: c, b: d } = twoTabs();
        await c.putEntity('work', 'W-1', { title: 'one' }, '', null);
        await c.putList('folders:index', [{ id: 'F-1' }], '', null);
        const idle = c.unit();
        await read(idle);
        assert.equal(await write(d), true, name);
        let idleAfter = 0;
        idle.afterCommit(() => { idleAfter += 1; });
        assert.equal(await idle.commit(), 'conflict', name + ', no writes');
        assert.equal(idleAfter, 0, name + ', no writes: no follow-up runs');
    }
}

async function unrelatedWritesDoNotConflict() {
    const { a, b } = twoTabs();
    await a.putEntity('work', 'W-1', { title: 'one' }, '', null);
    const unit = a.unit();
    await unit.getEntity('work', 'W-1');
    await unit.getEntitiesByKind('person');
    await b.putEntity('work', 'W-2', { title: 'other' }, '', null);
    await b.putList('folders:index', [], '', null);
    await b.deleteEntitiesByKind('folder');
    await unit.putEntity('work', 'W-1', { title: 'two' }, '', null);
    assert.equal(await unit.commit(), 'committed');
    assert.deepEqual(await valueOf(b, 'work', 'W-1'), { title: 'two' });
}

async function aFailedReadFailsTheUnit() {
    const { indexedDB, a } = twoTabs();
    await a.putEntity('work', 'W-1', { title: 'one' }, '', null);
    const entities = indexedDB.__databases.get(NAME)._stores.get('entities');
    const unit = a.unit();
    entities.forceError = true;
    /* A caller that swallows the error still cannot commit what it decided without the read. */
    assert.equal(await unit.getEntity('work', 'W-1').catch(() => 'swallowed'), 'swallowed');
    entities.forceError = false;
    await unit.putEntity('work', 'W-2', { title: 'patched' }, '', null);
    assert.equal(await unit.commit(), 'failed');
    assert.equal(await valueOf(a, 'work', 'W-2'), null);

    const scan = a.unit();
    entities.forceError = true;
    assert.equal(await scan.getEntitiesByKind('work'), null, 'a failed scan answers null');
    entities.forceError = false;
    await scan.putEntity('work', 'W-2', { title: 'patched' }, '', null);
    assert.equal(await scan.commit(), 'failed');
}

async function anAbortedCommitWritesNothing() {
    const { indexedDB, a, b } = twoTabs();
    await a.putEntity('work', 'W-1', { title: 'one' }, '', null);
    const lists = indexedDB.__databases.get(NAME)._stores.get('lists');
    const unit = a.unit();
    await unit.putEntity('work', 'W-1', { title: 'two' }, '', null);
    await unit.putList('folders:index', [], '', null);
    let after = 0;
    unit.afterCommit(() => { after += 1; });
    lists.failCommit = true;
    assert.equal(await unit.commit(), 'failed');
    lists.failCommit = false;
    assert.deepEqual(await valueOf(a, 'work', 'W-1'), { title: 'one' }, 'the entity write is rolled back too');
    assert.equal(await b.getList('folders:index'), null, 'and so is the list write');
    assert.equal(after, 0);
}

async function sweepsAndDeletionsInAUnit() {
    const { a, b } = twoTabs();
    await a.putEntity('work', 'W-1', { title: 'one' }, '', null);
    await a.putEntity('work', 'W-2', { title: 'two' }, '', null);
    const unit = a.unit();
    await unit.putEntity('work', 'W-1', { title: 'before the sweep' }, '', null);
    await unit.deleteEntitiesByKind('work');
    assert.deepEqual(await unit.getEntitiesByKind('work'), [], 'the unit sees its own sweep');
    await unit.putEntity('work', 'W-3', { title: 'after the sweep' }, '', null);
    assert.deepEqual((await unit.getEntitiesByKind('work')).map(row => row.value.title), ['after the sweep']);
    assert.equal(await unit.commit(), 'committed');
    assert.deepEqual((await b.getEntitiesByKind('work')).map(row => row.id), ['W-3'],
        'writes and sweeps commit in the order the unit made them');

    const drop = a.unit();
    await drop.deleteEntity('work', 'W-3');
    assert.equal(await drop.getEntity('work', 'W-3'), null);
    assert.equal(await drop.commit(), 'committed');
    assert.equal(await b.getEntity('work', 'W-3'), null);
    assert.deepEqual(await b.getEntitiesByKind('work'), [], 'a deletion mark is never served');
    await a.putList('folders:index', [], '', null);
    await a.deleteList('folders:index');
    const counts = await b.stats();
    assert.deepEqual([counts.entityCount, counts.listCount], [0, 0], 'a deletion mark is not a cached item');
}

async function updateEntityMergesWhatTheUnitRead() {
    const { a, b } = twoTabs();
    await a.putEntity('work', 'W-1', { title: 'one', n: 1 }, '', null);
    const unit = a.unit();
    await unit.updateEntity('work', 'W-1', held => Object.assign({}, held, { n: held.n + 1 }), null);
    assert.equal(await unit.commit(), 'committed');
    assert.deepEqual(await valueOf(b, 'work', 'W-1'), { title: 'one', n: 2 });
    const stale = a.unit();
    await stale.updateEntity('work', 'W-1', held => Object.assign({}, held, { n: held.n + 1 }), null);
    await b.putEntity('work', 'W-1', { title: 'other tab', n: 10 }, '', null);
    assert.equal(await stale.commit(), 'conflict', 'a merge over a value another tab replaced is decided again');
    assert.deepEqual(await valueOf(a, 'work', 'W-1'), { title: 'other tab', n: 10 });
}

async function aNewerEpochRefusesTheUnit() {
    const indexedDB = createFakeIndexedDBFactory({ ordered: true });
    const older = createPrksOfflineStore({ dbName: NAME, indexedDB, libraryEpoch: '1' });
    const newer = createPrksOfflineStore({ dbName: NAME, indexedDB, libraryEpoch: '2' });
    await newer.putEntity('work', 'W-1', { title: 'new Library' }, '', null);
    const unit = older.unit();
    await unit.putEntity('work', 'W-1', { title: 'old Library' }, '', null);
    assert.equal(await unit.commit(), 'newer');
    assert.deepEqual(await valueOf(newer, 'work', 'W-1'), { title: 'new Library' });
    assert.equal(await older.clearAll(), true, 'a page older than the cache may still clear it');
    assert.equal(await newer.getEntity('work', 'W-1'), null);
    await newer.putEntity('work', 'W-2', { title: 'new Library' }, '', null);
    assert.deepEqual(await valueOf(newer, 'work', 'W-2'), { title: 'new Library' }, 'the cache keeps its epoch');
}

async function versionsAndFences() {
    const { a, b } = twoTabs();
    assert.equal(await a.readClock(), 0, 'an empty cache starts at clock 0');
    await a.putEntity('work', 'W-1', { title: 'read' }, '', null, { start: null, cacheStart: 0 });
    const read = await b.getEntity('work', 'W-1');
    assert.equal(read.version, 1);
    assert.equal(read.fence, 0, 'a server read fences nothing');
    await a.putEntity('work', 'W-1', { title: 'ack' }, '', null);
    const acked = await b.getEntity('work', 'W-1');
    assert.deepEqual([acked.version, acked.fence], [2, 2], 'every other write fences the key');
    assert.equal(await b.readClock(), 2);
    /* A read whose request began before the fence is refused; one begun after it is written. */
    assert.equal(await a.putEntity('work', 'W-1', { title: 'older' }, '', null, { start: null, cacheStart: 1 }), false,
        'a refused read reports that it was not stored');
    assert.equal((await b.getEntity('work', 'W-1')).value.title, 'ack');
    assert.equal(await a.putEntity('work', 'W-1', { title: 'newer' }, '', null, { start: null, cacheStart: 2 }), true);
    const newer = await b.getEntity('work', 'W-1');
    assert.equal(newer.value.title, 'newer');
    assert.equal(newer.fence, 2, 'the fence stays with the key');
    assert.equal(await a.putEntity('work', 'W-1', { title: 'unknown start' }, '', null, { start: null, cacheStart: null }), false);
    assert.equal((await b.getEntity('work', 'W-1')).value.title, 'newer', 'a read with no start proves nothing after a fence');
    await a.putEntity('work', 'W-5', { title: 'never fenced' }, '', null, { start: null, cacheStart: null });
    assert.equal((await b.getEntity('work', 'W-5')).value.title, 'never fenced', 'nor needs to before one');
}

/* A read names a kind sweep its page began before the request. Another tab
 * then writes a row of that kind, and the sweep deletes it. The read is
 * still older than that write, so it is refused. */
async function aNamedSweepKeepsTheFencesOfTheRowsItDeletes() {
    const { a, b } = twoTabs();
    const mark = { start: null, cacheStart: await a.readClock(), afterSweeps: ['sweep:1'] };
    assert.equal(await b.putEntity('work', 'W-1', { title: 'ack' }, '', null), true);
    assert.equal(await a.deleteEntitiesByKind('work', 'sweep:1'), true);
    assert.equal(await a.putEntity('work', 'W-1', { title: 'stale' }, '', null, mark), false,
        'the read is older than the write the sweep deleted');
    assert.equal(await b.getEntity('work', 'W-1'), null);
    const after = { start: null, cacheStart: await a.readClock(), afterSweeps: ['sweep:1'] };
    assert.equal(await a.putEntity('work', 'W-1', { title: 'fresh' }, '', null, after), true,
        'a read begun after the write is stored');
}

async function aWriteBetweenNamedSweepsStillFences() {
    const { a, b } = twoTabs();
    const mark = { start: null, cacheStart: await a.readClock(), afterSweeps: ['sweep:1', 'sweep:2'] };
    assert.equal(await a.deleteEntitiesByKind('work', 'sweep:1'), true);
    assert.equal(await b.putEntity('work', 'W-1', { title: 'ack' }, '', null), true);
    assert.equal(await a.deleteEntitiesByKind('work', 'sweep:2'), true);
    assert.equal(await a.putEntity('work', 'W-1', { title: 'stale' }, '', null, mark), false,
        'the read is older than the write between the two sweeps');
    assert.equal(await b.getEntity('work', 'W-1'), null);
}

async function aSweptDropAnswersOnlyToTheReadsThatNameIt() {
    const { a, b } = twoTabs();
    const both = { start: null, cacheStart: await a.readClock(), afterSweeps: ['drop:1', 'sweep:1'] };
    const sweepOnly = { start: null, cacheStart: both.cacheStart, afterSweeps: ['sweep:1'] };
    assert.equal(await b.putEntity('work', 'W-1', { title: 'ack' }, '', null), true);
    assert.equal(await b.deleteEntity('work', 'W-1', 'drop:1'), true);
    assert.equal(await a.deleteEntitiesByKind('work', 'sweep:1'), true);
    assert.equal(await a.putEntity('work', 'W-1', { title: 'stale' }, '', null, sweepOnly), false,
        'a read that does not name the drop is older than it');
    assert.equal(await a.putEntity('work', 'W-1', { title: 'fresh' }, '', null, both), false,
        'a read that names both is still older than the write before the drop');
    const after = { start: null, cacheStart: await a.readClock(), afterSweeps: [] };
    assert.equal(await a.putEntity('work', 'W-1', { title: 'fresh' }, '', null, after), true);
}

async function aReadThatNamesADropAndASweepIsStored() {
    const { a, b } = twoTabs();
    const both = { start: null, cacheStart: await a.readClock(), afterSweeps: ['drop:1', 'sweep:1'] };
    assert.equal(await b.deleteEntity('work', 'W-1', 'drop:1'), true);
    assert.equal(await a.deleteEntitiesByKind('work', 'sweep:1'), true);
    assert.equal(await a.putEntity('work', 'W-1', { title: 'stale' }, '', null,
        { start: null, cacheStart: both.cacheStart, afterSweeps: ['sweep:1'] }), false,
        'a read that does not name the drop is older than it');
    assert.equal(await a.putEntity('work', 'W-1', { title: 'fresh' }, '', null, both), true,
        'a read that names both is newer than both');
}

async function aNamedSweepFencesEachRowOnlyForItself() {
    const { a, b } = twoTabs();
    const mark = { start: null, cacheStart: await a.readClock(), afterSweeps: ['sweep:1'] };
    assert.equal(await b.putEntity('work', 'W-Q', { title: 'ack' }, '', null), true);
    assert.equal(await a.deleteEntitiesByKind('work', 'sweep:1'), true);
    assert.equal(await a.putEntity('work', 'W-P', { title: 'fresh' }, '', null, mark), true,
        'a write to another row does not refuse the read');
    assert.equal(await a.putEntity('work', 'W-Q', { title: 'stale' }, '', null, mark), false,
        'a write to this row does');
    assert.equal((await b.stats()).entityCount, 1, 'deletion marks are not counted');
}

/* Two patches in one unit keep the clock of the read the first one built on. */
async function aSecondPatchInAUnitKeepsTheReadClock() {
    const { a } = twoTabs();
    await a.putEntity('work', 'W-0', { n: 0 }, '', null);
    const start = await a.readClock();
    await a.putEntity('work', 'W-1', { n: 0 }, '', null, { start: null, cacheStart: start });
    await a.putList('folders:index', [{ n: 0 }], '', null, { start: null, cacheStart: start });
    assert.equal((await a.getEntity('work', 'W-1')).readClock, start);
    const unit = a.unit();
    for (let n = 1; n <= 2; n += 1) {
        const held = await unit.getEntity('work', 'W-1');
        await unit.putEntity('work', 'W-1', { n }, '', null, null, held);
        const list = await unit.getList('folders:index');
        await unit.putList('folders:index', [{ n }], '', null, null, list);
    }
    assert.equal(await unit.commit(), 'committed');
    const work = await a.getEntity('work', 'W-1');
    assert.deepEqual([work.value.n, work.readClock], [2, start], 'the entity keeps the first read clock');
    const list = await a.getList('folders:index');
    assert.deepEqual([list.value[0].n, list.readClock], [2, start], 'the list keeps it too');
}

/* A sweep asked for at clock `since` keeps a server read begun after a later
 * commit, and deletes older reads and writes that are not reads. */
async function aSweepKeepsReadsBegunAfterItsClock() {
    const { a, b } = twoTabs();
    const read = async (kind, id) => a.putEntity(kind, id, { id }, '', null,
        { start: null, cacheStart: await a.readClock() });
    await read('work', 'W-old');
    await a.putList('folders:index', [{ id: 'old' }], '', null, { start: null, cacheStart: await a.readClock() });
    const since = await a.readClock();
    await a.putEntity('work', 'W-written', { id: 'W-written' }, '', null);
    await read('work', 'W-new');
    await b.putList('recent:index', [{ id: 'new' }], '', null, { start: null, cacheStart: await a.readClock() });
    const unit = a.unit();
    await unit.deleteEntitiesByKind('work', 'sweep:t:1', since);
    await unit.deleteList('folders:index', 'sweep:t:1', since);
    await unit.deleteList('recent:index', 'sweep:t:1', since);
    assert.equal(await unit.commit(), 'committed');
    assert.equal(await b.getEntity('work', 'W-old'), null, 'a read begun before the clock is swept');
    assert.equal(await b.getEntity('work', 'W-written'), null, 'so is a write that is not a read');
    assert.notEqual(await b.getEntity('work', 'W-new'), null, 'a read begun after a later commit stays');
    assert.equal(await b.getList('folders:index'), null);
    assert.notEqual(await b.getList('recent:index'), null, 'and so does such a list');
}

/* A read begun after the sweep's clock but answered after its commit
 * already includes the change: the sweep does not refuse it. A write after
 * the read began still does. */
async function aSweepAdmitsReadsBegunAfterItsClock() {
    const { a, b } = twoTabs();
    await a.putEntity('work', 'W-old', { id: 'W-old' }, '', null, { start: null, cacheStart: await a.readClock() });
    const since = await a.readClock();
    await a.putEntity('folder', 'X', { id: 'X' }, '', null);
    const begun = await b.readClock();
    const unit = a.unit();
    await unit.deleteEntitiesByKind('work', 'sweep:t:2', since);
    await unit.deleteList('arguments:index', 'sweep:t:2', since);
    await unit.deleteList('folders:index', 'sweep:t:2', since);
    assert.equal(await unit.commit(), 'committed');
    assert.equal(await b.getEntity('work', 'W-old'), null, 'the read before the clock is swept');
    const read = { start: null, cacheStart: begun };
    assert.equal(await b.putEntity('work', 'W-new', { id: 'W-new' }, '', null, read), true,
        'a missing entity read after the clock is stored');
    assert.equal(await b.putList('arguments:index', [{ id: 'A' }], '', null, read), true,
        'and so is a missing list');
    const early = { start: null, cacheStart: since };
    assert.equal(await b.putList('folders:index', [{ id: 'F' }], '', null, early), false,
        'a read begun at the clock is refused');
    await a.deleteList('arguments:index');
    assert.equal(await b.putList('arguments:index', [{ id: 'A' }], '', null, read), false,
        'a later deletion still fences the read');
}

/* A read names a sweep still pending in its tab; an older ACK's replay then
 * sweeps again with a cutoff before the read. The read still peels both. */
async function aReadPassesAnOlderCutoffSweep() {
    const { a, b } = twoTabs();
    const since = await a.readClock();
    await a.putEntity('folder', 'X', { id: 'X' }, '', null);
    await a.putEntity('folder', 'Y', { id: 'Y' }, '', null);
    const mark = { start: null, cacheStart: await b.readClock(), afterSweeps: ['sweep:b'] };
    assert.equal(await b.deleteEntitiesByKind('argument', 'sweep:b'), true);
    assert.equal(await b.deleteList('arguments:index', 'sweep:b'), true);
    const replay = a.unit();
    await replay.deleteEntitiesByKind('argument', 'sweep:a', since);
    await replay.deleteList('arguments:index', 'sweep:a', since);
    assert.equal(await replay.commit(), 'committed');
    assert.equal(await b.putEntity('argument', 'A', { id: 'A' }, '', null, mark), true,
        'the detail read passes the older sweep and peels its own');
    assert.equal(await b.putList('arguments:index', [{ id: 'A' }], '', null, mark), true, 'and so does the list read');
}

/* The same, but the unnamed sweep's cutoff is not before the read. */
async function aReadAnswersToANewerCutoffSweep() {
    const { a, b } = twoTabs();
    await a.putEntity('folder', 'X', { id: 'X' }, '', null);
    const mark = { start: null, cacheStart: await b.readClock(), afterSweeps: ['sweep:b'] };
    assert.equal(await b.deleteEntitiesByKind('argument', 'sweep:b'), true);
    assert.equal(await b.deleteList('arguments:index', 'sweep:b'), true);
    const since = await a.readClock();
    const later = a.unit();
    await later.deleteEntitiesByKind('argument', 'sweep:a', since);
    await later.deleteList('arguments:index', 'sweep:a', since);
    assert.equal(await later.commit(), 'committed');
    assert.equal(await b.putEntity('argument', 'A', { id: 'A' }, '', null, mark), false,
        'a sweep whose cutoff is not before the read refuses it');
    assert.equal(await b.putList('arguments:index', [{ id: 'A' }], '', null, mark), false, 'for a list too');
}

async function main() {
    await commitsAllOrNothing();
    await anotherTabsWriteIsAConflict();
    await unrelatedWritesDoNotConflict();
    await aFailedReadFailsTheUnit();
    await anAbortedCommitWritesNothing();
    await sweepsAndDeletionsInAUnit();
    await updateEntityMergesWhatTheUnitRead();
    await aSecondPatchInAUnitKeepsTheReadClock();
    await aSweepKeepsReadsBegunAfterItsClock();
    await aSweepAdmitsReadsBegunAfterItsClock();
    await aReadPassesAnOlderCutoffSweep();
    await aReadAnswersToANewerCutoffSweep();
    await aNewerEpochRefusesTheUnit();
    await versionsAndFences();
    await aNamedSweepKeepsTheFencesOfTheRowsItDeletes();
    await aWriteBetweenNamedSweepsStillFences();
    await aSweptDropAnswersOnlyToTheReadsThatNameIt();
    await aReadThatNamesADropAndASweepIsStored();
    await aNamedSweepFencesEachRowOnlyForItself();
    console.log('All ' + checks + ' offline store unit checks passed');
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
