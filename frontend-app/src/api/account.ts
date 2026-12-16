/**
 * Typed client for the signed-in account (#1781): the sign-in mode from
 * GET /api/session, and POST /api/account/password.
 * Passwords are sent once and never kept here.
 */
import { t } from '../i18n'
import { passwordRefusalMessage } from '../features/account/password-policy'
import { PrksApiError, prksApiRequest } from './http'

export type AuthMode = 'session' | 'loopback-owner'

export async function getAuthMode(signal?: AbortSignal): Promise<AuthMode> {
  const payload = await prksApiRequest('/api/session', { signal })
  const mode = (payload as { auth_mode?: unknown } | null)?.auth_mode
  if (mode !== 'session' && mode !== 'loopback-owner') {
    throw new PrksApiError(t('settings.account.loadFailed'), 200, 'invalid_response')
  }
  return mode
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

export interface AccountSession {
  id: string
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
  return { id: row.id, createdAt, lastUsedAt, expiresAt, current: row.current }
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

/** The part of `prksBrowserScope` that sign-out uses. */
export interface BrowserScopeSignOut {
  signOut?: () => Promise<unknown>
  authMode?: () => string | null
  resolve?: () => Promise<unknown>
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
