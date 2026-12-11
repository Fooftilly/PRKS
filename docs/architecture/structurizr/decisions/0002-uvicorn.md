# 2. Use Uvicorn and the typed request layer

Date: 2026-12-11

This date records the creation of this reference summary, not the original architecture decision date.

## Status

Accepted (reference summary of an existing decision; not a new ADR).

## Context

The accepted HTTP server design replaces the old standard-library HTTP server (#1329/#1330).

## Decision

Use Uvicorn ASGI with bounded request execution and the existing typed dispatch and route table.

## Consequences

Transport concerns stay separate from domain mutation ownership.

Source of truth: [PRKS architecture decision](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/http-server.md). The source document owns the original decision and its status.
