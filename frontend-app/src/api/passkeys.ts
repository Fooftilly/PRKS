/**
 * Typed client for the signed-in user's passkeys, recovery codes and step-up
 * (#1782): /api/account/passkeys, /api/account/recovery-codes and
 * /api/account/step-up. The WebAuthn calls go through the sign-in page's
 * codec (`window.prksGetPasskey`, `window.prksCreatePasskey`). Recovery codes
 * are returned once and never kept here.
 */
import { t } from '../i18n'
import { PrksApiError, prksApiRequest } from './http'

export interface AccountPasskey {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
}

export interface AccountFactors {
  passkeys: AccountPasskey[]
  recoveryCodesLeft: number
  /** The current set of recovery codes, named by a replacement; null when no code is left. */
  recoveryCodesSet: string | null
  stepUpSecondsLeft: number
}

type CeremonyFailure = 'passkey_unsupported' | 'passkey_cancelled' | 'passkey_exists'

/**
 * A WebAuthn call that did not finish: the person stopped it, this browser
 * cannot use passkeys here, or the authenticator already holds one of the
 * account's passkeys.
 */
export class PasskeyCeremonyError extends Error {
  readonly code: CeremonyFailure

  constructor(code: CeremonyFailure) {
    super(code)
    this.name = 'PasskeyCeremonyError'
    this.code = code
  }
}

function invalid(): PrksApiError {
  return new PrksApiError(t('settings.passkeys.failed'), 200, 'invalid_response', null, true)
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  return value as Record<string, unknown>
}

function passkey(value: unknown): AccountPasskey {
  const row = record(value)
  const { id, name, created_at: createdAt, last_used_at: lastUsedAt } = row
  if (typeof id !== 'string' || typeof name !== 'string' || typeof createdAt !== 'string') throw invalid()
  if (lastUsedAt !== null && typeof lastUsedAt !== 'string') throw invalid()
  return { id, name, createdAt, lastUsedAt }
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw invalid()
  return value
}

export type UnconfirmedChange = 'add' | 'rename' | 'remove' | 'recovery_codes'

/** A step-up could not run: the session ended (401) or PRKS could not answer (5xx). Nothing changed. */
export class StepUpUnavailable extends Error {
  readonly signedOut: boolean

  constructor(signedOut: boolean) {
    super(signedOut ? 'step_up_signed_out' : 'step_up_unavailable')
    this.name = 'StepUpUnavailable'
    this.signedOut = signedOut
  }
}

/**
 * Run one request of a step-up, or one read that decides whether to ask for
 * a passkey; a sign-out, a server failure or an unreadable answer becomes
 * {@link StepUpUnavailable}.
 */
export async function stepUpRequest<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send()
  } catch (error) {
    // An answer without a PRKS error body still carries its HTTP status; client-side failures carry 0.
    if (error instanceof PrksApiError && (error.status === 401 || error.status >= 500 || error.code === 'invalid_response')) {
      throw new StepUpUnavailable(error.status === 401)
    }
    throw error
  }
}

/**
 * A change was sent and its answer did not arrive, or was not readable: the
 * server may have made it. The list must be read again before a retry.
 */
export class ChangeUnconfirmed extends Error {
  readonly change: UnconfirmedChange

  constructor(change: UnconfirmedChange) {
    super('change_unconfirmed')
    this.name = 'ChangeUnconfirmed'
    this.change = change
  }
}

/** Send a change and read its answer; anything but a PRKS refusal or a readable answer is unconfirmed. */
async function settled<T>(change: UnconfirmedChange, send: () => Promise<unknown>, read: (answer: unknown) => T): Promise<T> {
  let answer: unknown
  try {
    answer = await send()
  } catch (error) {
    if (error instanceof PrksApiError && !error.local && error.status < 500) throw error
    throw new ChangeUnconfirmed(change)
  }
  try {
    return read(answer)
  } catch {
    throw new ChangeUnconfirmed(change)
  }
}

/** GET /api/account/passkeys. */
export async function listFactors(signal?: AbortSignal): Promise<AccountFactors> {
  const answer = record(await prksApiRequest('/api/account/passkeys', { signal }))
  if (!Array.isArray(answer.passkeys)) throw invalid()
  const set = answer.recovery_codes_set
  if (set !== null && typeof set !== 'string') throw invalid()
  return {
    passkeys: answer.passkeys.map(passkey),
    recoveryCodesLeft: count(answer.recovery_codes_left),
    recoveryCodesSet: set,
    stepUpSecondsLeft: count(answer.step_up_seconds_left),
  }
}

async function ceremony(
  run: ((options: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>) | undefined,
  options: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (typeof run !== 'function') throw new PasskeyCeremonyError('passkey_unsupported')
  try {
    return await run(record(options), signal)
  } catch (error) {
    if (error instanceof PrksApiError) throw error
    signal?.throwIfAborted()
    // excludeCredentials lists the account's passkeys: an authenticator that holds one refuses to make another.
    if (error instanceof DOMException && error.name === 'InvalidStateError') throw new PasskeyCeremonyError('passkey_exists')
    throw new PasskeyCeremonyError(window.prksPasskeyFailure?.(error) ?? 'passkey_cancelled')
  }
}

/**
 * Prove a passkey again; the session may then use the routes that need a
 * step-up for five minutes. An aborted `signal` stops it before the browser
 * prompt and before each request.
 */
export async function stepUp(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const options = record(await stepUpRequest(() =>
    prksApiRequest('/api/account/step-up/options', { method: 'POST', signal }))).passkey
  signal?.throwIfAborted()
  const credential = await ceremony(window.prksGetPasskey, options, signal)
  signal?.throwIfAborted()
  await stepUpRequest(async () => {
    const answer = record(await prksApiRequest('/api/account/step-up', {
      method: 'POST', body: JSON.stringify({ credential }), signal }))
    // A proxy page or an empty body proves nothing; the next request would meet step_up_required.
    if (count(answer.step_up_seconds_left) === 0) throw invalid()
  })
}

/** True when the server asked for a step-up: from this client, or from a classic call that throws its code. */
export function stepUpRequired(error: unknown): boolean {
  if (error instanceof PrksApiError) return !error.local && error.status === 403 && error.message === 'step_up_required'
  return error instanceof Error && error.message === 'step_up_required'
}

/** Run `action`; when the server asks for a step-up, prove a passkey and run it once more. */
export async function withStepUp<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (!stepUpRequired(error)) throw error
  }
  await stepUp()
  return action()
}

/** Seconds left of this session's step-up; null without sign-in (loopback-owner mode), where nothing is proved. */
async function stepUpSecondsLeft(signal?: AbortSignal): Promise<number | null> {
  try {
    return (await stepUpRequest(() => listFactors(signal))).stepUpSecondsLeft
  } catch (error) {
    if (error instanceof PrksApiError && !error.local && error.status === 404) return null
    throw error
  }
}

/**
 * Step up unless the session's step-up holds at least `seconds` more, for a
 * request that cannot be sent again (a download link) or that waits on the
 * browser.
 */
export async function ensureSteppedUp(seconds: number, signal?: AbortSignal): Promise<void> {
  const left = await stepUpSecondsLeft(signal)
  if (left !== null && left < seconds) await stepUp(signal)
}

// The browser's create prompt can take a while; the registration's last request must still find the step-up.
const STEP_UP_FOR_ADD_SECONDS = 120

async function registerOnce(name: string): Promise<AccountPasskey> {
  const sent = name.trim() || null
  const options = record(await prksApiRequest('/api/account/passkeys/options', {
    method: 'POST',
    body: JSON.stringify({ name: sent }),
  })).passkey
  const credential = await ceremony(window.prksCreatePasskey, options)
  return settled('add', () => prksApiRequest('/api/account/passkeys', {
    method: 'POST',
    body: JSON.stringify({ credential, name: sent }),
  }), passkey)
}

/** Renew a step-up that still holds; a holder who cannot present an earlier passkey keeps the time left. */
async function renewStepUp(): Promise<void> {
  try {
    await stepUp()
  } catch (error) {
    if (error instanceof PasskeyCeremonyError) return
    if (error instanceof PrksApiError && !error.local && error.message === 'no_passkey') return
    throw error
  }
}

/**
 * Register another passkey. With less than two minutes of step-up left, the
 * person proves a passkey first so the proof outlasts the browser prompt.
 * When the proof still runs out first, the person proves a passkey again
 * and the registration starts over, because the server spent the first
 * challenge.
 */
export async function addPasskey(name: string): Promise<AccountPasskey> {
  const left = await stepUpSecondsLeft()
  if (left === 0) await stepUp()
  else if (left !== null && left < STEP_UP_FOR_ADD_SECONDS) await renewStepUp()
  try {
    return await registerOnce(name)
  } catch (error) {
    if (!stepUpRequired(error)) throw error
  }
  await stepUp()
  return registerOnce(name)
}

export async function renamePasskey(id: string, name: string): Promise<AccountPasskey> {
  return settled('rename', () => prksApiRequest(`/api/account/passkeys/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  }), passkey)
}

export async function removePasskey(id: string): Promise<void> {
  await withStepUp(() => settled('remove', () => prksApiRequest(`/api/account/passkeys/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  }), (answer) => {
    if (record(answer).removed !== true) throw invalid()
  }))
}

export interface NewRecoveryCodes {
  codes: string[]
  /** The id of the new set; a later list read that names another set means these codes were replaced. */
  set: string
  /** Whose codes these are, for a saved copy. */
  login: string
}

function newCodes(value: unknown): NewRecoveryCodes {
  const { recovery_codes: codes, recovery_codes_set: set, login } = record(value)
  if (!Array.isArray(codes) || !codes.every((code) => typeof code === 'string') || typeof set !== 'string'
    || typeof login !== 'string') throw invalid()
  return { codes: codes as string[], set, login }
}

/**
 * Replace the set `replaces` (as the list read it); the new codes, to show
 * once. Throws {@link ChangeUnconfirmed} when the answer did not arrive.
 */
export async function newRecoveryCodes(replaces: string | null): Promise<NewRecoveryCodes> {
  return withStepUp(() => settled('recovery_codes', () => prksApiRequest('/api/account/recovery-codes', {
    method: 'POST',
    body: JSON.stringify({ replaces }),
  }), newCodes))
}

const UNCONFIRMED = {
  add: 'settings.passkeys.addLost',
  rename: 'settings.passkeys.renameLost',
  remove: 'settings.passkeys.removeLost',
  recovery_codes: 'settings.passkeys.codesLost',
} as const

const REFUSALS = {
  passkey_refused: 'settings.passkeys.refused',
  ceremony_expired: 'settings.passkeys.expired',
  last_passkey: 'settings.passkeys.lastPasskey',
  too_many_passkeys: 'settings.passkeys.tooMany',
  invalid_name: 'settings.passkeys.nameInvalid',
  not_found: 'settings.passkeys.gone',
  no_passkey: 'settings.passkeys.none',
  step_up_required: 'settings.stepUp.required',
  recovery_codes_changed: 'settings.passkeys.codesChanged',
} as const

/** The message for a refused passkey, recovery-code or step-up action. */
export function factorErrorMessage(error: unknown): string {
  if (error instanceof ChangeUnconfirmed) return t(UNCONFIRMED[error.change])
  if (error instanceof StepUpUnavailable) {
    return t(error.signedOut ? 'settings.account.sessionsSignedOut' : 'settings.stepUp.unavailable')
  }
  if (error instanceof PasskeyCeremonyError) {
    if (error.code === 'passkey_exists') return t('settings.passkeys.exists')
    return t(error.code === 'passkey_unsupported' ? 'settings.stepUp.unsupported' : 'settings.stepUp.cancelled')
  }
  if (error instanceof PrksApiError && !error.local) {
    if (Object.hasOwn(REFUSALS, error.message)) return t(REFUSALS[error.message as keyof typeof REFUSALS])
    if (error.status === 401) return t('settings.account.sessionsSignedOut')
  }
  return t('settings.passkeys.failed')
}

const STEP_UP_REFUSALS = new Set(['passkey_refused', 'ceremony_expired', 'no_passkey', 'step_up_required'])

/** The message when a step-up stopped an action, or null for any other failure. */
export function stepUpFailure(error: unknown): string | null {
  if (error instanceof PasskeyCeremonyError || error instanceof StepUpUnavailable) return factorErrorMessage(error)
  if (error instanceof PrksApiError && !error.local && STEP_UP_REFUSALS.has(error.message)) return factorErrorMessage(error)
  if (stepUpRequired(error)) return t('settings.stepUp.required')
  return null
}
