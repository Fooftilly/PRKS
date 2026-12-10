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
