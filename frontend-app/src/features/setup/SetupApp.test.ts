import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SetupApp from './SetupApp.vue'
import { readSetupState, submitSetup, waitForApplication, type ApplicationAnswer } from './setup-service'

const TOKEN = 'a'.repeat(43)

type Answer = { status: number; body: unknown; headers?: Record<string, string> }
let state: string
let storage: string
let answer: Answer
let folderAnswer: Answer
let posts: Array<Record<string, unknown>>
let folderPosts: Array<Record<string, unknown>>

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

beforeEach(() => {
  state = 'unconfigured'
  storage = 'fixed'
  answer = {
    status: 200,
    body: { state: 'ready', created: true, setup_code: 'CODE-FOR-ALICE', setup_code_unavailable: false },
  }
  folderAnswer = { status: 200, body: { folder: '/srv/library', created: true, restart_required: true } }
  posts = []
  folderPosts = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST' && path === '/api/setup/storage') {
        folderPosts.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return json(folderAnswer.status, folderAnswer.body, folderAnswer.headers)
      }
      if (init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return json(answer.status, answer.body, answer.headers)
      }
      return json(200, { state, storage })
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
  delete window.prksCreateOwnerPasskey
  delete window.prksSetupMessage
})

async function mounted(
  wait: () => Promise<ApplicationAnswer | null> = async () => 'sign-in',
): Promise<{ wrapper: VueWrapper; opened: { count: number } }> {
  const opened = { count: 0 }
  const wrapper = mount(SetupApp, {
    props: { wait, openApplication: () => (opened.count += 1) },
    attachTo: document.body,
  })
  await flushPromises()
  return { wrapper, opened }
}

async function fillToReview(wrapper: VueWrapper, login = 'alice'): Promise<void> {
  await wrapper.get('#prks-setup-token').setValue(`  ${TOKEN} `)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  await wrapper.get('#prks-setup-login').setValue(login)
  await wrapper.get('#prks-setup-password').setValue('correct horse battery')
  await wrapper.get('#prks-setup-password-again').setValue('correct horse battery')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
}

async function reachPasskey(): Promise<Awaited<ReturnType<typeof mounted>>> {
  const page = await mounted()
  await fillToReview(page.wrapper)
  await page.wrapper.get('form').trigger('submit')
  await flushPromises()
  return page
}

describe('SetupApp', () => {
  it('walks token, owner and Library, review, then the passkey', async () => {
    const { wrapper, opened } = await mounted()
    expect(wrapper.text()).toContain('Step 1 of 5')
    expect(wrapper.text()).toContain('python prks_app.py admin bootstrap issue-token')
    await fillToReview(wrapper)
    expect(wrapper.text()).toContain('Step 3 of 5')
    // Defaults shown on the review: display name is the login, Library is "Library".
    expect(wrapper.get('.prks-setup__review').text()).toContain('alice')
    expect(wrapper.get('.prks-setup__review').text()).toContain('Library')
    // The one backup choice: where to make one, since PRKS does not back up on its own.
    expect(wrapper.text()).toContain('Settings → Backup → Download backup saves a backup file')
    expect(posts).toEqual([])
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(posts).toEqual([
      { token: TOKEN, login: 'alice', display_name: '', password: 'correct horse battery', library_name: 'Library' },
    ])
    expect(wrapper.text()).toContain('Step 4 of 5')
    expect(opened.count).toBe(0)
    // A page that closes now leaves the code to the sign-in page.
    expect(window.sessionStorage.getItem('prks-setup-code')).toBe('CODE-FOR-ALICE')
    expect(wrapper.text()).not.toContain('CODE-FOR-ALICE')
    wrapper.unmount()
  })

  it('shows the setup code and waits when the browser refuses to hand it over', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('refused', 'SecurityError')
    })
    const { wrapper, opened } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(opened.count).toBe(0)
    expect(wrapper.get('[data-testid="setup-code"]').text()).toBe('CODE-FOR-ALICE')
    expect(wrapper.text()).toContain('Set up with a code')
    window.prksCreateOwnerPasskey = async () => ({ ok: false, error: 'result_lost' })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    // Nothing kept the spend for the sign-in page, so this page explains it.
    expect(wrapper.text()).toContain('PRKS may have finished the setup')
    expect(opened.count).toBe(0)
    await wrapper.get('button').trigger('click')
    expect(opened.count).toBe(1)
    wrapper.unmount()
  })

  it('names every step from the start', async () => {
    const { wrapper } = await mounted()
    const items = wrapper.findAll('.prks-setup__steps-item')
    expect(items.map((item) => item.text())).toEqual([
      'Setup token', 'Owner and Library', 'Review', 'Passkey', 'Recovery codes',
    ])
    expect(items.map((item) => item.attributes('aria-current'))).toEqual(['step', undefined, undefined, undefined, undefined])
    wrapper.unmount()
  })

  it('adds the passkey with the password of step 2, then shows the recovery codes once', async () => {
    const create = vi.fn(async () => ({ ok: true as const, recoveryCodes: ['AAAA-1', 'BBBB-2'], login: 'alice' }))
    window.prksCreateOwnerPasskey = create
    const { wrapper, opened } = await reachPasskey()
    expect(wrapper.findAll('input')).toHaveLength(0)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(create).toHaveBeenCalledWith(expect.any(Function), 'CODE-FOR-ALICE', 'correct horse battery')
    expect(wrapper.text()).toContain('Step 5 of 5')
    expect(wrapper.findAll('#prks-setup-recovery-code-list li').map((item) => item.text())).toEqual(['AAAA-1', 'BBBB-2'])
    expect(opened.count).toBe(0)
    await wrapper.get('#prks-setup-recovery-codes-done').trigger('click')
    expect(opened.count).toBe(1)
    wrapper.unmount()
  })

  it('keeps the passkey step open after a refusal, and shows the code where passkeys cannot work', async () => {
    window.prksSetupMessage = (result) => `message for ${result.error}`
    const results = ['passkey_cancelled', 'passkey_unsupported']
    window.prksCreateOwnerPasskey = async () => ({ ok: false, error: results.shift()! })
    const { wrapper, opened } = await reachPasskey()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('message for passkey_cancelled')
    expect(wrapper.find('[data-testid="setup-code"]').exists()).toBe(false)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('message for passkey_unsupported')
    expect(wrapper.get('[data-testid="setup-code"]').text()).toBe('CODE-FOR-ALICE')
    expect(opened.count).toBe(0)
    wrapper.unmount()
  })

  it('names the operator command when the code no longer works', async () => {
    window.prksCreateOwnerPasskey = async () => ({ ok: false, error: 'setup_code_invalid' })
    const { wrapper, opened } = await reachPasskey()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-testid="setup-code-expired"]').exists()).toBe(true)
    expect(wrapper.find('.prks-front-page__picture').exists()).toBe(false)
    expect(wrapper.get('[data-testid="setup-reset-command"]').text()).toContain('reset-passkeys --root DATA_ROOT -- alice')
    expect(opened.count).toBe(0)
    wrapper.unmount()
  })

  it('opens the sign-in page when the answer to the passkey is lost', async () => {
    window.prksCreateOwnerPasskey = async () => ({ ok: false, error: 'result_lost' })
    const { wrapper, opened } = await reachPasskey()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(opened.count).toBe(1)
    wrapper.unmount()
  })

  it('names the operator command when the setup answer is cut off', async () => {
    const cut = vi.fn(async (_path: string, init?: RequestInit) => init?.method === 'POST'
      ? new Response('{"state": "ready", "created": tr', { status: 200, headers: { 'Content-Type': 'application/json' } })
      : json(200, { state, storage }))
    vi.stubGlobal('fetch', cut)
    const { wrapper, opened } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(opened.count).toBe(0)
    expect(wrapper.find('[data-testid="setup-code-lost"]').exists()).toBe(true)
    expect(wrapper.find('.prks-front-page__picture').exists()).toBe(false)
    expect(wrapper.get('[data-testid="setup-reset-command"]').text()).toBe(
      'python prks_app.py admin reset-passkeys --root DATA_ROOT -- alice',
    )
    expect(wrapper.get('[data-testid="setup-reset-command-testing"]').text()).toBe(
      'python prks_app.py admin reset-passkeys --root DATA_ROOT --testing -- alice',
    )
    expect(wrapper.get('[data-testid="setup-code-lost"]').text()).toContain('started PRKS with --testing')
    wrapper.unmount()
  })

  it.each([
    ['a connection reset', () => { throw new TypeError('connection reset') }],
    ['a gateway 502', () => new Response('<html>Bad Gateway</html>', { status: 502 })],
    ['a gateway 504', () => new Response('', { status: 504 })],
    ['a gateway 502 with a JSON error', () => json(502, { error: 'Bad Gateway' })],
    ['a gateway 504 with a JSON error', () => json(504, { error: 'Gateway Timeout' })],
    ['a proxy 503 with a JSON error', () => json(503, { error: 'Service Unavailable' })],
    ['a proxy 500 with a JSON error', () => json(500, { error: 'Internal Server Error' })],
    ["PRKS's own 503", () => json(503, { error: 'unavailable' })],
  ])('names the operator command when %s is followed by already_ready', async (_name, first) => {
    let attempt = 0
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json(200, { state, storage })
      attempt += 1
      if (attempt === 1) return first()
      return json(409, { error: 'already_ready' })
    }))
    const { wrapper, opened } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-testid="setup-code-lost"]').exists()).toBe(false)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(attempt).toBe(2)
    expect(opened.count).toBe(0)
    expect(wrapper.find('[data-testid="setup-code-lost"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('keeps the login of a lost submission when the next one names another', async () => {
    let attempt = 0
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json(200, { state, storage })
      attempt += 1
      if (attempt === 1) return new Response('', { status: 502 })
      return json(409, { error: 'already_ready' })
    }))
    const { wrapper } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.findAll('button').find((b) => b.text() === 'Back')!.trigger('click')
    await flushPromises()
    await wrapper.get('#prks-setup-login').setValue('alice2')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(attempt).toBe(2)
    expect(wrapper.get('[data-testid="setup-reset-command"]').text()).toBe(
      'python prks_app.py admin reset-passkeys --root DATA_ROOT -- alice',
    )
    expect(wrapper.get('[data-testid="setup-reset-command-testing"]').text()).toBe(
      'python prks_app.py admin reset-passkeys --root DATA_ROOT --testing -- alice',
    )
    expect(wrapper.get('[data-testid="setup-code-lost"]').text()).toContain(
      'The command uses the login this browser sent, alice. Check that it is the owner',
    )
    wrapper.unmount()
  })

  it('names no login when lost submissions named different logins', async () => {
    let attempt = 0
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json(200, { state, storage })
      attempt += 1
      if (attempt <= 2) return new Response('', { status: 502 })
      return json(409, { error: 'already_ready' })
    }))
    const { wrapper } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.findAll('button').find((b) => b.text() === 'Back')!.trigger('click')
    await flushPromises()
    await wrapper.get('#prks-setup-login').setValue("O'Neil")
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(attempt).toBe(3)
    expect(wrapper.get('[data-testid="setup-reset-command"]').text()).toBe(
      'python prks_app.py admin reset-passkeys --root DATA_ROOT -- OWNER_LOGIN',
    )
    expect(wrapper.get('[data-testid="setup-reset-command-testing"]').text()).toBe(
      'python prks_app.py admin reset-passkeys --root DATA_ROOT --testing -- OWNER_LOGIN',
    )
    expect(wrapper.get('[data-testid="setup-code-lost"]').text()).toContain(
      "This browser sent setup with these logins: alice, 'O'\\''Neil'. Check the login first",
    )
    wrapper.unmount()
  })

  it.each([
    [200, false],
    [401, true],
  ])('reads the session once after a lost answer and needs recovery only for a %s', async (status, lost) => {
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => init?.method === 'POST'
      ? new Response('', { status: 200 })
      : json(200, { state, storage })))
    const reads = [503, status]
    const session = vi.fn(async () => json(reads.shift() ?? 503, {})) as unknown as typeof fetch
    const sleep = vi.fn(async () => undefined)
    const { wrapper, opened } = await mounted(() => waitForApplication({ fetchImpl: session, sleep }))
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(session).toHaveBeenCalledTimes(2)
    expect(opened.count).toBe(lost ? 0 : 1)
    expect(wrapper.find('[data-testid="setup-code-lost"]').exists()).toBe(lost)
    wrapper.unmount()
  })

  it.each([
    ['a cut-off answer', '{"state": "ready", "created": tr', true],
    ['a complete answer', JSON.stringify({ state: 'ready', created: true, setup_code: 'C', setup_code_unavailable: false }), false],
  ])('names the operator command on the stuck page after %s only when the code was lost', async (_name, body, lost) => {
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) => init?.method === 'POST'
      ? new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
      : json(200, { state, storage })))
    const { wrapper, opened } = await mounted(async () => null)
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(opened.count).toBe(0)
    expect(wrapper.text()).toContain('has not opened yet')
    expect(wrapper.find('[data-testid="setup-code-lost"]').exists()).toBe(lost)
    expect(wrapper.find('[data-testid="setup-reset-command"]').exists()).toBe(lost)
    wrapper.unmount()
  })

  it('hands over no code for a loopback owner', async () => {
    answer = { status: 200, body: { state: 'ready', created: true, setup_code: null, setup_code_unavailable: false } }
    const { wrapper, opened } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(opened.count).toBe(1)
    expect(window.sessionStorage.getItem('prks-setup-code')).toBeNull()
    wrapper.unmount()
  })

  it.each([
    ["Alice O'Neil", "'Alice O'\\''Neil'"],
    ['-alice', '-alice'],
  ])('stays on the page and names the operator command for %s when no code could be issued', async (owner, argument) => {
    answer = {
      status: 200,
      body: { state: 'ready', created: true, setup_code: null, setup_code_unavailable: true },
    }
    const { wrapper, opened } = await mounted()
    await fillToReview(wrapper, owner)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(opened.count).toBe(0)
    expect(window.sessionStorage.getItem('prks-setup-code')).toBeNull()
    // One shell argument after `--`, whatever the login holds.
    expect(wrapper.get('[data-testid="setup-reset-command"]').text()).toBe(
      `python prks_app.py admin reset-passkeys --root DATA_ROOT -- ${argument}`,
    )
    expect(wrapper.get('[data-testid="setup-reset-command-testing"]').text()).toBe(
      `python prks_app.py admin reset-passkeys --root DATA_ROOT --testing -- ${argument}`,
    )
    expect(wrapper.get('[data-testid="setup-code-unavailable"]').text()).toContain('DATA_ROOT is PRKS')
    expect(wrapper.find('.prks-front-page__picture').exists()).toBe(false)
    await wrapper.get('button').trigger('click')
    expect(opened.count).toBe(1)
    wrapper.unmount()
  })

  it('refuses an empty or malformed token before leaving step 1', async () => {
    const { wrapper } = await mounted()
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('#prks-setup-token-error').text()).toBe('Enter the setup token.')
    await wrapper.get('#prks-setup-token').setValue('short')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('#prks-setup-token-error').text()).toContain('not a setup token')
    expect(wrapper.text()).toContain('Step 1 of 5')
    wrapper.unmount()
  })

  it('checks the account fields and that the passwords match', async () => {
    const { wrapper } = await mounted()
    await wrapper.get('#prks-setup-token').setValue(TOKEN)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('#prks-setup-login-error').text()).toBe('Enter a login.')
    expect(wrapper.get('#prks-setup-password-error').text()).toBe('Enter a password.')
    await wrapper.get('#prks-setup-login').setValue('alice')
    await wrapper.get('#prks-setup-password').setValue('one')
    await wrapper.get('#prks-setup-password-again').setValue('two')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('#prks-setup-password-error').text()).toBe('Use at least 15 characters.')
    await wrapper.get('#prks-setup-password').setValue('one long passphrase')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('#prks-setup-password-error').text()).toBe('')
    expect(wrapper.get('#prks-setup-password-again-error').text()).toBe('The two passwords differ.')
    expect(wrapper.text()).toContain('Step 2 of 5')
    wrapper.unmount()
  })

  it('returns to the token step when the server refuses the token', async () => {
    answer = { status: 403, body: { error: 'bootstrap_token_invalid' } }
    const { wrapper, opened } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Step 1 of 5')
    expect(wrapper.get('#prks-setup-token-error').text()).toContain('not valid')
    expect(opened.count).toBe(0)
    wrapper.unmount()
  })

  it('keeps the review open with the reason for other refusals', async () => {
    answer = { status: 429, body: { error: 'too_many_attempts' }, headers: { 'Retry-After': '30' } }
    const { wrapper } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Try again in 30 seconds.')
    expect(wrapper.text()).toContain('Step 3 of 5')
    // The button is usable again for a retry.
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('names a field the server refused and returns to it', async () => {
    answer = { status: 400, body: { error: 'invalid_request', field: 'library_name', reason: 'too_long' } }
    const { wrapper } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Step 2 of 5')
    expect(wrapper.get('#prks-setup-library-error').text()).toBe('This Library name is too long.')
    wrapper.unmount()
  })

  it('says a refused name cannot be used when it is not too long', async () => {
    answer = { status: 400, body: { error: 'invalid_request', field: 'display_name', reason: 'invalid' } }
    const { wrapper } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('#prks-setup-display-name-error').text()).toBe('This display name cannot be used.')
    expect(wrapper.get('#prks-setup-display-name').attributes('aria-describedby')).toContain(
      'prks-setup-display-name-error',
    )
    wrapper.unmount()
  })

  it.each([
    ['common', 'This password is on a list of breached passwords. Choose another.'],
    ['context', 'This password is too close to the login, a name or PRKS. Choose another.'],
    ['invalid', 'This password cannot contain control characters such as a tab or a line break.'],
  ])('returns to a password the server refuses as %s', async (reason, message) => {
    answer = { status: 400, body: { error: 'invalid_request', field: 'password', reason } }
    const { wrapper } = await mounted()
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Step 2 of 5')
    expect(wrapper.get('#prks-setup-password-error').text()).toBe(message)
    wrapper.unmount()
  })

  it('opens the application when setup is already done', async () => {
    state = 'ready'
    const { wrapper, opened } = await mounted()
    expect(opened.count).toBe(1)
    expect(posts).toEqual([])
    wrapper.unmount()
  })

  it('says an earlier setup did not finish', async () => {
    state = 'bootstrapping'
    const { wrapper } = await mounted()
    expect(wrapper.text()).toContain('An earlier setup did not finish')
    wrapper.unmount()
  })

  it('offers a retry when PRKS does not answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network') }))
    const { wrapper } = await mounted()
    expect(wrapper.text()).toContain('PRKS did not answer')
    wrapper.unmount()
  })

  it('says when the application did not open after setup', async () => {
    const { wrapper, opened } = await mounted(async () => null)
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('has not opened yet')
    expect(opened.count).toBe(0)
    wrapper.unmount()
  })
})

describe('choosing the Library folder (#720)', () => {
  it('offers no folder choice when the host sets the folder', async () => {
    const { wrapper } = await mounted()
    expect(wrapper.find('#prks-setup-folder').exists()).toBe(false)
    wrapper.unmount()
  })

  it('chooses a folder with the token, then asks for a restart', async () => {
    storage = 'choosable'
    const { wrapper } = await mounted()
    expect(wrapper.find('#prks-setup-folder').exists()).toBe(true)
    await wrapper.get('#prks-setup-folder-path').setValue(' /srv/library ')
    // The token comes first: nothing is sent without one.
    await wrapper.get('#prks-setup-folder button').trigger('click')
    await flushPromises()
    expect(folderPosts).toHaveLength(0)
    expect(wrapper.text()).toContain('Enter the setup token.')
    await wrapper.get('#prks-setup-token').setValue(TOKEN)
    await wrapper.get('#prks-setup-folder button').trigger('click')
    await flushPromises()
    expect(folderPosts).toEqual([{ token: TOKEN, folder: '/srv/library' }])
    expect(wrapper.get('#prks-setup-heading').text()).toBe('Restart PRKS')
    expect(wrapper.get('#prks-setup-chosen-folder').text()).toBe('/srv/library')
    expect(posts).toHaveLength(0)
    wrapper.unmount()
  })

  it('shows why a folder was refused and stays on the token step', async () => {
    storage = 'choosable'
    folderAnswer = {
      status: 409,
      body: { error: 'storage_refused', reason: 'open_another_library_refused', message: 'That folder already holds a Library paired with a database.' },
    }
    const { wrapper } = await mounted()
    await wrapper.get('#prks-setup-token').setValue(TOKEN)
    await wrapper.get('#prks-setup-folder-path').setValue('/srv/other')
    await wrapper.get('#prks-setup-folder button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('That folder already holds a Library paired with a database.')
    expect(wrapper.find('#prks-setup-token').exists()).toBe(true)
    wrapper.unmount()
  })

  it('opens on the restart notice when a folder was already chosen', async () => {
    storage = 'restart_required'
    const { wrapper } = await mounted()
    expect(wrapper.get('#prks-setup-heading').text()).toBe('Restart PRKS')
    expect(wrapper.find('.prks-front-page__picture').exists()).toBe(false)
    wrapper.unmount()
  })

  it('goes to the restart notice when setup is refused for a pending restart', async () => {
    answer = { status: 409, body: { error: 'restart_required' } }
    const { wrapper } = await mounted()
    expect(wrapper.find('.prks-front-page__picture').exists()).toBe(true)
    await fillToReview(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('#prks-setup-heading').text()).toBe('Restart PRKS')
    expect(wrapper.find('.prks-front-page__picture').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('setup service', () => {
  it('reads only known states', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { state: 'other' })))
    expect(await readSetupState()).toBeNull()
    vi.stubGlobal('fetch', vi.fn(async () => json(503, { error: 'unavailable' })))
    expect(await readSetupState()).toBeNull()
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { state: 'bootstrapping' })))
    expect(await readSetupState()).toEqual({ state: 'bootstrapping', storage: 'fixed' })
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { state: 'unconfigured', storage: 'choosable' })))
    expect(await readSetupState()).toEqual({ state: 'unconfigured', storage: 'choosable' })
  })

  it('maps an unreachable server and a body without a code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network') }))
    const input = { token: TOKEN, login: 'a', displayName: '', password: 'p', libraryName: '' }
    expect(await submitSetup(input)).toEqual({ ok: false, error: 'unreachable' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 502 })))
    expect(await submitSetup(input)).toMatchObject({ ok: false, error: 'unavailable' })
  })

  it('reports a success answer it cannot read as lost, never as a null code', async () => {
    const input = { token: TOKEN, login: 'a', displayName: '', password: 'p', libraryName: '' }
    for (const body of ['{"state": "ready", "cre', '', '{"state": "ready", "created": true}', '[]']) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })))
      expect(await submitSetup(input), body).toEqual({ ok: false, error: 'result_lost' })
    }
    vi.stubGlobal('fetch', vi.fn(async () => json(200,
      { state: 'ready', created: true, setup_code: null, setup_code_unavailable: false })))
    expect(await submitSetup(input)).toEqual({ ok: true, created: true, setupCode: null, codeUnavailable: false })
  })

  it('waits for the application to answer its session read', async () => {
    const statuses = [503, 503, 401]
    const fetchImpl = vi.fn(async () => {
      const status = statuses.shift()
      if (status === undefined) throw new TypeError('gone')
      return json(status, {})
    }) as unknown as typeof fetch
    const sleep = vi.fn(async () => undefined)
    expect(await waitForApplication({ fetchImpl, sleep })).toBe('sign-in')
    expect(sleep).toHaveBeenCalledTimes(2)
    const open = vi.fn(async () => json(200, {})) as unknown as typeof fetch
    expect(await waitForApplication({ fetchImpl: open, sleep })).toBe('open')
    const down = vi.fn(async () => { throw new TypeError('down') }) as unknown as typeof fetch
    expect(await waitForApplication({ fetchImpl: down, sleep, maxAttempts: 3 })).toBeNull()
  })

  it('gives up a hanging handoff request and tries again', async () => {
    let calls = 0
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      calls += 1
      if (calls > 1) return Promise.resolve(json(401, {}))
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }) as unknown as typeof fetch
    const sleep = vi.fn(async () => undefined)
    expect(await waitForApplication({ fetchImpl, sleep, timeoutMs: 5 })).toBe('sign-in')
    expect(calls).toBe(2)
  })
})

describe('SetupApp literals', () => {
  it('keeps DATA_ROOT unchanged in a translated token help', async () => {
    window.prksI18n!.setPreference('en-XA')
    try {
      const { wrapper } = await mounted()
      const help = wrapper.text()
      expect(help).toContain('⟦')
      expect(help.match(/DATA_ROOT/g)?.length).toBeGreaterThanOrEqual(2)
      wrapper.unmount()
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })
})
