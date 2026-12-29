import { computed, nextTick, ref, shallowRef, watch, type Ref } from 'vue'
import { newDomId } from '../../components/dom-id'
import { bangChoices, completeBang, type Bang, type BangChoices } from './bangs'

/** The list that a typed "!" opens under a search field. The focus stays in the field. */
export function useBangList(input: Readonly<Ref<HTMLInputElement | null>>, text: Ref<string>) {
  const id = newDomId()
  const open = shallowRef<BangChoices | null>(null)
  const active = ref(0)
  /** The "!" whose list Escape closed: it opens again with the next one. */
  let dismissed: number | null = null

  const choices = computed(() => open.value?.choices ?? [])
  const optionId = (at: number): string => `${id}-${at}`
  const field = computed(() => ({
    role: 'combobox',
    'aria-autocomplete': 'list' as const,
    'aria-expanded': !!open.value,
    'aria-controls': id,
    'aria-activedescendant': open.value ? optionId(active.value) : undefined,
  }))

  function look(): void {
    const el = input.value
    const found = el && el.selectionStart === el.selectionEnd ? bangChoices(el.value, el.selectionEnd ?? undefined) : null
    if (found?.start !== dismissed) dismissed = null
    const next = found && dismissed === null ? found : null
    if (next?.choices.map(({ kind }) => kind).join() !== open.value?.choices.map(({ kind }) => kind).join()) active.value = 0
    open.value = next
  }

  function close(): void {
    open.value = null
  }

  function choose(bang: Bang): void {
    const el = input.value
    if (!el || !open.value) return
    const next = completeBang(el.value, el.selectionEnd ?? el.value.length, open.value.start, bang)
    close()
    text.value = next.text
    void nextTick(() => {
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
    })
  }

  /** True when the key was for the list. */
  function onKeydown(event: KeyboardEvent): boolean {
    if (!open.value || event.isComposing) return false
    const last = choices.value.length - 1
    if (event.key === 'ArrowDown') active.value = active.value < last ? active.value + 1 : 0
    else if (event.key === 'ArrowUp') active.value = active.value ? active.value - 1 : last
    else if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) choose(choices.value[active.value]!)
    else if (event.key === 'Escape') {
      dismissed = open.value.start
      close()
    } else return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }

  // A new search or a reset replaces the text without a key.
  watch(text, (now) => {
    if (now !== input.value?.value) close()
  }, { flush: 'post' })

  return { id, open, active, choices, optionId, field, look, close, choose, onKeydown }
}

export type BangList = ReturnType<typeof useBangList>
