#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const rootDir = path.resolve(__dirname, '../..');
const helperPath = path.join(rootDir, 'tools/pdf-viewer/src/search-commit.ts');

const runner = `
import { searchCommitScope } from ${JSON.stringify(pathToFileURL(helperPath).href)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });

function session() {
    const listeners = new Set();
    const log = [];
    let active = -1;
    let finish;
    return {
        log,
        land(index) {
            active = index;
            for (const listener of [...listeners]) listener({ index, hit: index < 0 ? null : { index } });
        },
        end(result) { finish(result); },
        listeners: () => listeners.size,
        api: {
            search: (_query, options) => new Promise((resolve) => { if (options.from === 0) log.push('from page 1'); finish = resolve; }),
            clear: () => log.push('clear'),
            getHitCount: () => 0,
            getActiveHitIndex: () => active,
            goToHit: (index, how) => log.push('goTo ' + index + (how ? ' ' + how.behavior : '')),
            revealActiveHit: (how) => log.push('reveal ' + active + (how ? ' ' + how.behavior : '')),
            onActiveHitChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        },
    };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

{
    const s = session();
    const done = searchCommitScope(s.api).searchAllPages('term').toPromise();
    s.land(0);
    check('the first hit shows before the scan ends', s.log.slice(), ['reveal 0']);
    s.land(1);
    s.end({ status: 'complete', hitCount: 40 });
    await done;
    check('the end of the scan moves nothing again', s.log, ['reveal 0']);
    check('the scan leaves no listener', s.listeners(), 0);
}
{
    const s = session();
    const done = searchCommitScope(s.api, undefined, true).searchAllPages('term').toPromise();
    s.land(0);
    s.end({ status: 'complete', hitCount: 1 });
    await done;
    check('a file that opens for a text shows its first match at once', s.log, ['from page 1', 'reveal 0 instant']);
}
{
    const s = session();
    const done = searchCommitScope(s.api).searchAllPages('term').toPromise();
    s.end({ status: 'complete', hitCount: 2 });
    await done;
    check('a finished scan without an active hit goes to the first', s.log, ['goTo 0']);
}
{
    const s = session();
    const done = searchCommitScope(s.api).searchAllPages('term').toPromise();
    s.land(-1);
    s.end({ status: 'superseded', hitCount: 0 });
    await done;
    await tick();
    check('a cleared or replaced scan moves nothing', s.log, []);
    check('a replaced scan leaves no listener', s.listeners(), 0);
}

console.log(JSON.stringify(rows));
`;

const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', runner], {
    cwd: rootDir,
    encoding: 'utf8',
});
let rows = [];
try {
    rows = JSON.parse(result.stdout || '[]');
} catch (_e) {
    rows = [];
}
let passed = 0;
let failed = 0;
if (result.status !== 0 || !rows.length) {
    failed += 1;
    console.log('FAIL  search reveal runner ' + (result.stderr || result.stdout));
}
for (const row of rows) {
    const ok = JSON.stringify(row.got) === JSON.stringify(row.want);
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + row.name + (ok ? '' : ' got=' + JSON.stringify(row.got) + ' want=' + JSON.stringify(row.want)));
}
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
