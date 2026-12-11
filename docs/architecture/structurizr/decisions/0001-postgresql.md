# 1. Use PostgreSQL as the only canonical Library database

## Status

Accepted (reference summary of an existing decision; not a new ADR).

## Context

The accepted PostgreSQL design defines the persistence and transaction boundary.

## Decision

Use PostgreSQL 18 and a single canonical relational store; the old SQLite runtime is retired.

## Consequences

Use Library-scoped transactions and row isolation. Do not introduce a second Library store.

Source of truth: [PRKS architecture decision](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/postgresql-architecture.md). The source document owns the original decision and its status.
