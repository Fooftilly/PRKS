"use strict";
/* The offline runtime's edit-base cache commands over a Map, with the
 * runtime's merge rules. run_ack_projection_write_selftest.js runs the real
 * commands, which pins the id field per kind. */
const { editBaseAfterRead, orderBaseAfterRead } = require("../../../frontend/js/sync-reconcile.js");

const ID_KEYS = {
    "argument-edit-base": "argument_id",
    "person-group-edit-base": "group_id",
    "playlist-edit-base": "playlist_id",
    "position-edit-base": "position_id",
};

/** @param {Map<string, unknown>} held keyed `kind:id` */
function editBaseCache(held) {
    return {
        prksOfflineCacheEditBase: async (kind, id, read) => {
            const key = kind + ":" + id;
            held.set(key, editBaseAfterRead(held.get(key) || null, ID_KEYS[kind], id, read));
            return true;
        },
        prksOfflineCacheOrderBase: async (id, read) => {
            const key = "playlist-order-base:" + id;
            held.set(key, orderBaseAfterRead(held.get(key) || null, id, read));
            return true;
        },
    };
}

module.exports = { editBaseCache };
