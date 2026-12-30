import { nextTick } from 'vue'
import { vi } from 'vitest'

export async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

export function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

export function owner(routeName: string) {
  return {
    tabId: 'tab-1',
    isCurrent: (generation: number) => generation === 1,
    lastResolvedRoute: { name: routeName },
  }
}

export const NOW = '2026-12-07T00:00:00Z'

export function detail(revision = 0, title = 'Late style') {
  return {
    id: 'RP-1',
    title,
    purpose: 'Adorno on Beethoven',
    description: '',
    scope: '',
    state: 'active',
    color: '',
    symbol: '',
    revision,
    created_at: NOW,
    updated_at: NOW,
    questions: [
      {
        id: 'RQ-1', parent_question_id: null, kind: 'question', statement: 'What is late style?', notes: '',
        state: 'open', resolution: '', order_index: 1, revision: 0, created_at: NOW, updated_at: NOW,
      },
      {
        id: 'RQ-2', parent_question_id: null, kind: 'open_problem', statement: 'No study of the sketches', notes: '',
        state: 'open', resolution: '', order_index: 2, revision: 0, created_at: NOW, updated_at: NOW,
      },
    ],
    links: [
      {
        id: 'RL-1', question_id: 'RQ-2', role: 'contrary', locator: 'p. 12', note: 'Reads the sketches.', revision: 0,
        target: { type: 'work', id: 'W-1', label: 'Beethoven', kind: null, project_id: null, project_title: null },
        created_at: NOW, updated_at: NOW,
      },
    ],
  }
}

export type Reply = { status: number; body: unknown }

export function fakeServer(routes: Record<string, (init: RequestInit) => Reply>) {
  const requests: { key: string; init: RequestInit }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const key = `${init.method ?? 'GET'} ${new URL(url, location.origin).pathname}`
      requests.push({ key, init })
      const route = routes[key]
      const reply = route ? route(init) : { status: 404, body: { error: 'Not found.' } }
      return new Response(JSON.stringify(reply.body), { status: reply.status })
    }),
  )
  return requests
}
