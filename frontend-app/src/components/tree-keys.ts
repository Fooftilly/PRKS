import { computed, inject, provide, ref, type InjectionKey, type Ref } from 'vue'

/** One row of a tree whose rows are links. A collapsed row keeps its children mounted. */
export interface TreeRow {
  readonly id: string
  readonly selected?: boolean
  readonly collapsed: boolean
  readonly children: readonly TreeRow[]
}

const tabStopKey: InjectionKey<Readonly<Ref<string>>> = Symbol('tree tab stop')
const TYPE_AHEAD_MS = 600

function shownRows(rows: readonly TreeRow[]): TreeRow[] {
  return rows.flatMap((row) => [row, ...(row.collapsed ? [] : shownRows(row.children))])
}

/**
 * The W3C navigation tree pattern: the arrow keys, Home, End and letters move
 * between the shown rows, and only one row is a Tab stop.
 * https://www.w3.org/WAI/ARIA/apg/patterns/treeview/examples/treeview-navigation/
 */
export function useTreeKeys(rows: () => readonly TreeRow[], toggle: (id: string) => void) {
  const lastFocused = ref('')
  const tabStop = computed(() => {
    const shown = shownRows(rows())
    return (shown.find((row) => row.id === lastFocused.value) ?? shown.find((row) => row.selected) ?? shown[0])?.id ?? ''
  })
  provide(tabStopKey, tabStop)

  let typed = ''
  let typedAt = 0

  function typeAhead(items: readonly HTMLElement[], index: number, event: KeyboardEvent): HTMLElement | undefined {
    typed = (event.timeStamp - typedAt < TYPE_AHEAD_MS ? typed : '') + event.key.toLocaleLowerCase()
    typedAt = event.timeStamp
    // Another first letter moves on. A longer text can still match the current row.
    const start = typed.length > 1 ? index : index + 1
    return [...items.slice(start), ...items.slice(0, start)]
      .find((item) => (item.dataset.treeLabel ?? '').toLocaleLowerCase().startsWith(typed))
  }

  function onKeydown(event: KeyboardEvent): void {
    const tree = event.currentTarget
    if (!(tree instanceof HTMLElement) || !(event.target instanceof HTMLElement)) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const items = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter((item) => !item.closest('[inert]'))
    const index = items.indexOf(event.target)
    if (index < 0) return
    const item = items[index]
    const open = item.getAttribute('aria-expanded')
    // A filtered tree shows every match, so its rows have nothing to toggle.
    const canToggle = !!item.dataset.treeToggle
    let next: HTMLElement | undefined
    switch (event.key) {
      case 'ArrowDown': next = items[index + 1]; break
      case 'ArrowUp': next = items[index - 1]; break
      case 'Home': next = items[0]; break
      case 'End': next = items[items.length - 1]; break
      case 'ArrowRight':
        if (open === 'false' && canToggle) toggle(item.dataset.treeToggle ?? '')
        else if (open === 'true') next = items[index + 1]
        break
      case 'ArrowLeft':
        if (open === 'true' && canToggle) toggle(item.dataset.treeToggle ?? '')
        else next = items.slice(0, index).reverse().find((above) => Number(above.ariaLevel) < Number(item.ariaLevel))
        break
      case ' ':
        item.click()
        break
      default:
        // The page's own shortcuts: find on this page, and the list of shortcuts.
        if (event.key.length !== 1 || event.key === '/' || event.key === '?') return
        next = typeAhead(items, index, event)
    }
    if (event.key.length > 1) typed = ''
    event.preventDefault()
    next?.focus()
  }

  function onFocusin(event: FocusEvent): void {
    const id = event.target instanceof HTMLElement ? event.target.dataset.treeRow : undefined
    if (id) lastFocused.value = id
  }

  return { onKeydown, onFocusin }
}

export function useTreeTabStop(): Readonly<Ref<string>> {
  return inject(tabStopKey, ref(''))
}
