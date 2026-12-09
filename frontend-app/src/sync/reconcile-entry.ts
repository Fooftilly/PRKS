/**
 * Classic-script entry. The maintainer build emits `frontend/js/sync-reconcile.js`
 * as the global `prksSyncReconcile`, which every durable family's ACK merge uses.
 * No Vue mount, Pinia, or Vue Router.
 */
export {
  acknowledgeEditBase,
  advanceEditBase,
  adoptFresh,
  applyOwnerAck,
  awaitedEditOps,
  carryObservation,
  compareRevisions,
  decideAck,
  editBaseAfterRead,
  entityKey,
  fieldAckOf,
  isRevision,
  newerEditBase,
  observe,
  observedOrder,
  overlay,
  pendingFor,
  pinEditBase,
  pinnedEdits,
  orderBaseAfterRead,
  orderOf,
  planAck,
  readBefore,
  settleEditBase,
} from './reconcile'
