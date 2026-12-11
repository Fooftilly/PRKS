# Architecture overview

This C4 workspace maps the implemented responsibilities at revision [@REVISION@](https://github.com/Fooftilly/PRKS/commit/@REVISION@). The diagrams are deliberately curated at system, process and ownership levels. Arrows describe intended collaboration, not every static import or function call. The source and linked design documents remain authoritative.

## How to read the views

- Context: researchers, operators and optional external sources.
- Containers: browser, web, background worker, migration role, transient confined child, database and file storage. A container here means a process or store, not necessarily a Docker container.
- Browser and Web components: major ownership boundaries.
- Focused views: offline/workspace, admission/identity, durable sync, document processing, persistence/recovery, bibliographic lookup and background processing.

The model deliberately excludes planned features and transient test infrastructure. The generated source inventory and optional CodeCharta/dependency-cruiser reports show the measured source structure at the same revision. Do not infer security, test coverage or absence of dependencies from an omitted diagram edge.

## Canonical references

- [Architecture overview and code owners](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/wiki/Architecture.md)
- [HTTP server and request lifecycle](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/http-server.md)
- [Typed API contract](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/api-contract-boundary.md)
- [Database and transactions](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/postgresql-architecture.md)
- [Object storage and root binding](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/storage-architecture.md)
- [Vue/classic migration boundaries](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/frontend-migration-boundaries.md)
- [Current offline coverage](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/local-first-rollout-status.md)
