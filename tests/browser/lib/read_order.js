'use strict';
/* Read-order evidence for Node selftests, standing in for the durable queue
 * (local-store.js readWatermark / operationOrder). One counter per process:
 * `operation()` takes the next sequence, a read takes the current one. */

const FENCE = Object.freeze({ scope: 'prks-local-v2:test', epoch: '1', device: 'test-device' });
let sequence = 0;

function watermark() {
    return { ...FENCE, sequence };
}

const syncOrder = {
    readWatermark: async () => watermark(),
    operationOrder: op => op && Number.isSafeInteger(op.sequence) && op.device_id
        ? { scope: FENCE.scope, epoch: String(op.library_epoch), device: op.device_id, sequence: op.sequence }
        : null,
};

/** An operation created now, after every read so far. */
function operation(extra) {
    sequence += 1;
    return { sequence, device_id: FENCE.device, library_epoch: FENCE.epoch,
        created_at: new Date().toISOString(), ...(extra || {}) };
}

let source = syncOrder;

/* Sets the page's order source. A runtime built with its own `syncOrder`
 * option ignores it. */
function install(root) {
    source = syncOrder;
    (root || globalThis).prksSyncOrder = syncOrder;
    return syncOrder;
}

/* Orders by a real durable queue (local-store.js) instead, for a test whose
 * operations come from that queue. */
function useQueue(local, root) {
    source = { readWatermark: local.readWatermark, operationOrder: local.operationOrder };
    (root || globalThis).prksSyncOrder = source;
    return source;
}

/* A test that seeds `cache` directly models a server read finished at the
 * current queue position. The runtime always passes an order or null, so
 * only those direct seeds are stamped. */
function stamp(cache) {
    const putEntity = cache.putEntity.bind(cache);
    const putList = cache.putList.bind(cache);
    const orderFor = async order => order === undefined ? source.readWatermark() : order;
    cache.putEntity = async (kind, id, value, revision, order, basis, start, requestMark) =>
        putEntity(kind, id, value, revision, await orderFor(order), basis, start, requestMark);
    cache.putList = async (key, value, revision, order, basis, start) =>
        putList(key, value, revision, await orderFor(order), basis, start);
    return cache;
}

module.exports = { FENCE, watermark, operation, install, useQueue, stamp, syncOrder };
