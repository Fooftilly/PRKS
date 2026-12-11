# 4. Keep durable browser intent separate from disposable snapshots

Date: 2026-12-11

This date records the creation of this reference summary, not the original architecture decision date.

## Status

Accepted (reference summary of an existing decision; not a new ADR).

## Context

Supported offline edits must survive disconnects and reloads without losing user intent.

## Decision

Use the semantic-operation protocol, operation ledger and owning client runtime. Read caches remain rebuildable.

## Consequences

Acknowledge writes only through the established durability boundary; preserve conflict and replay semantics.

Source of truth: [PRKS architecture decision](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/local-first-sync.md). The source document owns the original decision and its status.
