# 6. Use a verified Library archive and epoch fence for restore

## Status

Accepted (reference summary of an existing decision; not a new ADR).

## Context

A Library backup includes canonical relational state and referenced managed files.

## Decision

Stage and verify the archive, fence writers, restore atomically at the database boundary and advance the Library epoch.

## Consequences

Pre-restore jobs and browser intent cannot write into the restored epoch; derived work is repaired afterward.

Source of truth: [PRKS architecture decision](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/postgresql-architecture.md). The source document owns the original decision and its status.
