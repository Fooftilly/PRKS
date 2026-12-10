/**
 * Browser side of the password policy (#1781). The server decides
 * (`backend/domain/identity/password_policy.py`); this only checks the length
 * before sending and turns the server's refusal reason into a message.
 */
import { t } from '../../i18n'

/** Keep in step with MIN_PASSWORD_CHARS on the server. */
export const MIN_PASSWORD_CHARS = 15

/** Code points, as the server counts them. */
export function passwordLength(password: string): number {
  return [...password].length
}

/** The message for a new password the browser can refuse before sending; '' when it may go. */
export function newPasswordProblem(password: string): string {
  if (!password) return t('account.password.required')
  return passwordLength(password) < MIN_PASSWORD_CHARS ? t('account.password.tooShort') : ''
}

/** The message for a server refusal reason, with or without the `password_` prefix. */
export function passwordRefusalMessage(reason: string | undefined): string {
  switch ((reason ?? '').replace(/^password_/, '')) {
    case 'empty':
    case 'required':
      return t('account.password.required')
    case 'too_short':
      return t('account.password.tooShort')
    case 'too_long':
      return t('account.password.tooLong')
    case 'common':
      return t('account.password.common')
    case 'context':
      return t('account.password.context')
    case 'unchanged':
      return t('account.password.unchanged')
    default:
      return t('account.password.invalid')
  }
}
