import { t, type LiveText } from '../i18n'
import { PrksApiError, serverExplanation } from './http'

/**
 * What a failed request tells the user: the server's explanation as sent; for
 * an HTTP answer without one, a catalog message; `offline` only when no answer came.
 */
export function requestFailureText(error: unknown, offline: LiveText): LiveText {
  const explained = serverExplanation(error)
  if (explained) return () => explained
  if (!(error instanceof PrksApiError) || error.status <= 0) return offline
  return error.code === 'invalid_response' ? () => t('common.unreadableAnswer') : () => t('common.requestFailed')
}
