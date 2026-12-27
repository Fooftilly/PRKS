/**
 * Typed client for Library members (#1791): `/api/members` and a member's
 * sessions. Owner only. A setup code is returned once to the caller and
 * never kept here; the server decides every rule.
 */
import { t } from '../i18n'
import { PrksApiError, prksApiRequest, prksCoordinatedMutation } from './http'
import { newRequestId } from './request-id'
import { sessionDevice, type SessionDevice } from './session-device'

export type MemberRole = 'owner' | 'editor' | 'reader'
export const MEMBER_ROLES: readonly MemberRole[] = ['owner', 'editor', 'reader']

export interface Member {
  userId: string
  login: string
  displayName: string
  role: MemberRole
  disabled: boolean
  setupPending: boolean
  setupCodeExpiresAt: string | null
  you: boolean
}

export interface IssuedCode {
  code: string
  expiresAt: string | null
}

export interface MemberSession extends SessionDevice {
  id: string
  createdAt: string
  lastUsedAt: string
  expiresAt: string
}

function invalid(): PrksApiError {
  return new PrksApiError(t('settings.members.loadFailed'), 200, 'invalid_response', null, true)
}

function record(value: unknown): Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  return value as Record<string, unknown>
}

function text(row: Record<string, unknown>, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') throw invalid()
  return value
}

function parseMember(value: unknown): Member {
  const row = record(value)
  const role = row.role
  if (role !== 'owner' && role !== 'editor' && role !== 'reader') throw invalid()
  if (typeof row.disabled !== 'boolean' || typeof row.setup_pending !== 'boolean' || typeof row.you !== 'boolean') {
    throw invalid()
  }
  const expires = row.setup_code_expires_at
  if (expires !== null && typeof expires !== 'string') throw invalid()
  return {
    userId: text(row, 'user_id'),
    login: text(row, 'login'),
    displayName: text(row, 'display_name'),
    role,
    disabled: row.disabled,
    setupPending: row.setup_pending,
    setupCodeExpiresAt: expires,
    you: row.you,
  }
}

function path(userId: string, action = ''): string {
  return `/api/members/${encodeURIComponent(userId)}${action}`
}

/** The `field` of an `invalid_request` refusal. */
function refusalField(payload: unknown): unknown {
  const field = (payload as { field?: unknown } | null)?.field
  return typeof field === 'string' ? field : null
}

export async function listMembers(signal?: AbortSignal): Promise<Member[]> {
  const rows = record(await prksApiRequest('/api/members', { signal })).members
  if (!Array.isArray(rows)) throw invalid()
  return rows.map(parseMember)
}

/** Creates an account without a password; the answer carries its one-time code. */
export async function createMember(
  login: string,
  displayName: string,
  role: MemberRole,
  requestKey: string = newRequestId(),
): Promise<{ member: Member; code: IssuedCode | null }> {
  const answer = record(await prksCoordinatedMutation('/api/members', {
    body: JSON.stringify({ login, display_name: displayName || null, role }),
    readError: refusalField,
    requestKey,
  }))
  const member = parseMember(answer.member)
  const code = typeof answer.setup_code === 'string'
    ? { code: answer.setup_code, expiresAt: member.setupCodeExpiresAt }
    : null
  return { member, code }
}

/** A new one-time code with which the member chooses a password; the earlier one stops working. */
export async function issueMemberCode(userId: string, requestKey: string = newRequestId()): Promise<IssuedCode | null> {
  // A replay of the same request key answers without the code: the server never records it.
  const answer = record(await prksCoordinatedMutation(path(userId, '/setup-code'), { requestKey }))
  return typeof answer.setup_code === 'string'
    ? { code: answer.setup_code, expiresAt: text(answer, 'expires_at') }
    : null
}

export async function setMemberRole(userId: string, role: MemberRole): Promise<Member> {
  const answer = record(await prksCoordinatedMutation(path(userId), {
    method: 'PATCH', body: JSON.stringify({ role }), readError: refusalField,
  }))
  return parseMember(answer.member)
}

export async function removeMember(userId: string): Promise<void> {
  await prksCoordinatedMutation(path(userId), { method: 'DELETE' })
}

export async function setMemberDisabled(userId: string, disabled: boolean): Promise<Member> {
  return parseMember(record(await prksCoordinatedMutation(path(userId, disabled ? '/disable' : '/enable'))).member)
}

/** A member's live sessions in this Library, most recently used first. */
export async function listMemberSessions(userId: string, signal?: AbortSignal): Promise<MemberSession[]> {
  const rows = record(await prksApiRequest(path(userId, '/sessions'), { signal })).sessions
  if (!Array.isArray(rows)) throw invalid()
  return rows.map((value) => {
    const row = record(value)
    return {
      id: text(row, 'id'),
      ...sessionDevice(row),
      createdAt: text(row, 'created_at'),
      lastUsedAt: text(row, 'last_used_at'),
      expiresAt: text(row, 'expires_at'),
    }
  })
}

/** Signs out one of the member's sessions, or all of them in this Library, after the owner's password. */
export async function endMemberSessions(
  userId: string,
  currentPassword: string,
  target: string | 'all',
): Promise<number> {
  const answer = record(await prksApiRequest(path(userId, '/sessions/end'), {
    method: 'POST',
    body: JSON.stringify(
      target === 'all'
        ? { current_password: currentPassword, all: true }
        : { current_password: currentPassword, session_id: target },
    ),
  }))
  return typeof answer.ended === 'number' ? answer.ended : 0
}

const REFUSALS = {
  login_taken: 'settings.members.loginTaken',
  last_owner: 'settings.members.lastOwner',
  own_account: 'settings.members.ownAccount',
  account_shared: 'settings.members.accountShared',
  account_disabled: 'settings.members.accountDisabled',
  one_owner: 'settings.members.oneOwner',
  not_found: 'settings.members.notFound',
  membership_changed: 'settings.members.membershipChanged',
} as const

/** True when the server refused the member list to this user: another try gets the same answer. */
export function memberListRefused(error: unknown): boolean {
  return error instanceof PrksApiError && !error.local && error.status === 403
}

/** The message for a refused member change. */
export function memberErrorMessage(error: unknown): string {
  if (error instanceof PrksApiError && !error.local) {
    if (Object.hasOwn(REFUSALS, error.message)) return t(REFUSALS[error.message as keyof typeof REFUSALS])
    if (error.status === 400 && error.message === 'invalid_request') {
      return error.detail === 'login' ? t('settings.members.loginInvalid')
        : error.detail === 'display_name' ? t('settings.members.nameInvalid')
          : t('settings.members.failed')
    }
    if (error.status === 403) return t('settings.members.ownerOnly')
    if (error.status === 401) return t('settings.account.signedOut')
  }
  return t('settings.members.failed')
}

/** Which field a refused session sign-out belongs to, and its message. */
export function endMemberSessionsError(error: unknown): { field: 'current' | 'form'; message: string; memberGone?: true } {
  if (error instanceof PrksApiError && !error.local) {
    if (error.status === 403 && error.message === 'current_password_invalid') {
      return { field: 'current', message: t('settings.account.currentWrong') }
    }
    if (error.status === 404 && error.message === 'not_found') {
      return { field: 'form', message: t('settings.members.notFound'), memberGone: true }
    }
    if (error.status === 404) return { field: 'form', message: t('settings.account.sessionGone') }
    if (error.status === 409 && error.message === 'membership_changed') {
      return { field: 'form', message: t('settings.members.membershipChanged') }
    }
    if (error.status === 429) return { field: 'form', message: t('settings.account.tooMany') }
    if (error.status === 401) return { field: 'form', message: t('settings.account.sessionsSignedOut') }
  }
  return { field: 'form', message: t('settings.account.endFailed') }
}
