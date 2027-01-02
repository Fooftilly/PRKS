/**
 * PRKS query keys. One factory per domain; no URL strings.
 *
 * Rules:
 * - A key starts with its domain name. `prksQueryKeys.<domain>.all()` is that
 *   prefix and nothing else.
 * - A read adds segments after the prefix. The query function's parameters
 *   are the key's segments, so two reads with the same key share one request.
 * - Every online write that was sent invalidates its domain's `all()` prefix,
 *   even when it failed: a malformed or lost reply cannot prove the server
 *   did not commit. It does not edit cached rows; the server's answer stays
 *   canonical.
 * - Durable local-store operations never use these keys. They are not a
 *   replay queue, and nothing here is persisted.
 */
export const prksQueryKeys = {
  account: {
    all: () => ['account'] as const,
    authMode: () => ['account', 'auth-mode'] as const,
    libraryRole: () => ['account', 'library-role'] as const,
    sessions: () => ['account', 'sessions'] as const,
    passkeys: () => ['account', 'passkeys'] as const,
    notices: () => ['account', 'notices'] as const,
  },
  members: {
    all: () => ['members'] as const,
    list: () => ['members', 'list'] as const,
    sessions: (userId: string) => ['members', 'sessions', userId] as const,
  },
  backups: {
    all: () => ['backups'] as const,
    overview: () => ['backups', 'overview'] as const,
  },
  deploymentSettings: {
    all: () => ['deployment-settings'] as const,
    list: () => ['deployment-settings', 'list'] as const,
  },
  dictionaries: {
    all: () => ['dictionaries'] as const,
    list: () => ['dictionaries', 'list'] as const,
  },
  performanceDiagnostics: {
    all: () => ['performance-diagnostics'] as const,
    snapshot: () => ['performance-diagnostics', 'snapshot'] as const,
  },
  publishers: {
    all: () => ['publishers'] as const,
    inUse: () => ['publishers', 'in-use'] as const,
  },
  storageStatus: {
    all: () => ['storage-status'] as const,
    status: () => ['storage-status', 'status'] as const,
    use: () => ['storage-status', 'use'] as const,
  },
  projects: {
    all: () => ['projects'] as const,
    list: () => ['projects', 'list'] as const,
    detail: (projectId: string) => ['projects', 'detail', projectId] as const,
    /** `target` is `<type>:<id>`, as `projectReferenceTarget` builds it. */
    references: (target: string) => ['projects', 'references', target] as const,
  },
  noteMentions: {
    all: () => ['note-mentions'] as const,
    /** `target` is `<type>:<id>`. */
    of: (target: string) => ['note-mentions', 'of', target] as const,
  },
  mapPlaces: {
    all: () => ['map-places'] as const,
    /** `target` is `<type>:<id>`. */
    of: (target: string) => ['map-places', 'of', target] as const,
  },
  copyPlaces: {
    all: () => ['copy-places'] as const,
    list: () => ['copy-places', 'list'] as const,
  },
  notes: {
    all: () => ['notes'] as const,
    list: () => ['notes', 'list'] as const,
    search: (query: string) => ['notes', 'search', query] as const,
    detail: (noteId: string) => ['notes', 'detail', noteId] as const,
  },
  noteTemplates: {
    all: () => ['note-templates'] as const,
  },
  savedViews: {
    all: () => ['saved-views'] as const,
    list: () => ['saved-views', 'list'] as const,
    detail: (viewId: string) => ['saved-views', 'detail', viewId] as const,
  },
} as const

export type PrksQueryDomain = keyof typeof prksQueryKeys
