# Data and workflows

## Canonical research state

A Work represents the research item. Manifestations (Versions in the UI) hold edition/version context. Assets represent managed files or external sources. People, roles, tags, folders, playlists, notes, passages, citations, concepts, positions, arguments and Research Projects enrich the research library. Use the [identity model](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/work-identity-model.md) and [Research Projects design](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/research-projects.md) for semantics. The database schema files are not a substitute for those rules.

Canonical Library rows and referenced managed objects must agree. PDF text search, thumbnails and other derived projections can be rebuilt. Browser read caches are disposable; queued user intent is not. PDF annotation metadata and page-label mappings are canonical; materialized PDF bytes may need a subsequent rebuild.

## Durable edits and offline reads

A supported edit commits intent to browser durable storage before the interface treats it as saved. The shared sync runtime sends the operation envelope with identity, dependencies and scope. The server checks admitted context, claims the operation ID and applies its handler inside a Library-scoped transaction. Duplicate operations replay the recorded result rather than apply twice. The client reconciles acknowledgements, conflicts and cache projections through the owning runtime. The service worker is not a second mutation queue.

[Protocol and synchronization invariants](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/local-first-sync.md) | [Which operations are currently durable](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/local-first-rollout-status.md).

## PDF import, annotation and background work

The Processing queue owns the managed PDF upload and import workflow. The server coordinates managed objects and canonical records. Untrusted document/image processing runs in a bounded restricted child when that processing path requires it; the parent owns publication, not the parser. Supported annotation edits use the semantic operation path and separate managed PDF materialization. Background jobs claim database leases and run domain-owned handlers; they do not create a competing state store.

[Asset identity and annotations](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/work-identity-model.md) | [Job/outbox and transaction design](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/postgresql-architecture.md).

## Backup and restore

A Library backup captures consistent canonical rows and referenced objects; a database-only dump is not a replacement for this archive. Restore stages and verifies the archive, fences writers, commits the canonical changes and schedules repair. The Library epoch prevents old browser operations and jobs from mutating the restored state. See [operator procedures](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/wiki/Storage-Backup-and-Restore.md) and [restore protocol](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/postgresql-architecture.md).
