<script setup lang="ts">
/**
 * People as bars from birth to death, with their files as marks at their year.
 * The drawing is for the eye and the pointer; the table has the same facts for
 * screen readers and the keyboard.
 */
import { useResizeObserver, useTimeoutFn } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksState from '../../components/PrksState.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { roleLabel, workStatusLabel } from '../../domain/labels'
import { isWorkStatus } from '../../domain/work-status'
import { formatters, t } from '../../i18n'
import { reportFinalPrksQueryFailure } from '../../query/client'
import {
  ageAt, buildTimeline, hasPlace, lanesOf, lifetimeOf, sortTimeline, yearsOf,
  type TimelineMark, type TimelineRow, type TimelineSort,
} from './model'
import { dateYearText, yearStep, yearText, type YearOf } from './years'

const props = defineProps<{
  people: readonly string[]
  works?: readonly string[]
}>()

const thisYear = new Date().getFullYear()
const id = newDomId()
const root = ref<HTMLElement | null>(null)
const scroller = ref<HTMLElement | null>(null)

const records = shallowRef<{ people: Record<string, unknown>[]; works: Record<string, unknown>[] } | null>(null)
const failed = ref(false)
/** The newest read that began, the newest one that answered, and the newest one that failed. */
let [reading, answered, lost] = [0, 0, 0]
const wanted = () => [...props.people.map((one) => `person ${one}`), ...(props.works ?? []).map((one) => `work ${one}`)]
/** What the timeline wanted when the read of `records` began. */
const asked = shallowRef<readonly string[]>([])

async function read(): Promise<void> {
  const own = ++reading
  const askedNow = wanted()
  failed.value = false
  let answer: typeof records.value = null
  try {
    answer = await window.prksPeopleAndWorks?.() ?? null
  } catch (error) {
    reportFinalPrksQueryFailure(error, { clientErrorSource: 'timeline.fetch' })
  }
  if (answer && own > answered) {
    answered = own
    // The rows on the screen were of before the newer read, and so can these be.
    failed.value = !!records.value && lost > own
    closeTip()
    records.value = answer
    asked.value = askedNow
  } else if (!answer) {
    lost = Math.max(lost, own)
    if (own === reading) failed.value = true
  }
}
onMounted(read)
useConnected(() => void read())

interface Heard { op?: { entity_type?: unknown }; refused?: { entity_type?: unknown }; relayed?: Heard }
const { start: readSoon } = useTimeoutFn(() => void read(), 250, { immediate: false })
/** Another pane, tab or a waiting change can change who and what the timeline shows. */
const stopHearing = window.prksSync?.subscribe?.((event) => {
  const heard = event as Heard | undefined
  const op = heard?.op ?? heard?.refused ?? heard?.relayed?.op
  if (!op || op.entity_type === 'person' || op.entity_type === 'work') readSoon()
})
onBeforeUnmount(() => stopHearing?.())
const held = computed(() => new Set([
  ...(records.value?.people ?? []).map((row) => `person ${String(row.id)}`), ...(records.value?.works ?? []).map((row) => `work ${String(row.id)}`),
]))
watch(() => wanted().join(), () => {
  closeTip()
  if (!records.value || wanted().some((one) => !held.value.has(one))) void read()
})
const sort = ref<TimelineSort>('birth')
watch(sort, closeTip)
const table = ref(false)
const zoom = ref(1)

const all = computed(() => (records.value
  ? sortTimeline(buildTimeline({ people: props.people, works: props.works }, records.value.people, records.value.works), sort.value)
  : []))
const rows = computed(() => all.value.filter(hasPlace))
/** The lists on this device can be older than the group, the project or a file, so they do not prove that somebody has no date. */
const absent = computed(() => {
  const now = new Set(wanted())
  const credited = all.value.filter((row) => row.personId).map((row) => `person ${row.personId}`).filter((one) => !now.has(one))
  return [...asked.value.filter((one) => now.has(one)), ...credited].filter((one) => !held.value.has(one)).length
})
const years = computed(() => yearsOf(rows.value, thisYear))
const fileCount = computed(() => new Set(all.value.flatMap((row) => row.marks.map((mark) => mark.workId))).size)
const personCount = computed(() => all.value.filter((row) => row.personId).length)

/** What the drawing leaves out: files and dates without a year that PRKS can read. */
const missing = computed(() => {
  const lines: { key: string; text: string; href: string; date: string }[] = []
  const seen = new Set<string>()
  for (const row of all.value) {
    if (row.personId) {
      const dates = [
        !row.birth && row.birthText ? t('timeline.missing.born', { date: row.birthText }) : '',
        !row.death && row.deathText ? t('timeline.missing.died', { date: row.deathText }) : '',
      ].filter(Boolean)
      if (dates.length || !hasPlace(row)) {
        lines.push({ key: row.personId, text: nameOf(row), href: personHref(row), date: dates.join(' · ') || t('timeline.missing.noDate') })
      }
    }
    for (const mark of row.marks) {
      if (mark.date || seen.has(mark.workId)) continue
      seen.add(mark.workId)
      lines.push({ key: mark.workId, text: titleOf(mark), href: workHref(mark), date: mark.dateText || t('timeline.missing.noDate') })
    }
  }
  return lines
})

// --- the drawing ---

const width = ref(0)
const namesWidth = ref(0)
const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(any-pointer: coarse)').matches
const MARK = coarse ? 22 : 12
const LEAST_TICK = 76
/** A year is then wide enough for some marks beside each other. */
const WIDEST_YEAR = 48

function measure(): void {
  const box = scroller.value
  if (!box) return
  width.value = box.clientWidth
  namesWidth.value = box.querySelector<HTMLElement>('.timeline__corner')?.offsetWidth ?? 0
}
useResizeObserver(scroller, measure)

const span = computed(() => (years.value ? years.value.to - years.value.from : 1))
const plain = computed(() => Math.max(120, width.value - namesWidth.value))
const largest = computed(() => Math.max(1, (WIDEST_YEAR * span.value) / plain.value))
const scale = computed(() => Math.min(zoom.value, largest.value))
const plot = computed(() => plain.value * scale.value)
const yearWidth = computed(() => plot.value / span.value)

const at = (year: number): number => ((year - (years.value?.from ?? 0)) / span.value) * 100

const ticks = computed(() => {
  const range = years.value
  if (!range) return []
  const step = yearStep(LEAST_TICK / yearWidth.value)
  const out: { year: number; at: number }[] = []
  // Steps count named years: 400 BC, 200 BC, 200. There is no year 0.
  for (let named = Math.ceil((range.from - 1) / step) * step; named <= range.to; named += step) {
    const year = named < 0 ? named + 1 : named
    if (named && year >= range.from && year <= range.to) out.push({ year, at: at(year) })
  }
  return out
})

const drawn = computed(() => rows.value.map((row) => {
  const placed = row.marks.filter((mark) => mark.date)
  const lanes = lanesOf(placed.map((mark) => mark.date!.year * yearWidth.value), MARK + 2)
  const life = lifetimeOf(row, thisYear, years.value!.tail)
  return {
    row,
    lanes: Math.max(1, ...lanes.map((lane) => lane + 1)),
    life: life && { ...life, at: at(life.from), long: at(life.to) - at(life.from) },
    // The soft end of the bar tells an uncertain death. Without a bar the line does.
    death: row.death && !(row.death.uncertain && life) ? at(row.death.year) : null,
    marks: placed.map((mark, index) => ({ mark, at: at(mark.date!.year), lane: lanes[index]! })),
  }
}))

async function zoomTo(next: number): Promise<void> {
  const box = scroller.value
  if (!box) return
  const middle = (box.scrollLeft + plain.value / 2) / plot.value
  closeTip()
  zoom.value = Math.min(Math.max(1, next), largest.value)
  await nextTick()
  box.scrollLeft = middle * plot.value - plain.value / 2
}

// --- the card of a mark ---

const tip = shallowRef<{ row: TimelineRow; mark: TimelineMark; at: number; left: number; top: number; pressed: boolean } | null>(null)
const TIP_WIDTH = 288

function openTip(target: EventTarget | null, pressed: boolean): boolean {
  const link = target instanceof Element ? target.closest<HTMLElement>('[data-timeline-mark]') : null
  const box = root.value?.getBoundingClientRect()
  if (!link || !box) return false
  const [row, index] = (link.dataset.timelineMark ?? '').split(':').map(Number)
  const line = drawn.value[row ?? -1]
  const place = line?.marks[index ?? -1]
  if (!line || !place) return false
  if (tip.value?.mark === place.mark && tip.value.row === line.row && (tip.value.pressed || !pressed)) return true
  const spot = link.getBoundingClientRect()
  tip.value = {
    row: line.row,
    mark: place.mark,
    at: place.at,
    left: Math.max(0, Math.min(spot.left - box.left - 24, box.width - TIP_WIDTH)),
    top: spot.bottom - box.top + 8,
    pressed,
  }
  return true
}

function closeTip(): void {
  tip.value = null
}

/** The workspace follows every link before the page hears the click, so a mark is no link for a finger. */
const byFinger = ref(false)
function onPointerDown(event: PointerEvent): void {
  byFinger.value = event.pointerType !== 'mouse'
}
function onPointerOver(event: PointerEvent): void {
  if (event.pointerType === 'mouse' && !openTip(event.target, false)) closeTip()
}
/** A finger has no hover: the first press shows the card, and the card opens the file. */
function onClick(event: MouseEvent): void {
  if (byFinger.value && !openTip(event.target, true)) closeTip()
}

// --- texts ---

function nameOf(row: TimelineRow): string {
  return row.personId ? row.name || t('timeline.noName') : t('timeline.noPerson')
}
function titleOf(mark: TimelineMark): string {
  return mark.title || t('timeline.untitled')
}
const personHref = (row: TimelineRow): string => `#/people/${encodeURIComponent(row.personId)}`
const workHref = (mark: TimelineMark): string => `#/works/${encodeURIComponent(mark.workId)}`

function factsOf(mark: TimelineMark): string {
  return [
    mark.date ? dateYearText(mark.date) : mark.dateText,
    mark.docType ? window.prksDocTypeMeta?.(mark.docType)?.label ?? mark.docType : '',
    isWorkStatus(mark.status) ? workStatusLabel(mark.status) : mark.status,
    mark.stored ? '' : t('timeline.table.entry'),
  ].filter(Boolean).join(' · ')
}

function personFact(row: TimelineRow, mark: TimelineMark): string {
  if (!row.personId) return ''
  const others = mark.roles.filter((role) => role !== 'Author')
  const name = others.length
    ? t('timeline.role', { name: nameOf(row), role: formatters().list(others.map(roleLabel)) }) : nameOf(row)
  const age = ageAt(row, mark)
  if (!age) return name
  if (age.kind === 'after-death') return t('timeline.afterDeath', { name })
  return age.exact ? t('timeline.age', { name, count: age.years }) : t('timeline.ageAround', { name, count: age.years })
}

const dateCell = (date: YearOf | null, stored: string): string => (date ? dateYearText(date) : stored)
</script>

<template>
  <div ref="root" class="timeline" data-prks-role="people-timeline">
    <PrksInlineMessage v-if="failed" tone="error" status>
      {{ t(records ? 'timeline.old' : 'timeline.failed') }}
      <PrksButton size="sm" data-timeline-retry @click="read">{{ t('timeline.retry') }}</PrksButton>
    </PrksInlineMessage>
    <PrksInlineMessage v-else-if="absent" tone="warning" status data-timeline-absent>
      {{ t('timeline.absent', { count: absent }) }}
      <PrksButton size="sm" data-timeline-retry @click="read">{{ t('timeline.retry') }}</PrksButton>
    </PrksInlineMessage>
    <PrksState v-else-if="!records" kind="loading" :message="t('timeline.loading')" />
    <template v-if="records">
      <div v-if="years" class="timeline__tools">
        <p class="timeline__summary">{{ [t('timeline.summary.people', { count: personCount }), t('timeline.summary.files', { count: fileCount })].join(' · ') }}</p>
        <select v-model="sort" class="prks-input timeline__sort" :aria-label="t('timeline.sort.label')" :title="t('timeline.sort.label')">
          <option value="birth">{{ t('timeline.sort.birth') }}</option>
          <option value="first-file">{{ t('timeline.sort.firstFile') }}</option>
          <option value="name">{{ t('timeline.sort.name') }}</option>
        </select>
        <span class="timeline__zoom">
          <PrksIconButton :label="t('timeline.zoomOut')" :title="t('timeline.zoomOut')" :disabled="scale <= 1" data-timeline-out @click="zoomTo(scale / 2)"><PrksIcon name="minus" size="nav" /></PrksIconButton>
          <PrksIconButton :label="t('timeline.zoomIn')" :title="t('timeline.zoomIn')" :disabled="scale >= largest" data-timeline-in @click="zoomTo(scale * 2)"><PrksIcon name="plus" size="nav" /></PrksIconButton>
          <PrksButton v-if="scale > 1" variant="ghost" @click="zoomTo(1)">{{ t('timeline.allYears') }}</PrksButton>
        </span>
        <PrksButton icon="table" :aria-expanded="table" :aria-controls="`${id}-table`" data-timeline-table @click="table = !table">
          {{ table ? t('timeline.hideTable') : t('timeline.showTable') }}
        </PrksButton>
      </div>
      <p v-else-if="!absent" class="meta-row">{{ t('timeline.empty') }}</p>

      <div
        v-if="years"
        ref="scroller"
        class="timeline__scroll"
        tabindex="-1"
        aria-hidden="true"
        :style="{ '--plot': `${plot}px`, '--mark': `${MARK}px` }"
        @pointerdown.capture="onPointerDown"
        @pointerover="onPointerOver"
        @pointerleave="tip?.pressed || closeTip()"
        @click="onClick"
        @scroll.passive="closeTip"
      >
        <div class="timeline__chart">
          <div class="timeline__axis">
            <span class="timeline__corner"></span>
            <span class="timeline__plot">
              <span v-for="tick in ticks" :key="tick.year" class="timeline__tick" :style="{ '--at': tick.at }">{{ yearText(tick.year) }}</span>
            </span>
          </div>
          <div class="timeline__grid">
            <span v-for="tick in ticks" :key="tick.year" class="timeline__line" :style="{ '--at': tick.at }"></span>
            <span v-if="tip" class="timeline__line timeline__line--mark" :style="{ '--at': tip.at }"></span>
          </div>
          <div v-for="(line, index) in drawn" :key="line.row.personId" class="timeline__row" :style="{ '--lanes': line.lanes }" :data-timeline-row="line.row.personId">
            <a v-if="line.row.personId" class="timeline__name" dir="auto" tabindex="-1" :href="personHref(line.row)" :title="nameOf(line.row)"><span>{{ nameOf(line.row) }}</span></a>
            <span v-else class="timeline__name timeline__name--none"><span>{{ nameOf(line.row) }}</span></span>
            <span class="timeline__plot">
              <span
                v-if="line.life" class="timeline__life"
                :class="{ 'timeline__life--from': line.life.softStart, 'timeline__life--to': line.life.softEnd }"
                :style="{ '--at': line.life.at, '--long': line.life.long }"
              ></span>
              <span v-if="line.death != null" class="timeline__death" :class="{ 'timeline__death--around': line.row.death?.uncertain }" :style="{ '--at': line.death }"></span>
              <a
                v-for="(place, order) in line.marks" :key="place.mark.workId" class="timeline__mark"
                :class="{ 'timeline__mark--entry': !place.mark.stored, 'timeline__mark--around': place.mark.date?.uncertain }"
                :style="{ '--at': place.at, '--lane': place.lane }" :data-timeline-mark="`${index}:${order}`"
                tabindex="-1" :href="byFinger ? undefined : workHref(place.mark)"
              ></a>
            </span>
          </div>
        </div>
      </div>

      <component
        :is="tip.pressed ? 'a' : 'div'" v-if="tip" class="timeline__tip" :class="{ 'timeline__tip--pressed': tip.pressed }"
        :href="tip.pressed ? workHref(tip.mark) : undefined" aria-hidden="true" :tabindex="tip.pressed ? -1 : undefined"
        :style="{ '--left': `${tip.left}px`, '--top': `${tip.top}px` }" data-timeline-tip
      >
        <span>{{ factsOf(tip.mark) }}</span>
        <strong dir="auto">{{ titleOf(tip.mark) }}</strong>
        <span v-if="personFact(tip.row, tip.mark)" dir="auto">{{ personFact(tip.row, tip.mark) }}</span>
      </component>

      <ul v-if="years" class="timeline__legend" aria-hidden="true">
        <li><span class="timeline__key timeline__key--life"></span>{{ t('timeline.legend.lifetime') }}</li>
        <li><span class="timeline__key timeline__key--open"></span>{{ t('timeline.legend.open') }}</li>
        <li><span class="timeline__key timeline__key--death"></span>{{ t('timeline.legend.death') }}</li>
        <li><span class="timeline__key timeline__key--mark"></span>{{ t('timeline.legend.stored') }}</li>
        <li><span class="timeline__key timeline__key--entry"></span>{{ t('timeline.legend.entry') }}</li>
      </ul>

      <div v-if="table && years" :id="`${id}-table`" class="timeline__table">
        <table>
          <caption class="prks-sr-only">{{ t('timeline.table.caption') }}</caption>
          <thead>
            <tr>
              <th scope="col">{{ t('timeline.table.person') }}</th>
              <th scope="col">{{ t('timeline.table.born') }}</th>
              <th scope="col">{{ t('timeline.table.died') }}</th>
              <th scope="col">{{ t('timeline.table.files') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in all" :key="row.personId">
              <th scope="row">
                <a v-if="row.personId" :href="personHref(row)" dir="auto">{{ nameOf(row) }}</a>
                <template v-else>{{ nameOf(row) }}</template>
              </th>
              <td>{{ dateCell(row.birth, row.birthText) }}</td>
              <td>{{ dateCell(row.death, row.deathText) }}</td>
              <td>
                <ul v-if="row.marks.length">
                  <li v-for="mark in row.marks" :key="mark.workId">
                    <a :href="workHref(mark)" dir="auto">{{ titleOf(mark) }}</a>
                    <span>{{ [factsOf(mark), personFact(row, mark)].filter(Boolean).join(' · ') }}</span>
                  </li>
                </ul>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="missing.length" class="timeline__missing" role="group" :aria-labelledby="`${id}-missing`">
        <h3 :id="`${id}-missing`">{{ t('timeline.missing.title') }} <span class="research-entity__section-count">{{ formatters().number(missing.length) }}</span></h3>
        <p class="meta-row">{{ t('timeline.missing.help') }}</p>
        <ul>
          <li v-for="line in missing" :key="line.key"><a :href="line.href" dir="auto">{{ line.text }}</a> <span dir="auto">{{ line.date }}</span></li>
        </ul>
      </div>
    </template>
  </div>
</template>

<style scoped>
.timeline { --names: 11rem; --lane-height: 18px; position: relative; container: timeline / inline-size; min-width: 0; }
.timeline__tools { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); margin-bottom: var(--space-sm); }
.timeline__summary { flex: 1 1 10rem; margin: 0; color: var(--text-secondary); font-size: var(--text-sm); }
.timeline__sort { width: auto; height: var(--control-height-md); padding-block: 0; }
.timeline__zoom { display: inline-flex; align-items: center; }
.timeline__scroll { position: relative; overflow: auto; max-height: min(70dvh, 46rem); border-block: 1px solid var(--border); outline: none; overscroll-behavior-x: contain; }
.timeline__chart { position: relative; width: calc(var(--names) + var(--plot)); min-width: 100%; }
.timeline__axis { position: sticky; z-index: 3; top: 0; display: flex; height: 2rem; background: var(--timeline-paper, var(--bg-color)); }
.timeline__corner, .timeline__name { position: sticky; z-index: 2; left: 0; flex: none; box-sizing: border-box; width: var(--names); background: var(--timeline-paper, var(--bg-color)); }
.timeline__plot { position: relative; flex: none; width: var(--plot); }
.timeline__tick { position: absolute; left: calc(var(--at) * 1%); bottom: var(--space-xs); color: var(--text-secondary); font-size: var(--text-xs); font-variant-numeric: tabular-nums; white-space: nowrap; transform: translateX(-50%); }
.timeline__grid { position: absolute; inset: 2rem auto 0 var(--names); width: var(--plot); pointer-events: none; }
.timeline__line { position: absolute; left: calc(var(--at) * 1%); height: 100%; border-inline-start: 1px solid var(--border); }
.timeline__line--mark { z-index: 1; border-inline-start: 1px dashed var(--text-primary); }
.timeline__row { display: flex; min-height: calc(var(--lanes) * var(--lane-height) + 14px); }
.timeline__name { display: flex; align-items: flex-start; padding-block: 8px 4px; padding-inline-end: var(--space-sm); color: var(--text-primary); font-size: var(--text-sm); font-weight: var(--weight-medium); line-height: 1.25; text-decoration: none; }
.timeline__name > span { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere; }
a.timeline__name:hover { color: var(--accent-text); text-decoration: underline; }
.timeline__name--none { color: var(--text-secondary); font-weight: var(--weight-normal); }
.timeline__life { position: absolute; top: 9px; height: calc(var(--lane-height) - 6px); left: calc(var(--at) * 1%); width: calc(var(--long) * 1%); min-width: 4px; background: color-mix(in srgb, var(--text-secondary) 26%, var(--timeline-paper, var(--bg-color))); }
.timeline__life--from { mask-image: linear-gradient(to right, transparent, #000 min(3rem, 40%)); }
.timeline__life--to { mask-image: linear-gradient(to left, transparent, #000 min(3rem, 40%)); }
.timeline__life--from.timeline__life--to { mask-image: linear-gradient(to right, transparent, #000 min(3rem, 40%), #000 calc(100% - min(3rem, 40%)), transparent); }
.timeline__death { position: absolute; top: 5px; height: calc(var(--lane-height) + 2px); left: calc(var(--at) * 1%); width: 2px; background: var(--text-primary); }
.timeline__death--around { background: repeating-linear-gradient(var(--text-primary) 0 3px, transparent 3px 6px); }
.timeline__mark { position: absolute; top: calc(7px + var(--lane) * var(--lane-height)); left: calc(var(--at) * 1%); box-sizing: border-box; width: var(--mark); height: calc(var(--lane-height) - 2px); border: 2px solid var(--accent); background: var(--accent); transform: translateX(-50%); }
.timeline__mark--entry { background: var(--timeline-paper, var(--bg-color)); }
.timeline__mark--around { padding: 1px; border-style: dotted; background-clip: content-box; }
.timeline__mark:hover { z-index: 1; outline: 2px solid var(--text-primary); outline-offset: 1px; }
.timeline__tip { position: absolute; z-index: 5; top: var(--top); left: var(--left); display: grid; gap: 2px; box-sizing: border-box; width: min(18rem, 100%); padding: var(--space-sm) var(--space-md); border: 1px solid var(--border-strong); background: var(--surface); box-shadow: var(--shadow-md); color: var(--text-secondary); font-size: var(--text-sm); line-height: 1.4; text-decoration: none; overflow-wrap: anywhere; pointer-events: none; }
.timeline__tip strong { color: var(--text-primary); }
.timeline__tip--pressed { pointer-events: auto; }
.timeline__tip--pressed strong { color: var(--accent-text); text-decoration: underline; }
.timeline__legend { display: flex; flex-wrap: wrap; gap: var(--space-xs) var(--space-lg); margin: var(--space-sm) 0 0; padding: 0; color: var(--text-secondary); font-size: var(--text-xs); list-style: none; }
.timeline__legend li { display: inline-flex; align-items: center; gap: var(--space-xs); }
.timeline__key { box-sizing: border-box; flex: none; width: 10px; height: 14px; }
.timeline__key--life, .timeline__key--open { width: 24px; height: 10px; background: color-mix(in srgb, var(--text-secondary) 26%, var(--timeline-paper, var(--bg-color))); }
.timeline__key--open { mask-image: linear-gradient(to left, transparent, #000 80%); }
.timeline__key--death { width: 2px; background: var(--text-primary); }
.timeline__key--mark { border: 2px solid var(--accent); background: var(--accent); }
.timeline__key--entry { border: 2px solid var(--accent); }
.timeline__table { margin-top: var(--space-md); overflow-x: auto; }
.timeline__table table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.timeline__table :is(th, td) { padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); text-align: start; vertical-align: top; }
.timeline__table thead th { color: var(--text-secondary); font-weight: var(--weight-semibold); }
.timeline__table :is(ul, li), .timeline__missing ul { margin: 0; padding: 0; list-style: none; }
.timeline__table li + li { margin-top: var(--space-xs); }
.timeline__table li > span { display: block; color: var(--text-secondary); font-size: var(--text-xs); }
.timeline__missing { margin-top: var(--space-lg); font-size: var(--text-sm); }
.timeline__missing h3 { margin: 0; font-size: var(--text-sm); }
.timeline__missing li { padding-block: 2px; color: var(--text-secondary); overflow-wrap: anywhere; }
@container timeline (max-width: 36rem) {
  .timeline__scroll { --names: 6.5rem; }
  .timeline__name { font-size: var(--text-xs); }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .timeline__tools > *, .timeline__zoom > * { min-height: 44px; }
  .timeline__zoom > .prks-icon-btn { width: 44px; height: 44px; }
  .timeline__summary { display: flex; align-items: center; }
  .timeline__sort { height: 44px; }
  .timeline__missing a, .timeline__table a { display: inline-flex; align-items: center; min-height: 44px; }
}
@media (any-pointer: coarse) {
  .timeline { --lane-height: 26px; }
}
@media (forced-colors: active) {
  .timeline__life, .timeline__mark, .timeline__death, .timeline__key { forced-color-adjust: none; }
}
</style>
