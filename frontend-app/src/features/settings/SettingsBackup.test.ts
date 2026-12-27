import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { t } from '../../i18n'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime, type PrksI18nRuntime } from '../../i18n/runtime'
import { installLocaleReactivity } from '../../i18n/vue'
import RestoreConfirmForm from './RestoreConfirmForm.vue'
import SettingsBackup from './SettingsBackup.vue'
import SettingsMaintenance from './SettingsMaintenance.vue'
import { resetRestoreConfirm, restoreSession } from './restore-session'

const original = window.prksI18n
const mounted: VueWrapper[] = []
let runtime: PrksI18nRuntime

beforeEach(() => {
  runtime = createI18nRuntime({
    catalogs: {
      en: bundledCatalogs().en!,
      de: {
        settings: {
          backup: { unavailable: 'Sicherung nicht verfügbar.', summary: { works: 'Werke' } },
          maintenance: { textIndex: { unavailable: 'Neuaufbau nicht verfügbar.' } },
        },
      },
    },
    locales: [
      { code: 'en', nativeName: 'English', dir: 'ltr' },
      { code: 'de', nativeName: 'Deutsch', dir: 'ltr' },
    ],
    storage: null,
    languages: () => ['en-US'],
  })
  window.prksI18n = runtime
  installLocaleReactivity(runtime)
})

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  delete window.prksStageBackup
  delete window.prksReindexPdfText
  delete window.prksStartBackupProgress
  delete window.prksGetPasskey
  delete window.prksRestoreBackup
  role = 'owner'
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetRestoreConfirm()
  window.prksI18n = original
})

function mountPanel<T>(component: T): VueWrapper {
  const wrapper = mount(component as never, { attachTo: document.body })
  mounted.push(wrapper)
  return wrapper
}

it('requires a file, then clears the verified selection and returns focus to Choose file', async () => {
  window.prksStageBackup = async () => ({ token: 't1', summary: { works: 3 } })
  const wrapper = mountPanel(SettingsBackup)
  const input = wrapper.get('#prks-backup-file-input')
  const verify = wrapper.get('#prks-backup-verify-btn')
  expect(verify.attributes('disabled')).toBeDefined()
  Object.defineProperty(input.element, 'files', { value: [new File(['x'], 'research.zip')] })
  await input.trigger('change')
  await verify.trigger('click')
  await flushPromises()
  expect(wrapper.get('#prks-backup-file-label').text()).toBe('research.zip')
  expect(wrapper.get('#prks-backup-verified-panel').classes('hidden')).toBe(false)
  expect(wrapper.get('#prks-backup-summary').attributes('role')).toBe('list')
  expect(restoreSession.staged).toBe(true)
  await wrapper.get('#prks-backup-clear-btn').trigger('click')
  expect(document.activeElement?.id).toBe('prks-backup-choose-btn')
  expect(verify.attributes('disabled')).toBeDefined()
  expect(wrapper.get('#prks-backup-verified-panel').classes('hidden')).toBe(true)
  expect(restoreSession.staged).toBe(false)
  expect(wrapper.get('#prks-backup-summary').text()).toBe('')
  expect(wrapper.get('#prks-backup-restore-status').text()).toBe('')
})

it('keeps Restore unavailable if verification returns no staged token', async () => {
  window.prksStageBackup = async () => ({ token: '', summary: {} })
  const wrapper = mountPanel(SettingsBackup)
  const input = wrapper.get('#prks-backup-file-input')
  Object.defineProperty(input.element, 'files', { value: [new File(['x'], 'library.zip')] })
  await input.trigger('change')
  await wrapper.get('#prks-backup-verify-btn').trigger('click')
  await flushPromises()
  expect(wrapper.get('#prks-backup-verified-panel').classes('hidden')).toBe(true)
  expect(restoreSession.staged).toBe(false)
  expect(wrapper.get('#prks-backup-restore-status').text()).toContain('could not be verified')
})

it('repaints a verified backup summary after a language change', async () => {
  window.prksStageBackup = async () => ({ token: 't1', summary: { works: 3 } })
  const wrapper = mountPanel(SettingsBackup)
  const input = wrapper.get('#prks-backup-file-input').element
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'b.zip')] })
  await wrapper.get('#prks-backup-file-input').trigger('change')
  await wrapper.get('#prks-backup-verify-btn').trigger('click')
  await flushPromises()
  expect(wrapper.get('#prks-backup-verified-panel').text()).toContain('Works: 3')
  runtime.setPreference('de')
  await flushPromises()
  expect(wrapper.get('#prks-backup-verified-panel').text()).toContain('Werke: 3')
})

it('repaints local unavailable messages after a language change', async () => {
  const backup = mountPanel(SettingsBackup)
  const input = backup.get('#prks-backup-file-input').element
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'b.zip')] })
  await backup.get('#prks-backup-file-input').trigger('change')
  await backup.get('#prks-backup-verify-btn').trigger('click')
  const maintenance = mountPanel(SettingsMaintenance)
  await maintenance.get('#prks-reindex-pdf-text-btn').trigger('click')
  await flushPromises()
  expect(backup.get('#prks-backup-restore-status').text()).toBe('Backup API unavailable.')
  expect(maintenance.get('#prks-reindex-pdf-text-status').text()).toBe('PDF rebuild API unavailable.')
  runtime.setPreference('de')
  await flushPromises()
  expect(backup.get('#prks-backup-restore-status').text()).toBe('Sicherung nicht verfügbar.')
  expect(maintenance.get('#prks-reindex-pdf-text-status').text()).toBe('Neuaufbau nicht verfügbar.')
})

it('repaints the restore dialog status after a language change', async () => {
  const dialog = mountPanel(RestoreConfirmForm)
  restoreSession.confirmStatus = () => t('settings.backup.unavailable')
  await flushPromises()
  expect(dialog.get('#prks-restore-confirm-status').text()).toBe('Backup API unavailable.')
  runtime.setPreference('de')
  await flushPromises()
  expect(dialog.get('#prks-restore-confirm-status').text()).toBe('Sicherung nicht verfügbar.')
})

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

let role = 'owner'
const sessionAnswer = () => json({ auth_mode: 'session', library: { role } })

function serveFactors(answers: Array<Promise<Response> | Response>): void {
  const handler = vi.fn(async (url: string) => {
    if (String(url).endsWith('/api/session')) return sessionAnswer()
    if (String(url).endsWith('/api/account/step-up/options')) return json({ passkey: { challenge: 'c' } })
    if (String(url).endsWith('/api/account/step-up')) return json({ step_up_seconds_left: 300 })
    return answers.shift() ?? json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: 300 })
  })
  vi.stubGlobal('fetch', handler)
  vi.stubGlobal('prksRequest', handler)
}

function readyStream(): ReadableStreamDefaultReader<Uint8Array> {
  const line = JSON.stringify({ phase: 'ready', percent: 100, token: 'T', filename: 'b.prks-backup' }) + '\n'
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(line))
      controller.close()
    },
  }).getReader()
}

it('Stop during the step-up at the click starts no backup', async () => {
  serveFactors([json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: 0 })])
  const passkey = deferred<Record<string, unknown>>()
  window.prksGetPasskey = () => passkey.promise
  const start = vi.fn(async () => readyStream())
  window.prksStartBackupProgress = start
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  await wrapper.get('#prks-backup-cancel-btn').trigger('click')
  passkey.resolve({ id: 'cred' })
  await flushPromises()
  expect(start).not.toHaveBeenCalled()
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t('settings.backup.phase.cancelled'))
})

it('Stop during the step-up before the link opens no download', async () => {
  const atLink = deferred<Response>()
  serveFactors([json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: 300 }), atLink.promise])
  window.prksStartBackupProgress = async () => readyStream()
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  await wrapper.get('#prks-backup-cancel-btn').trigger('click')
  atLink.resolve(json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: 300 }))
  await flushPromises()
  expect(click).not.toHaveBeenCalled()
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t('settings.backup.phase.cancelled'))
})

it('Stop while the step-up time is read asks for no passkey', async () => {
  const read = deferred<Response>()
  serveFactors([read.promise])
  const getPasskey = vi.fn(async () => ({ id: 'cred' }))
  window.prksGetPasskey = getPasskey
  const start = vi.fn(async () => readyStream())
  window.prksStartBackupProgress = start
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  await wrapper.get('#prks-backup-cancel-btn').trigger('click')
  read.resolve(json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: 0 }))
  await flushPromises()
  expect(getPasskey).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t('settings.backup.phase.cancelled'))
  expect(wrapper.get('#prks-backup-download-btn').attributes('disabled')).toBeUndefined()
})

it('a passkey prompt cancelled before the link clears the progress and opens no download', async () => {
  serveFactors([
    json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: 300 }),
    json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: 0 }),
  ])
  window.prksGetPasskey = async () => { throw new DOMException('cancelled', 'NotAllowedError') }
  window.prksStartBackupProgress = async () => readyStream()
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  expect(click).not.toHaveBeenCalled()
  expect(wrapper.get('#prks-backup-progress').classes()).toContain('hidden')
  expect(wrapper.get('#prks-backup-progress-label').text()).toBe('')
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t('settings.stepUp.cancelled'))
})

it.each([
  ['at the click', [0]],
  ['before the link', [300, 0]],
])('Stop closes an open passkey prompt %s without the person dismissing it', async (_case, lefts) => {
  serveFactors(lefts.map((left) => json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null,
    step_up_seconds_left: left })))
  // A prompt that settles only when its signal aborts, as navigator.credentials.get does.
  const getPasskey = vi.fn((_options: Record<string, unknown>, signal?: AbortSignal) =>
    new Promise<Record<string, unknown>>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('closed', 'NotAllowedError')))
    }))
  window.prksGetPasskey = getPasskey
  window.prksStartBackupProgress = async () => readyStream()
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  expect(getPasskey).toHaveBeenCalledTimes(1)
  await wrapper.get('#prks-backup-cancel-btn').trigger('click')
  await flushPromises()
  expect(click).not.toHaveBeenCalled()
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t('settings.backup.phase.cancelled'))
  expect(wrapper.get('#prks-backup-download-btn').attributes('disabled')).toBeUndefined()
})

it.each([
  ['staged_lost', false],
  ['unknown_token', false],
  ['restore_failed', true],
])('a restore refused with %s keeps the verified backup only while the server holds it', async (reason, kept) => {
  window.prksStageBackup = async () => ({ token: 't1', summary: { works: 3 } })
  const restore = vi.fn(async () => {
    throw Object.assign(new Error('Refused.'), { reason })
  })
  window.prksRestoreBackup = restore
  const wrapper = mountPanel(SettingsBackup)
  const input = wrapper.get('#prks-backup-file-input').element
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'b.zip')] })
  await wrapper.get('#prks-backup-file-input').trigger('change')
  await wrapper.get('#prks-backup-verify-btn').trigger('click')
  await flushPromises()
  const dialog = mountPanel(RestoreConfirmForm)
  await dialog.get('#prks-restore-confirm-input').setValue('RESTORE')
  await dialog.get('#prks-restore-confirm-submit').trigger('click')
  await flushPromises()
  expect(wrapper.get('#prks-backup-verified-panel').classes('hidden')).toBe(!kept)
  expect(dialog.get('#prks-restore-confirm-status').text()).toBe('Refused.')
  // Restore stays offered only while the server still holds the upload.
  expect(dialog.get('#prks-restore-confirm-submit').attributes('disabled') === undefined).toBe(kept)
  await dialog.get('#prks-restore-confirm-submit').trigger('click')
  await flushPromises()
  expect(restore).toHaveBeenCalledTimes(kept ? 2 : 1)
})

function serveStepUp(reads: number[], refusal: { status: number; error: string }, at: 'read' | 'options',
  proved: () => Response = () => json({ step_up_seconds_left: 300 })): void {
  const handler = vi.fn(async (url: string) => {
    const refused = new Response(JSON.stringify({ error: refusal.error }), { status: refusal.status,
      headers: { 'Content-Type': 'application/json' } })
    if (String(url).endsWith('/api/session')) return sessionAnswer()
    if (String(url).endsWith('/api/account/step-up/options')) return at === 'options' ? refused : json({ passkey: { challenge: 'c' } })
    if (String(url).endsWith('/api/account/step-up')) return proved()
    const left = reads.shift()
    if (left === undefined) return refused
    return json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: left })
  })
  vi.stubGlobal('fetch', handler)
  vi.stubGlobal('prksRequest', handler)
}

const SIGNED_OUT = { status: 401, error: 'not_authenticated' }
const UNAVAILABLE = { status: 503, error: 'unavailable' }

it.each([
  ['signed out at the click', [], SIGNED_OUT, 'read', 'settings.account.sessionsSignedOut'],
  ['unavailable at the click', [], UNAVAILABLE, 'read', 'settings.stepUp.unavailable'],
  ['signed out after the archive is ready', [300, 0], SIGNED_OUT, 'options', 'settings.account.sessionsSignedOut'],
  ['unavailable after the archive is ready', [300, 0], UNAVAILABLE, 'options', 'settings.stepUp.unavailable'],
] as const)('a backup whose step-up is %s says so in words', async (_case, reads, refusal, at, key) => {
  serveStepUp([...reads], refusal, at)
  window.prksGetPasskey = async () => ({ id: 'cred' })
  window.prksStartBackupProgress = async () => readyStream()
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  expect(click).not.toHaveBeenCalled()
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t(key))
})

it.each([
  ['a proxy page', () => new Response('<html>Signed in</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
  ['an empty answer', () => json({})],
  ['no time left', () => json({ step_up_seconds_left: 0 })],
] as const)('a step-up after the archive is ready that answers %s opens no link', async (_case, proved) => {
  serveStepUp([300, 0], UNAVAILABLE, 'read', proved)
  window.prksGetPasskey = async () => ({ id: 'cred' })
  window.prksStartBackupProgress = async () => readyStream()
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  expect(click).not.toHaveBeenCalled()
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t('settings.stepUp.unavailable'))
})

it.each([
  [SIGNED_OUT, 'settings.account.sessionsSignedOut'],
  [UNAVAILABLE, 'settings.stepUp.unavailable'],
] as const)('a restore whose step-up answers %o says so in words', async (refusal, key) => {
  serveStepUp([], refusal, 'options')
  window.prksStageBackup = async () => ({ token: 't1', summary: { works: 3 } })
  window.prksRestoreBackup = async () => { throw new Error('step_up_required') }
  const wrapper = mountPanel(SettingsBackup)
  const input = wrapper.get('#prks-backup-file-input').element
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'b.zip')] })
  await wrapper.get('#prks-backup-file-input').trigger('change')
  await wrapper.get('#prks-backup-verify-btn').trigger('click')
  await flushPromises()
  const dialog = mountPanel(RestoreConfirmForm)
  await dialog.get('#prks-restore-confirm-input').setValue('RESTORE')
  await dialog.get('#prks-restore-confirm-submit').trigger('click')
  await flushPromises()
  expect(dialog.get('#prks-restore-confirm-status').text()).toBe(t(key))
  expect(wrapper.get('#prks-backup-verified-panel').classes('hidden')).toBe(false)
})

it('a backup whose step-up check gets a proxy error page says to try again', async () => {
  const handler = vi.fn(async (url: string) => String(url).endsWith('/api/session')
    ? sessionAnswer()
    : new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))
  vi.stubGlobal('fetch', handler)
  vi.stubGlobal('prksRequest', handler)
  window.prksStartBackupProgress = async () => readyStream()
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t('settings.stepUp.unavailable'))
})

it.each(['editor', 'reader'])('a member with the %s role is told backups are for owners and asked for no passkey', async (who) => {
  role = who
  serveFactors([json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: 180 })])
  const getPasskey = vi.fn(async () => ({ id: 'cred' }))
  window.prksGetPasskey = getPasskey
  const start = vi.fn(async () => readyStream())
  window.prksStartBackupProgress = start
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  expect(getPasskey).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t('settings.backup.ownerOnly'))
  expect(wrapper.get('#prks-backup-download-btn').attributes('disabled')).toBeUndefined()
})

it.each([
  ['a 401', () => new Response(JSON.stringify({ error: 'not_authenticated' }), { status: 401,
    headers: { 'Content-Type': 'application/json' } }), 'settings.account.sessionsSignedOut'],
  ['a 503', () => new Response(JSON.stringify({ error: 'unavailable' }), { status: 503,
    headers: { 'Content-Type': 'application/json' } }), 'settings.stepUp.unavailable'],
  ['a proxy error page', () => new Response('<html>Bad gateway</html>', { status: 502,
    headers: { 'Content-Type': 'text/html' } }), 'settings.stepUp.unavailable'],
  ['a cut-off answer', () => new Response('{"auth_mode":"session","libr', { status: 200,
    headers: { 'Content-Type': 'application/json' } }), 'settings.stepUp.unavailable'],
  ['an answer without a role', () => json({ auth_mode: 'session', library: {} }), 'settings.stepUp.unavailable'],
] as const)('a backup whose role check gets %s says so and asks for no passkey', async (_case, answer, key) => {
  const handler = vi.fn(async (url: string) => String(url).endsWith('/api/session')
    ? answer()
    : json({ passkeys: [], recovery_codes_left: 10, recovery_codes_set: null, step_up_seconds_left: 0 }))
  vi.stubGlobal('fetch', handler)
  vi.stubGlobal('prksRequest', handler)
  const getPasskey = vi.fn(async () => ({ id: 'cred' }))
  window.prksGetPasskey = getPasskey
  const start = vi.fn(async () => readyStream())
  window.prksStartBackupProgress = start
  const wrapper = mountPanel(SettingsBackup)
  await wrapper.get('#prks-backup-download-btn').trigger('click')
  await flushPromises()
  expect(getPasskey).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  expect(wrapper.get('#prks-backup-download-status').text()).toBe(t(key))
})

it('reports queue admission instead of displaying placeholder counters as finished work', async () => {
  const panel = mountPanel(SettingsMaintenance)
  const index = panel.get('#prks-reindex-pdf-text-btn')
  const status = panel.get('#prks-reindex-pdf-text-status')
  expect(panel.findAll('button')).toHaveLength(1)
  expect(panel.text()).toContain('It never changes a stored file')
  const enqueue = vi.fn()
    .mockResolvedValueOnce({ queued: true, processed: 0 })
    .mockResolvedValueOnce({ queued: false, processed: 0 })
    .mockResolvedValueOnce({ processed: 0 })
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('Try later'))
  window.prksReindexPdfText = enqueue
  await index.trigger('click')
  await flushPromises()
  expect(status.text()).toContain('Rebuild queued')
  expect(status.text()).not.toContain('0 PDFs')
  await index.trigger('click')
  await flushPromises()
  expect(status.text()).toContain('already queued')
  await index.trigger('click')
  await flushPromises()
  expect(status.get('.prks-inline-message--error').text()).toContain('could not confirm')
  await index.trigger('click')
  await flushPromises()
  expect(status.get('.prks-inline-message--error').text()).toContain('could not confirm')
  await index.trigger('click')
  await flushPromises()
  expect(status.get('.prks-inline-message--error').text()).toBe('Try later')
})
