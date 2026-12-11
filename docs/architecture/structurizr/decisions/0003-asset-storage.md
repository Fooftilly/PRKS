# 3. Separate logical asset identity from physical storage

Date: 2026-12-11

This date records the creation of this reference summary, not the original architecture decision date.

## Status

Accepted (reference summary of an existing decision; not a new ADR).

## Context

The accepted storage architecture and Work identity decisions separate identity from location (#311/#60).

## Decision

Resolve managed objects through storage keys and the storage backend; retain local filesystem support.

## Consequences

Canonical records reference managed objects; relocation and backup/restore must preserve pairing.

Source of truth: [PRKS architecture decision](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/storage-architecture.md). The source document owns the original decision and its status.
