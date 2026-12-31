<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { MoreFile } from '../../api/more-files'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { newDomId } from '../../components/dom-id'
import { formatters, t } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'
import { nameFilterKey, nameMatches } from '../name-filter'
import FileProblem from './FileProblem.vue'
import { MOST_BYTES } from './kinds'
import { useFileContent } from './read'
import { columnKind, MOST, readTable, sortRows, TableTooLarge, type ColumnKind, type Table } from './table'

const props = defineProps<{ file: MoreFile }>()

const { content, failure, tooLarge, read } = useFileContent(props.file, MOST_BYTES.table!, (bytes) => {
  try {
    return { table: readTable(bytes), tooLarge: false }
  } catch (error) {
    if (!(error instanceof TableTooLarge)) throw error
    return { table: null, tooLarge: true }
  }
})
const table = computed<Table | null>(() => content.value?.table ?? null)
const most = computed(() => {
  const { number } = formatters()
  return { rows: number(MOST.rows), columns: number(MOST.columns), cells: number(MOST.cells) }
})

const kinds = computed<ColumnKind[]>(() => table.value?.header.map((_, column) => columnKind(table.value!.rows, column)) ?? [])
/** Characters. The widths come from the first rows, so scrolling does not change them. */
const widths = computed(() => table.value?.header.map((name, column) => {
  const longest = table.value!.rows.slice(0, 200).reduce((most, row) => Math.max(most, row[column]?.length ?? 0), name.length + 3)
  return Math.min(Math.max(longest, 6), 40)
}) ?? [])

// Filter and order

const filter = ref('')
const sort = ref<{ column: number; down: boolean } | null>(null)
const texts = computed(() => new Map(table.value?.rows.map((row) => [row, nameFilterKey(row.join(' '))])))
const sorted = computed(() => {
  if (!table.value) return []
  if (!sort.value) return table.value.rows
  const { column, down } = sort.value
  return sortRows(table.value.rows, column, down, kinds.value[column]!, new Intl.Collator(undefined, { numeric: true }).compare)
})
const rows = computed(() => (filter.value.trim() ? sorted.value.filter((row) => nameMatches(texts.value.get(row)!, filter.value)) : sorted.value))

/** Up, down, and back to the order of the file. */
function sortBy(column: number): void {
  sort.value = sort.value?.column !== column ? { column, down: false } : sort.value.down ? null : { column, down: true }
}
const ariaSort = (column: number) => (sort.value?.column !== column ? 'none' : sort.value.down ? 'descending' : 'ascending')

// Only the rows on the screen are in the page

const ROW = 32
const MORE = 10
const scroller = ref<HTMLElement | null>(null)
const top = ref(0)
const height = ref(600)
const first = computed(() => Math.max(0, Math.min(Math.floor(top.value / ROW) - MORE, rows.value.length - 1)))
const last = computed(() => Math.min(rows.value.length, Math.ceil((top.value + height.value) / ROW) + MORE))
const shown = computed(() => rows.value.slice(first.value, last.value))
let size: ResizeObserver | undefined
onMounted(() => {
  size = new ResizeObserver(([entry]) => { if (entry!.contentRect.height) height.value = entry!.contentRect.height })
  watch(scroller, (now) => { if (now) size!.observe(now) }, { immediate: true })
})
onBeforeUnmount(() => size?.disconnect())
watch([filter, sort], () => {
  cell.value = null
  if (scroller.value) scroller.value.scrollTop = 0
})

// The cell whose whole text stands under the table

const id = newDomId()
const cell = ref<{ row: number; column: number } | null>(null)
const cellText = computed(() => (cell.value ? rows.value[cell.value.row]?.[cell.value.column] ?? '' : ''))

function onKeydown(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey || (event.target as Element).closest('button') || !rows.value.length) return
  const page = Math.max(1, Math.floor(height.value / ROW) - 2)
  const { row, column } = cell.value ?? { row: Math.ceil(top.value / ROW), column: 0 }
  const lastRow = rows.value.length - 1
  const lastColumn = table.value!.header.length - 1
  const next = {
    ArrowUp: { row: row - 1, column }, ArrowDown: { row: row + 1, column },
    ArrowLeft: { row, column: column - 1 }, ArrowRight: { row, column: column + 1 },
    PageUp: { row: row - page, column }, PageDown: { row: row + page, column },
    Home: { row, column: 0 }, End: { row, column: lastColumn },
  }[event.key]
  if (!next) return
  event.preventDefault()
  const to = cell.value ? next : { row, column }
  cell.value = { row: Math.max(0, Math.min(to.row, lastRow)), column: Math.max(0, Math.min(to.column, lastColumn)) }
  void showCell()
}
async function showCell(): Promise<void> {
  const box = scroller.value!
  const at = cell.value!.row * ROW
  // The header covers the first row.
  if (at < box.scrollTop) box.scrollTop = at
  else if (at + 2 * ROW > box.scrollTop + box.clientHeight) box.scrollTop = at + 2 * ROW - box.clientHeight
  top.value = box.scrollTop
  await nextTick()
  box.querySelector(`#${id}-cell`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

const SEPARATORS = { ',': 'moreFiles.table.comma', ';': 'moreFiles.table.semicolon', '\t': 'moreFiles.table.tab', '|': 'moreFiles.table.bar' } as const
const facts = computed(() => table.value ? joinFacts([
  filter.value.trim() ? t('moreFiles.table.found', { count: rows.value.length, total: formatters().number(table.value.rows.length) }) : t('moreFiles.table.rows', { count: table.value.rows.length }),
  t('moreFiles.table.columns', { count: table.value.header.length }),
  t(SEPARATORS[table.value.separator]), table.value.encoding.toUpperCase(),
]) : '')
</script>

<template>
  <FileProblem v-if="failure" :message="failure()" :retry="!tooLarge" @again="read" />
  <FileProblem v-else-if="content?.tooLarge" :message="t('moreFiles.table.tooLarge', most)" />
  <p v-else-if="!content" class="meta-row file-table__wait" role="status">{{ t('moreFiles.opening') }}</p>
  <p v-else-if="!table" class="meta-row file-table__wait">{{ t('moreFiles.table.empty') }}</p>
  <div v-else class="file-table" data-file-table>
    <div class="file-table__bar">
      <PrksNameFilter v-model="filter" :input-id="`${id}-filter`" :label="t('moreFiles.table.filter')" :placeholder="t('moreFiles.table.filter')" />
      <p class="file-table__facts" role="status">{{ facts }}</p>
    </div>
    <div
      ref="scroller" class="file-table__scroll" tabindex="0" role="grid" :aria-label="file.name" :aria-rowcount="rows.length + 1" :aria-colcount="table.header.length" aria-readonly="true"
      :aria-activedescendant="cell ? `${id}-cell` : undefined" @scroll.passive="top = scroller!.scrollTop" @keydown="onKeydown"
    >
      <table role="presentation" :style="{ width: `${widths.reduce((sum, width) => sum + width, 0) + widths.length * 3}ch` }">
        <colgroup><col v-for="(width, column) in widths" :key="column" :style="{ width: `${width + 3}ch` }"></colgroup>
        <thead role="rowgroup">
          <tr role="row" aria-rowindex="1">
            <th v-for="(name, column) in table.header" :key="column" role="columnheader" scope="col" :aria-sort="ariaSort(column)" :aria-colindex="column + 1">
              <button type="button" class="file-table__sort" :title="name" @click="sortBy(column)">
                <span dir="auto">{{ name || t('moreFiles.table.column', { number: column + 1 }) }}</span>
                <PrksIcon v-if="sort?.column === column" :key="String(sort.down)" :name="sort.down ? 'arrow-down' : 'arrow-up'" size="sm" />
              </button>
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          <tr v-if="first" aria-hidden="true" :style="{ height: `${first * ROW}px` }"></tr>
          <tr v-for="(row, index) in shown" :key="first + index" role="row" :aria-rowindex="first + index + 2">
            <td
              v-for="(_, column) in table.header" :id="cell?.row === first + index && cell.column === column ? `${id}-cell` : undefined" :key="column" role="gridcell" :aria-colindex="column + 1" dir="auto"
              :class="{ 'file-table__number': kinds[column] === 'number', 'file-table__cell': cell?.row === first + index && cell.column === column }"
              :aria-selected="cell?.row === first + index && cell.column === column" @click="cell = { row: first + index, column }"
            >{{ row[column] ?? '' }}</td>
          </tr>
          <tr v-if="last < rows.length" aria-hidden="true" :style="{ height: `${(rows.length - last) * ROW}px` }"></tr>
        </tbody>
      </table>
      <p v-if="!rows.length" class="meta-row file-table__wait">{{ t('moreFiles.table.none') }}</p>
    </div>
    <p v-if="cell" class="file-table__whole" dir="auto" data-table-cell>{{ cellText || t('moreFiles.table.emptyCell') }}</p>
  </div>
</template>

<style scoped>
.file-table { display: flex; flex: 1 1 0; flex-direction: column; min-height: 0; background: var(--surface); }
.file-table__wait { margin: 0; padding: var(--space-md); }
.file-table__bar { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: var(--space-xs) var(--space-md); padding: var(--space-sm); border-bottom: 1px solid var(--border); }
.file-table__bar > :first-child { flex: 1 1 14rem; max-width: 24rem; }
.file-table__facts { margin: 0; color: var(--text-secondary); font-size: var(--text-sm); }
.file-table__scroll { flex: 1 1 0; min-height: 0; overflow: auto; }
.file-table__scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
table { min-width: 100%; border-collapse: separate; border-spacing: 0; table-layout: fixed; font-size: var(--text-sm); }
th { position: sticky; top: 0; z-index: 1; height: 32px; padding: 0; background: var(--surface-muted); border-bottom: 1px solid var(--border-strong); text-align: start; }
.file-table__sort { display: flex; align-items: center; gap: var(--space-xs); width: 100%; height: 100%; padding: 0 var(--space-sm); border: 0; background: transparent; color: inherit; font: inherit; font-weight: var(--weight-semibold); text-align: start; cursor: pointer; }
.file-table__sort > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-table__sort:hover { background: var(--hover-overlay); }
.file-table__sort:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
td { box-sizing: border-box; height: 32px; padding: 0 var(--space-sm); overflow: hidden; border-bottom: 1px solid var(--border); text-overflow: ellipsis; white-space: nowrap; }
.file-table__number { font-variant-numeric: tabular-nums; text-align: end; }
.file-table__cell { background: var(--accent-soft); box-shadow: inset 0 0 0 1px var(--accent); }
.file-table__whole { flex: none; max-height: 8rem; margin: 0; padding: var(--space-sm); overflow-y: auto; border-top: 1px solid var(--border-strong); font-size: var(--text-sm); overflow-wrap: anywhere; white-space: pre-line; }
@media (max-width: 900px), (any-pointer: coarse) {
  th { height: 44px; }
}
</style>
