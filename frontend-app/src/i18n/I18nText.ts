import { defineComponent, h, type PropType, type VNodeChild } from 'vue'
import { t, type MessageKey } from './index'
import type { MessageParams } from './generated/messages'

/** Slots fill string placeholders only, so plural keys (numeric `count`) are excluded. */
export type SlotMessageKey = {
  [K in MessageKey]: [MessageParams[K]] extends [never] ? K : MessageParams[K] extends { count: number } ? never : K
}[MessageKey]

const MARK = '\u0000'

/**
 * A message with markup around some of its placeholders: each named slot
 * fills the placeholder of the same name, so the translation keeps its own
 * word order. `<I18nText keypath="a.b"><template #name><strong>…</strong></template></I18nText>`
 */
export default defineComponent({
  name: 'I18nText',
  props: {
    keypath: { type: String as PropType<SlotMessageKey>, required: true },
    tag: { type: String, default: 'span' },
  },
  setup(props, { slots }) {
    return () => {
      const names = Object.keys(slots)
      const params = Object.fromEntries(names.map((name) => [name, `${MARK}${name}${MARK}`]))
      const lookup = t as unknown as (key: MessageKey, params: Record<string, string>) => string
      const pieces = lookup(props.keypath, params).split(MARK)
      const children: VNodeChild[] = pieces.map((piece, index) => (index % 2 ? (slots[piece]?.() ?? piece) : piece))
      return h(props.tag, children)
    }
  },
})
