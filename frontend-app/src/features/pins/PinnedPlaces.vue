<script setup lang="ts">
import { draggable, dropTargetForElements } from '@atlaskit/pragmatic-drag-and-drop/element/adapter'
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot } from 'reka-ui'
import { nextTick, onUnmounted, ref, shallowRef, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { t } from '../../i18n'
import LookIcon from '../looks/LookIcon.vue'
import { pinHash, pinIcon, pinKey, pinned, samePin, type Pin } from './pins'

defineProps<{ currentHref: string | null }>()

const list = ref<HTMLElement | null>(null)
const menu = shallowRef<{ pin: Pin; at: HTMLElement } | null>(null)
const dragged = ref<string | null>(null)
/** Where a drop goes: before the row at this index, or after the last one. */
const gap = ref<number | null>(null)
const said = ref('')

const name = (pin: Pin) => pin.title || t('pins.untitled')
const indexOf = (pin: Pin) => pinned.value.findIndex((other) => samePin(other, pin))
const rowOf = (pin: Pin) =>
  [...list.value?.querySelectorAll<HTMLElement>('[data-pin]') ?? []].find((row) => row.dataset.pin === pinKey(pin))
const linkOf = (pin: Pin | undefined) => pin && rowOf(pin)?.querySelector<HTMLElement>('a')

function moveTo(pin: Pin, place: number): void {
  const others = pinned.value.filter((other) => !samePin(other, pin))
  window.prksPins?.move(pin, others[place] ?? null)
  said.value = t('pins.moved', { title: name(pin), place: indexOf(pin) + 1, count: pinned.value.length })
}

let toFocus: Pin | undefined
let pointerLeft = false
/** The list goes with its last pin, so the way to the rest of the sidebar is kept. */
let sidebar: Element | null = null

function openMenu(pin: Pin, at: HTMLElement): void {
  toFocus = pin
  pointerLeft = false
  sidebar = at.closest('.nav-menu')
  menu.value = { pin, at }
}

function onKey(event: KeyboardEvent, pin: Pin): void {
  if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
  event.preventDefault()
  openMenu(pin, event.currentTarget as HTMLElement)
}

function onContextMenu(event: MouseEvent, pin: Pin): void {
  if (event.shiftKey) return
  event.preventDefault()
  openMenu(pin, event.currentTarget as HTMLElement)
}

function choose(action: (pin: Pin) => void): void {
  if (menu.value) action(menu.value.pin)
}

function unpin(pin: Pin): void {
  const at = indexOf(pin)
  const next = pinned.value[at + 1] ?? pinned.value[at - 1]
  window.prksPins?.unpin(pin)
  toFocus = next
}

function onClosed(event: Event): void {
  event.preventDefault()
  menu.value = null
  if (pointerLeft) return
  const link = linkOf(toFocus)
  if (link) link.focus()
  else sidebar?.querySelector<HTMLElement>('.nav-link:not([data-pin] *)')?.focus()
}

const entries = [
  { id: 'new-tab', label: 'pins.newTab', icon: 'external-link', fits: () => true, run: (pin: Pin) => {
    void window.prksWorkspaceNavigate?.(pinHash(pin), { target: 'new-tab', activate: false, title: name(pin) })
  } },
  { id: 'up', label: 'pins.moveUp', icon: 'arrow-up', fits: (at: number) => at > 0, run: (pin: Pin) => moveTo(pin, indexOf(pin) - 1) },
  { id: 'down', label: 'pins.moveDown', icon: 'arrow-down', fits: (at: number) => at < pinned.value.length - 1, run: (pin: Pin) => moveTo(pin, indexOf(pin) + 1) },
  { id: 'unpin', label: 'pins.unpin', icon: 'pin-off', fits: () => true, run: unpin },
] as const

let unbind: (() => void)[] = []

function clearDrag(): void {
  dragged.value = gap.value = null
}

function below(row: HTMLElement, y: number): boolean {
  const box = row.getBoundingClientRect()
  return y > box.top + box.height / 2
}

function bind(): void {
  unbind.forEach((stop) => stop())
  const isPin = (data: Record<string | symbol, unknown>) => typeof data.prksPin === 'string'
  unbind = pinned.value.flatMap((pin, index) => {
    const row = rowOf(pin)
    if (!row) return []
    return [
      draggable({
        element: row,
        getInitialData: () => ({ prksPin: pinKey(pin) }),
        onDragStart: () => { dragged.value = pinKey(pin) },
        onDrop: clearDrag,
      }),
      dropTargetForElements({
        element: row,
        canDrop: ({ source }) => isPin(source.data),
        onDrag: ({ location }) => { gap.value = index + (below(row, location.current.input.clientY) ? 1 : 0) },
        onDragLeave: () => { gap.value = null },
        onDrop: ({ source, location }) => {
          const from = pinned.value.findIndex((other) => pinKey(other) === source.data.prksPin)
          const to = index + (below(row, location.current.input.clientY) ? 1 : 0)
          const moved = pinned.value[from]
          if (moved && to !== from && to !== from + 1) moveTo(moved, to > from ? to - 1 : to)
        },
      }),
    ]
  })
}

watch([pinned, list], () => { void nextTick(bind) }, { immediate: true })
onUnmounted(() => unbind.forEach((stop) => stop()))
</script>

<template>
  <li v-if="pinned.length" class="nav-section">{{ t('pins.section') }}</li>
  <li v-if="pinned.length" class="pinned-places">
    <ul ref="list" class="pinned-places__list" :aria-label="t('pins.section')">
      <li
        v-for="(pin, index) in pinned"
        :key="pinKey(pin)"
        class="pinned-places__row"
        :class="{
          'pinned-places__row--dragged': dragged === pinKey(pin),
          'pinned-places__row--before': gap === index,
          'pinned-places__row--after': gap === index + 1 && index === pinned.length - 1,
        }"
        :data-pin="pinKey(pin)"
      >
        <a
          class="nav-link"
          :href="pinHash(pin)"
          :title="name(pin)"
          :aria-current="currentHref === pinHash(pin) ? 'page' : undefined"
          aria-keyshortcuts="Shift+F10"
          draggable="false"
          @contextmenu="onContextMenu($event, pin)"
          @keydown="onKey($event, pin)"
        >
          <LookIcon class="nav-link__icon" :color="pin.color" :symbol="pin.symbol" :fallback="pinIcon(pin)" size="nav" />
          <span class="nav-link__label">{{ name(pin) }}</span>
        </a>
        <PrksIconButton
          class="pinned-places__menu"
          variant="ghost"
          size="sm"
          :label="t('pins.menu', { title: name(pin) })"
          aria-haspopup="menu"
          :aria-expanded="!!menu && samePin(menu.pin, pin)"
          @click="openMenu(pin, $event.currentTarget as HTMLElement)"
        >
          <PrksIcon name="more-horizontal" size="sm" />
        </PrksIconButton>
      </li>
    </ul>
    <span class="prks-sr-only" role="status">{{ said }}</span>
    <DropdownMenuRoot :open="!!menu" :modal="false" @update:open="(open) => { if (!open) menu = null }">
      <DropdownMenuPortal>
        <DropdownMenuContent
          v-if="menu"
          id="prks-pin-menu"
          class="prks-workspace-menu"
          :reference="menu.at"
          :aria-label="t('pins.menu', { title: name(menu.pin) })"
          :aria-labelledby="undefined"
          side="bottom"
          align="start"
          :side-offset="2"
          :collision-padding="8"
          loop
          @close-auto-focus="onClosed"
          @interact-outside="pointerLeft = true"
          @contextmenu.prevent
        >
          <template v-for="entry in entries" :key="entry.id">
            <DropdownMenuItem
              v-if="entry.fits(indexOf(menu.pin))"
              as="button"
              type="button"
              class="prks-workspace-menu__item"
              :data-pin-menu="entry.id"
              @select="choose(entry.run)"
            >
              <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon :name="entry.icon" size="sm" /></span>
              <span class="prks-workspace-menu__label">{{ t(entry.label) }}</span>
            </DropdownMenuItem>
          </template>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenuRoot>
  </li>
</template>
