# 5. Keep a single owner during the Vue migration

## Status

Accepted (reference summary of an existing decision; not a new ADR).

## Context

Vue owns the migrated interface while classic runtime ownership and typed bridges remain explicit.

## Decision

Reuse the existing workspace, route, request and durable-write owners. Move responsibilities deliberately, not by introducing duplicate state.

## Consequences

The bridge is transitional; update the documented ownership contract as a boundary moves.

Source of truth: [PRKS architecture decision](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/frontend-migration-boundaries.md). The source document owns the original decision and its status.
