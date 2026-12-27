<script setup lang="ts">
/**
 * The status of a file. A click opens it from right to left into the five
 * symbols; a choice saves at once. Arrows move without saving.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { workStatusLabel } from '../../domain/labels'
import { isWorkStatus, WORK_STATUSES, type WorkStatus } from '../../domain/work-status'
import { t } from '../../i18n'
import { keepStatusBase, setWorkStatus } from './work-status'

const props = defineProps<{ workId: string; status: string }>()

const rowId = useId()
const root = ref<HTMLElement | null>(null)
const button = ref<HTMLButtonElement | null>(null)
const open = ref(false)
/** The choice, until the page shows it. */
const chosen = ref<WorkStatus | null>(null)
const current = computed(() => chosen.value ?? (isWorkStatus(props.status) ? props.status : WORK_STATUSES[0]))
const label = computed(() => chosen.value || isWorkStatus(props.status) ? workStatusLabel(current.value) : props.status)
const active = ref(0)
/** The symbol whose name shows. */
const hovered = ref(-1)
const focused = ref(-1)
const named = computed(() => hovered.value >= 0 ? hovered.value : focused.value)
const closedWidth = ref('0px')

watch(() => props.status, () => { chosen.value = null })

function measure(): void {
  closedWidth.value = `${button.value?.offsetWidth ?? 0}px`
}

function choices(): HTMLButtonElement[] {
  return Array.from(root.value?.querySelectorAll<HTMLButtonElement>('.work-status-control__choice') ?? [])
}

async function show(): Promise<void> {
  measure()
  active.value = WORK_STATUSES.indexOf(current.value)
  open.value = true
  document.addEventListener('pointerdown', onOutside, true)
  await nextTick()
  choices()[active.value]?.focus({ preventScroll: true })
}

async function close(restoreFocus: boolean): Promise<void> {
  if (!open.value) return
  document.removeEventListener('pointerdown', onOutside, true)
  await nextTick()
  measure()
  open.value = false
  hovered.value = -1
  focused.value = -1
  if (restoreFocus) button.value?.focus({ preventScroll: true })
}

function onOutside(event: Event): void {
  if (!root.value?.contains(event.target as Node)) void close(false)
}

function onFocusOut(event: FocusEvent): void {
  focused.value = -1
  if (event.relatedTarget && !root.value?.contains(event.relatedTarget as Node)) void close(false)
}

function onFocus(event: FocusEvent, index: number): void {
  active.value = index
  focused.value = (event.target as HTMLElement).matches(':focus-visible') ? index : -1
}

function onHover(event: PointerEvent, index: number): void {
  if (event.pointerType !== 'touch') hovered.value = index
}

function onKey(event: KeyboardEvent): void {
  if (!open.value || event.altKey || event.ctrlKey || event.metaKey) return
  const last = WORK_STATUSES.length - 1
  let next = active.value
  if (event.key === 'Escape') void close(true)
  else if (event.key === 'ArrowLeft') next = next === 0 ? last : next - 1
  else if (event.key === 'ArrowRight') next = next === last ? 0 : next + 1
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = last
  else return
  event.preventDefault()
  event.stopPropagation()
  if (next === active.value) return
  hovered.value = -1
  choices()[next]?.focus({ preventScroll: true })
}

async function choose(status: WorkStatus): Promise<void> {
  if (!open.value) return
  const seen = current.value
  const changes = status !== seen
  if (changes) chosen.value = status
  void close(true)
  if (!changes) return
  const place = { live: () => mounted, shown: () => [seen, props.status] }
  if (!await setWorkStatus(props.workId, status, place) && chosen.value === status) chosen.value = null
}

let mounted = true
onMounted(() => void keepStatusBase(props.workId))
onBeforeUnmount(() => {
  mounted = false
  document.removeEventListener('pointerdown', onOutside, true)
})
</script>

<template>
  <div
    ref="root" class="work-status-control" :class="{ 'work-status-control--open': open }"
    :style="{ '--work-status-closed': closedWidth }" data-prks-role="work-status-control"
    @keydown="onKey" @focusout="onFocusOut"
  >
    <button
      ref="button" type="button" class="prks-btn prks-btn--ghost prks-btn--sm work-status-shortcut"
      :aria-label="t('work.panel.statusButton', { status: label })" :aria-expanded="open" :aria-controls="open ? rowId : undefined"
      :tabindex="open ? -1 : undefined"
      @click="open ? close(true) : show()"
    >
      <span class="status-badge" :class="current">
        <PrksIcon class="status-badge__icon" :status="current" />
        {{ label }}
      </span>
    </button>
    <Transition name="work-status-control">
      <div v-if="open" :id="rowId" class="work-status-control__row" role="group" :aria-label="t('work.panel.status')">
        <span class="work-status-control__mark" :data-status="current" :style="{ '--at': WORK_STATUSES.indexOf(current) }" aria-hidden="true"></span>
        <button
          v-for="(status, index) in WORK_STATUSES" :key="status" type="button" class="work-status-control__choice"
          :data-status="status === current ? status : undefined"
          :aria-label="workStatusLabel(status)" :aria-pressed="status === current" :tabindex="index === active ? 0 : -1"
          @focus="onFocus($event, index)" @pointerenter="onHover($event, index)" @pointerleave="hovered = -1" @click="choose(status)"
        ><PrksIcon :status="status" /></button>
      </div>
    </Transition>
    <span v-if="open && named >= 0" class="work-status-control__name" :style="{ '--at': named }" aria-hidden="true">{{ workStatusLabel(WORK_STATUSES[named]) }}</span>
  </div>
</template>
