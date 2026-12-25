'use strict';
/* The clock of lib/virtual_time.js. Every selftest that installs it relies on
 * these rules, so a mistake here could hide a failure there. */
const strict = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const realNow = Date.now;
require('./lib/virtual_time.js').installVirtualTime();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const turns = async (count) => {
    for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function main() {
    const began = realNow();
    const start = Date.now();

    const fired = [];
    setTimeout((name) => fired.push(name), 30, 'late');
    setTimeout(() => fired.push('early'), 10);
    setTimeout(() => fired.push('early, set later'), 10);
    const cleared = setTimeout(() => fired.push('cleared'), 5);
    clearTimeout(cleared);
    await sleep(3600000);
    strict.deepEqual(fired, ['early', 'early, set later', 'late']);
    strict.equal(Date.now() - start, 3600000);
    strict.equal(new Date().getTime(), Date.now());
    strict.equal(new Date(5).getTime(), 5);
    strict.ok(new Date() instanceof Date);

    // A deadline waits for work that is still running, however many turns it takes.
    let outcome = await Promise.race([turns(500).then(() => 'work'), sleep(1).then(() => 'deadline')]);
    strict.equal(outcome, 'work');
    // File work waits behind slow jobs here, as on a machine under load.
    const fileWork = {
        read: () => fs.promises.readFile(__filename),
        'callback read': () => new Promise((resolve) => fs.readFile(__filename, resolve)),
        close: async (handle) => handle.close(),
    };
    for (const [name, work] of Object.entries(fileWork)) {
        const handle = await fs.promises.open(__filename);
        for (let i = 0; i < 8; i++) crypto.pbkdf2('p', 's', 20000, 64, 'sha512', () => {});
        outcome = await Promise.race([work(handle).then(() => name), sleep(1).then(() => 'deadline')]);
        strict.equal(outcome, name);
        await handle.close();
    }
    outcome = await Promise.race([new Promise(() => {}), sleep(1).then(() => 'deadline')]);
    strict.equal(outcome, 'deadline');

    // A loop of zero delays still reaches a time limit.
    const limit = Date.now() + 50;
    while (Date.now() < limit) await sleep(0);

    const beats = [];
    const beat = setInterval(() => beats.push(Date.now()), 100);
    await sleep(350);
    clearInterval(beat);
    await sleep(1000);
    strict.deepEqual(beats.map((at) => at - beats[0]), [0, 100, 200]);

    let cancelled = true;
    clearImmediate(setImmediate(() => { cancelled = false; }));
    await sleep(1);
    strict.ok(cancelled);

    strict.ok(realNow() - began < 30000, 'the clock waited for real time');
    setTimeout(() => { throw new Error('an unreferenced timer kept the process open'); }, 1000).unref();
    console.log('Virtual time checks passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
