/**
 * Typed client for the signed-in account (#1781): the sign-in mode from
 * GET /api/session, and POST /api/account/password.
 * Passwords are sent once and never kept here.
 */
import { t } from '../i18n'
import { passwordRefusalMessage } from '../features/account/password-policy'
import { PrksApiError, prksApiRequest } from './http'
import { sessionDevice, type SessionDevice } from './session-device'

export type AuthMode = 'session' | 'loopback-owner'

export async function getAuthMode(signal?: AbortSignal): Promise<AuthMode> {
  const payload = await prksApiRequest('/api/session', { signal })
  const mode = (payload as { auth_mode?: unknown } | null)?.auth_mode
  if (mode !== 'session' && mode !== 'loopback-owner') {
    throw new PrksApiError(t('settings.account.loadFailed'), 200, 'invalid_response')
  }
  return mode
}

/** The signed-in user's display name. */
export async function getAccountName(signal?: AbortSignal): Promise<string> {
  const payload = await prksApiRequest('/api/session', { signal })
  const name = (payload as { user?: { display_name?: unknown } } | null)?.user?.display_name
  return typeof name === 'string' ? name : ''
}

export type LibraryRole = 'owner' | 'editor' | 'reader'

/** This session's role in the served Library. */
export async function getLibraryRole(signal?: AbortSignal): Promise<LibraryRole> {
  const payload = await prksApiRequest('/api/session', { signal })
  const role = (payload as { library?: { role?: unknown } } | null)?.library?.role
  if (role !== 'owner' && role !== 'editor' && role !== 'reader') {
    throw new PrksApiError(t('settings.account.loadFailed'), 200, 'invalid_response')
  }
  return role
}

function refusalReason(payload: unknown): string | undefined {
  const reason = (payload as { reason?: unknown } | null)?.reason
  return typeof reason === 'string' ? reason : undefined
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await prksApiRequest('/api/account/password', {
    method: 'POST',
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
    readError: refusalReason,
  })
}

/** Which field a refused change belongs to, and its message. */
export function passwordChangeError(error: unknown): { field: 'current' | 'new' | 'form'; message: string } {
  if (!(error instanceof PrksApiError) || error.local) {
    return { field: 'form', message: t('settings.account.failed') }
  }
  if (error.status === 403 && error.message === 'current_password_invalid') {
    return { field: 'current', message: t('settings.account.currentWrong') }
  }
  if (error.status === 400 && error.message === 'password_refused') {
    return { field: 'new', message: passwordRefusalMessage(error.detail as string | undefined) }
  }
  if (error.status === 429) return { field: 'form', message: t('settings.account.tooMany') }
  if (error.status === 409) return { field: 'form', message: t('settings.account.changedElsewhere') }
  if (error.status === 401) return { field: 'form', message: t('settings.account.signedOut') }
  return { field: 'form', message: t('settings.account.failed') }
}

export interface AccountSession extends SessionDevice {
  id: string
  /** The user's own name for the device. */
  name: string | null
  createdAt: string
  lastUsedAt: string
  expiresAt: string
  current: boolean
}

function sessionRow(value: unknown): AccountSession | null {
  const row = value as Record<string, unknown> | null
  if (!row || typeof row.id !== 'string' || typeof row.current !== 'boolean') return null
  const { created_at: createdAt, last_used_at: lastUsedAt, expires_at: expiresAt } = row
  if (typeof createdAt !== 'string' || typeof lastUsedAt !== 'string' || typeof expiresAt !== 'string') return null
  const name = typeof row.name === 'string' ? row.name : null
  return { id: row.id, name, ...sessionDevice(row), createdAt, lastUsedAt, expiresAt, current: row.current }
}

/** GET /api/account/sessions: the signed-in user's live sessions, most recently used first. */
export async function listAccountSessions(signal?: AbortSignal): Promise<AccountSession[]> {
  const payload = await prksApiRequest('/api/account/sessions', { signal })
  const rows = (payload as { sessions?: unknown } | null)?.sessions
  if (!Array.isArray(rows)) throw new PrksApiError(t('settings.account.sessionsFailed'), 200, 'invalid_response', null, true)
  const sessions = rows.map(sessionRow)
  if (sessions.some((row) => row === null)) {
    throw new PrksApiError(t('settings.account.sessionsFailed'), 200, 'invalid_response', null, true)
  }
  return sessions as AccountSession[]
}

/** PATCH /api/account/sessions/<id>: the user's own name for that device. An empty name removes it. */
export async function nameAccountSession(id: string, name: string): Promise<void> {
  await prksApiRequest(`/api/account/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  })
}

/** Which place a refused name belongs to and its message. */
export function nameSessionError(error: unknown): { field: 'name' | 'form'; message: string } {
  if (error instanceof PrksApiError && !error.local) {
    if (error.status === 400) return { field: 'name', message: t('settings.sessionDevice.nameInvalid') }
    if (error.status === 404) return { field: 'form', message: t('settings.account.sessionGone') }
    if (error.status === 401) return { field: 'form', message: t('settings.account.sessionsSignedOut') }
  }
  return { field: 'form', message: t('settings.sessionDevice.nameFailed') }
}

/**
 * POST /api/account/sessions/end: sign out one session (`target` is its id) or
 * every other one (`'others'`). Resolves whether this browser was signed out.
 */
export async function endAccountSessions(
  currentPassword: string,
  target: string | 'others',
): Promise<{ ended: number; signedOut: boolean }> {
  const payload = await prksApiRequest('/api/account/sessions/end', {
    method: 'POST',
    body: JSON.stringify(
      target === 'others'
        ? { current_password: currentPassword, others: true }
        : { current_password: currentPassword, session_id: target },
    ),
  })
  const answer = payload as { ended?: unknown; signed_out?: unknown } | null
  return { ended: typeof answer?.ended === 'number' ? answer.ended : 0, signedOut: answer?.signed_out === true }
}

/** Which field a refused sign-out belongs to, and its message. */
export function endSessionsError(error: unknown): { field: 'current' | 'form'; message: string } {
  if (error instanceof PrksApiError && !error.local) {
    if (error.status === 403 && error.message === 'current_password_invalid') {
      return { field: 'current', message: t('settings.account.currentWrong') }
    }
    if (error.status === 404) return { field: 'form', message: t('settings.account.sessionGone') }
    if (error.status === 429) return { field: 'form', message: t('settings.account.tooMany') }
    if (error.status === 401) return { field: 'form', message: t('settings.account.sessionsSignedOut') }
  }
  return { field: 'form', message: t('settings.account.endFailed') }
}

export type AccountNoticeKind =
  | 'sign_in_failed'
  | 'second_step_missed'
  | 'new_device'
  | 'password_changed'
  | 'password_reset'
  | 'passkey_added'
  | 'passkey_removed'
  | 'passkeys_reset'
  | 'recovery_codes_replaced'

// Keep in step with NOTICE_KEYS in sign-in.js.
const NOTICE_KEYS = {
  sign_in_failed: 'account.notices.signInFailed',
  second_step_missed: 'account.notices.secondStepMissed',
  new_device: 'account.notices.newDevice',
  password_changed: 'account.notices.passwordChanged',
  password_reset: 'account.notices.passwordReset',
  passkey_added: 'account.notices.passkeyAdded',
  passkey_removed: 'account.notices.passkeyRemoved',
  passkeys_reset: 'account.notices.passkeysReset',
  recovery_codes_replaced: 'account.notices.recoveryCodesReplaced',
} as const satisfies Record<AccountNoticeKind, string>

export interface AccountNotice {
  kind: AccountNoticeKind
  count: number
  firstAt: string
  lastAt: string
  /** Changes on every repeat; a dismissal names it. */
  version: number
}

export interface AccountNotices {
  notices: AccountNotice[]
}

/** The message of one notice; `time` is its last occurrence, already formatted. */
export function accountNoticeText(notice: AccountNotice, time: string): string {
  return t(NOTICE_KEYS[notice.kind], { count: notice.count, time })
}

/** A notice, `'unknown'` for a kind this page does not know yet, or null when the row is malformed. */
function noticeRow(value: unknown): AccountNotice | 'unknown' | null {
  const row = value as Record<string, unknown> | null
  if (!row || typeof row.kind !== 'string') return null
  const { count, first_at: firstAt, last_at: lastAt, version } = row
  if (typeof count !== 'number' || typeof firstAt !== 'string' || typeof lastAt !== 'string') return null
  if (typeof version !== 'number') return null
  if (!Object.hasOwn(NOTICE_KEYS, row.kind)) return 'unknown'
  return { kind: row.kind as AccountNoticeKind, count, firstAt, lastAt, version }
}

/** GET /api/account/notices: what happened to the account since the user last dismissed it, newest first. */
export async function listAccountNotices(signal?: AbortSignal): Promise<AccountNotices> {
  const payload = (await prksApiRequest('/api/account/notices', { signal })) as { notices?: unknown } | null
  const rows = payload?.notices
  const parsed = Array.isArray(rows) ? rows.map(noticeRow) : [null]
  if (parsed.includes(null)) {
    throw new PrksApiError(t('account.notices.loadFailed'), 200, 'invalid_response', null, true)
  }
  // A kind added on the server before this page knows it is left out, not an error.
  return { notices: parsed.filter((row): row is AccountNotice => row !== null && row !== 'unknown') }
}

/** POST /api/account/notices/dismiss: delete the notices shown; one repeated since has a new version and stays. */
export async function dismissAccountNotices(shown: readonly AccountNotice[]): Promise<void> {
  const versions = shown.map((notice) => notice.version)
  await prksApiRequest('/api/account/notices/dismiss', { method: 'POST', body: JSON.stringify({ versions }) })
}

/** The part of `prksBrowserScope` that sign-out uses. */
export interface BrowserScopeSignOut {
  signOut?: (options?: { removeData?: boolean }) => Promise<unknown>
  authMode?: () => string | null
  trustedDevice?: () => Promise<boolean | null>
  /** The role in the Library by the last answer of the server; null without one. */
  role?: () => LibraryRole | null
  /** Reads the session again: 'same' while it still belongs to the account of this page. */
  verify?: () => Promise<string>
  /** The Library epoch that this page bound with. */
  pageEpoch?: () => string | null
  resolve?: () => Promise<unknown>
  /** The account whose data this page shows; null without one. */
  current?: () => unknown
  /** The session of this page's account ended while the page was open. */
  signedOut?: () => boolean
  subscribe?: (listener: (event: { type?: string }) => void) => () => void
}

function browserScope(): BrowserScopeSignOut | null {
  return window.prksBrowserScope ?? null
}

/** True once the page knows it signed in with a password, so Sign out applies. */
export async function canSignOut(): Promise<boolean> {
  const scope = browserScope()
  if (!scope?.resolve || !scope.authMode) return false
  try {
    await scope.resolve()
  } catch {
    return false
  }
  return scope.authMode() === 'session'
}

/**
 * 'trusted' when this browser keeps the account's data after sign-out, 'shared' when signing out must
 * remove it (#1784), null while the page has no account.
 */
export async function deviceTrust(): Promise<'trusted' | 'shared' | null> {
  const scope = browserScope()
  if (!scope?.resolve || !scope.trustedDevice) return null
  try {
    await scope.resolve()
  } catch {
    return null
  }
  let trusted: boolean | null
  try {
    trusted = await scope.trustedDevice()
  } catch {
    return null
  }
  return trusted === true ? 'trusted' : trusted === false ? 'shared' : null
}

/** Calls `listener` when the page later learns its sign-in mode, as after an offline start. */
export function onSignInModeLearned(listener: () => void): () => void {
  const unsubscribe = browserScope()?.subscribe?.((event) => {
    if (event.type === 'auth-mode') listener()
  })
  return unsubscribe ?? (() => {})
}

/**
 * Sign this browser out through the browser scope, which ends the server
 * session and retires every page of the scope, then reload to the sign-in page.
 * Every open tab may refuse first, as on any leave; false when one does, and
 * then the session is untouched.
 */
export async function signOutThisBrowser(): Promise<boolean> {
  const scope = browserScope()
  if (!scope?.signOut) throw new PrksApiError(t('shell.signOut.failed'), 0, 'unavailable', null, true)
  const commit = async () => {
    await scope.signOut?.()
    return true
  }
  const left = window.prksWorkspaceLeaveAll ? await window.prksWorkspaceLeaveAll(commit) : await commit()
  if (left) window.location.reload()
  return left
}

/** What a removal of this account's browser stores left: `kept` names what the browser may still hold. */
export interface BrowserDataRemoval {
  removed: boolean
  kept: string[]
}

/**
 * What this browser holds for the signed-in account that a removal deletes unsent, by identity and
 * content: queued changes the server has not acknowledged and recovery copies of unsaved text. A queued
 * change keeps its id when a later save merges into it, and a recovery copy keeps its id across edits, so
 * each entry also names its content. Null where it could not be read: an unknown list is never an empty one.
 */
/** What a removal deletes that the server has no copy of; null where it cannot be read. */
export interface UnsentWork {
  changes: string[] | null
  drafts: string[] | null
  workspaces: string[] | null
}

/** How a sign-out with removal ended. `changed`: unsent work appeared that the user did not see; nothing changed. */
export type SignOutRemoval =
  | { status: 'refused' }
  | { status: 'changed'; unsent: UnsentWork }
  | { status: 'done'; removal: BrowserDataRemoval }

function removalOf(result: unknown): BrowserDataRemoval {
  const removal = result && typeof result === 'object' ? (result as { removal?: unknown }).removal : null
  if (removal && typeof removal === 'object') {
    const r = removal as { removed?: unknown; kept?: unknown }
    const kept = Array.isArray(r.kept) ? r.kept.filter((name): name is string => typeof name === 'string') : []
    if (r.removed === true && kept.length === 0) return { removed: true, kept }
    return { removed: false, kept }
  }
  return { removed: false, kept: [] }
}

/**
 * True when everything unsent now, and every named workspace, was in `seen`. Where `seen` could not be read, the user agreed to delete
 * the unknown only while it stays unknown: once readable, any unsent item is shown before it is deleted.
 */
export function unsentCovered(seen: UnsentWork, now: UnsentWork): boolean {
  const covered = (before: string[] | null, after: string[] | null) =>
    before === null
      ? after === null || after.length === 0
      : after !== null && after.every((id) => before.includes(id))
  return covered(seen.changes, now.changes) && covered(seen.drafts, now.drafts) && covered(seen.workspaces, now.workspaces)
}

/**
 * Signs this browser out like `signOutThisBrowser`, then removes every store of the account from this
 * browser. `seen` is the unsent work the user was shown (`readUnsentWork`). Once every tab agreed to
 * leave, the unsent work is read again: work the user did not see ends the attempt with nothing changed.
 * Reloads to the sign-in page once everything is removed; with a store kept, the page stays signed out.
 */
export async function signOutAndRemoveData(seen: UnsentWork): Promise<SignOutRemoval> {
  const scope = browserScope()
  if (!scope?.signOut) throw new PrksApiError(t('shell.signOut.failed'), 0, 'unavailable', null, true)
  let outcome = { status: 'refused' } as SignOutRemoval
  const commit = async () => {
    const now = await readUnsentWork()
    if (!unsentCovered(seen, now)) {
      outcome = { status: 'changed', unsent: now }
      return false
    }
    outcome = { status: 'done', removal: removalOf(await scope.signOut?.({ removeData: true })) }
    return true
  }
  const left = window.prksWorkspaceLeaveAll ? await window.prksWorkspaceLeaveAll(commit) : await commit()
  if (left && outcome.status === 'done' && outcome.removal.removed) window.location.reload()
  return outcome
}

/** Unsent queue rows as op id and payload, or null when a row cannot be read. */
function pendingIds(rows: unknown, prefix: string): string[] | null {
  if (!Array.isArray(rows)) return null
  const ids: string[] = []
  for (const op of rows) {
    const row = op && typeof op === 'object' ? (op as { status?: unknown; op_id?: unknown }) : null
    if (row?.status === 'acknowledged') continue
    if (typeof row?.op_id !== 'string') return null
    ids.push(prefix + row.op_id + ':' + JSON.stringify((row as { payload?: unknown }).payload ?? null))
  }
  return ids
}

/** Pins, queued changes, and changes kept for review after a restore: all exist only in this browser. */
async function unsentChanges(): Promise<string[] | null> {
  const store = window.prksSync?.store
  if (!store?.listOperations || !store.listRestored) return null
  try {
    const [queued, restored] = await Promise.all([store.listOperations(), store.listRestored()])
    const a = pendingIds(queued, '')
    const b = pendingIds(restored, 'restored:')
    return a && b ? [...a, ...b, ...(window.prksPins?.unsent() ?? []).map((pin) => 'pin:' + pin)] : null
  } catch {
    return null
  }
}

async function recoveryCopies(): Promise<string[] | null> {
  const diagnostics = window.prksEditorRecovery?.diagnostics?.()
  if (!diagnostics) return null
  try {
    const inventory = await diagnostics.inventory()
    if (inventory.storage !== 'ok' || inventory.emergencyStorage !== 'ok') return null
    return [
      ...inventory.drafts.map((d) => ['draft', d.draftId, d.generation, d.bodyLength, d.updatedAt].join(':')),
      ...inventory.unreadable.map((r, i) =>
        r.snapshot !== null ? 'record:' + r.snapshot : ['record', r.draftId ?? String(i), r.updatedAt, r.bodyLength].join(':')),
      ...inventory.emergency.map((e) => ['key', e.key, e.draftId, e.generation, e.bodyLength, e.at].join(':')),
      ...inventory.unreadableEmergency.map((e) => ['raw', e.key, e.rawLength, e.raw].join(':')),
    ]
  } catch {
    return null
  }
}

async function savedWorkspaces(): Promise<string[] | null> {
  if (!window.prksSavedWorkspaceIds) return null
  try {
    return await window.prksSavedWorkspaceIds()
  } catch {
    return null
  }
}

export async function readUnsentWork(): Promise<UnsentWork> {
  const [changes, drafts, workspaces] = await Promise.all([unsentChanges(), recoveryCopies(), savedWorkspaces()])
  return { changes, drafts, workspaces }
}
