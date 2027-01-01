/** What a saved layout shows: its panes in their proportions, as signs and as words. */
import { formatters, t } from '../../i18n'
import { parseRoute, type ROUTE_META } from '../../routing/route-model'
import type { PersistedPaneNode, PersistedTab, PersistedWorkspace } from '../../workspace/persisted'

export type PaneSign = 'page' | 'video' | 'notes' | 'graph' | 'list' | 'record'

export interface PlanPane {
  readonly id: string
  readonly sign: PaneSign
  /** Parts of the whole, from 0 to 1. */
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

type Box = Pick<PlanPane, 'x' | 'y' | 'width' | 'height'>
const KINDS = {
  pdf: { sign: 'page', text: (count: number) => t('workspaces.plan.pdf', { count }) },
  file: { sign: 'page', text: (count: number) => t('workspaces.plan.file', { count }) },
  video: { sign: 'video', text: (count: number) => t('workspaces.plan.video', { count }) },
  notes: { sign: 'notes', text: () => t('workspaces.plan.notes') },
  graph: { sign: 'graph', text: () => t('workspaces.plan.graph') },
  list: { sign: 'list', text: (count: number) => t('workspaces.plan.list', { count }) },
  person: { sign: 'record', text: (count: number) => t('workspaces.plan.person', { count }) },
  group: { sign: 'record', text: (count: number) => t('workspaces.plan.group', { count }) },
  concept: { sign: 'record', text: (count: number) => t('workspaces.plan.concept', { count }) },
  position: { sign: 'record', text: (count: number) => t('workspaces.plan.position', { count }) },
  argument: { sign: 'record', text: (count: number) => t('workspaces.plan.argument', { count }) },
  project: { sign: 'record', text: (count: number) => t('workspaces.plan.project', { count }) },
} satisfies Record<string, { sign: PaneSign, text: (count: number) => string }>
type PaneKind = keyof typeof KINDS

const ROUTE_KINDS: Partial<Record<keyof typeof ROUTE_META, PaneKind>> = {
  'research-graph': 'graph', person: 'person', 'person-group-detail': 'group', 'concept-detail': 'concept',
  'position-detail': 'position', 'argument-detail': 'argument', 'project-detail': 'project', 'note-detail': 'notes',
}

function paneKind({ route, surface }: PersistedTab): PaneKind {
  const { name } = parseRoute(route)
  return name === 'work' ? surface ?? 'file' : ROUTE_KINDS[name] ?? 'list'
}

function boxes(node: PersistedPaneNode, box: Box): (Box & { readonly tabId: string })[] {
  if (node.type === 'leaf') return [{ ...box, tabId: node.tabId }]
  const { x, y, width, height } = box
  const [first, second] = node.axis === 'left-right'
    ? [{ ...box, width: width * node.ratio }, { ...box, x: x + width * node.ratio, width: width * (1 - node.ratio) }]
    : [{ ...box, height: height * node.ratio }, { ...box, y: y + height * node.ratio, height: height * (1 - node.ratio) }]
  return [...boxes(node.first, first), ...boxes(node.second, second)]
}

function shownPanes({ tabs, mainTabId, mode, secondaryTree, mainSplitRatio }: PersistedWorkspace) {
  const side = mode === 'tiled' ? secondaryTree : null
  const main = { x: 0, y: 0, width: side ? mainSplitRatio : 1, height: 1, tabId: mainTabId }
  const all = [main, ...(side ? boxes(side, { x: main.width, y: 0, width: 1 - main.width, height: 1 }) : [])]
  return all.flatMap(({ tabId, ...box }) => {
    const tab = tabs.find(({ id }) => id === tabId)
    return tab ? [{ ...box, id: tabId, kind: paneKind(tab) }] : []
  })
}

export function planPanes(layout: PersistedWorkspace): PlanPane[] {
  return shownPanes(layout).map(({ kind, ...pane }) => ({ ...pane, sign: KINDS[kind].sign }))
}

/** “PDF, notes and graph · 2 other tabs” */
export function planText(layout: PersistedWorkspace): string {
  const counts = new Map<PaneKind, number>()
  const panes = shownPanes(layout)
  for (const { kind } of panes) counts.set(kind, (counts.get(kind) ?? 0) + 1)
  const text = formatters().list([...counts].map(([kind, count]) => KINDS[kind].text(count)))
  const others = layout.tabs.length - panes.length
  return [text.charAt(0).toLocaleUpperCase() + text.slice(1), ...(others ? [t('workspaces.plan.others', { count: others })] : [])].join(' · ')
}
