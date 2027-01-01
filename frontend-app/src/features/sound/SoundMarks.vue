<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { deleteMark, MarkChanged, newMarkId, saveMark, type Recording, type TimeMark } from '../../api/recordings'
import { requestFailureText } from '../../api/failure-text'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { newDomId } from '../../components/dom-id'
import { t, type LiveText } from '../../i18n'
import { useDetailEditLeave } from '../detail-edit-leave'
import { clock, seconds } from '../places/place'
import { takeState } from './recordings'

const props = defineProps<{
  workId: string
  assetId: string
  recording: Recording
  /** Seconds, for a new mark and for "Use the current time". */
  time: number
  length: number
}>()
const emit = defineEmits<{ play: [time: number] }>()

const root = ref<HTMLElement | null>(null)
const headingId = newDomId()
const problemId = newDomId()
const busy = ref(false)
const problem = ref<LiveText | null>(null)
type NewMark = Pick<TimeMark, 'id' | 'at_ms'>
/** New marks that the server did not get, as far as this browser knows. Each keeps its id and its moment. */
const failed = ref<NewMark[]>([])
/** `was`, `at` and `revision` are of the mark that the form shows: another pane can change the mark meanwhile. Without a revision the server has no such mark. */
const edit = reactive({ id: '', name: '', time: '', was: '', at: 0, revision: null as number | null, conflict: false })
/** The mark that Undo makes again, under a new id: an old request must not reach it. */
const deleted = ref<TimeMark | null>(null)

/** The last mark that the server said was deleted. It never takes this id again. */
let gone = ''

const markNow = (id: string) => props.recording.marks.find((one) => one.id === id)
/** Marks that the server had at some time. One that is gone was deleted, and it never takes that id again. */
const known = reactive(new Set<string>())
watch(() => props.recording.marks, (marks) => { for (const { id } of marks) known.add(id) }, { immediate: true, flush: 'sync' })
const unsaved = computed(() => failed.value.filter(({ id }) => !known.has(id)))
/** A new mark on its way to the server. */
const adding = ref<NewMark | null>(null)
const edited = () => !!edit.id && (edit.revision === null || edit.name !== edit.was || edit.time !== clock(edit.at / 1000))
const leave = useDetailEditLeave(null, () => edited() || !!adding.value || unsaved.value.length > 0, () => t('sound.discardMark'))
watch([edit, unsaved, adding], leave.sync)

/** The marks, and the open form of one that another pane deleted. */
const rows = computed(() => {
  const { marks } = props.recording
  if (!edit.id || edit.revision !== null || markNow(edit.id)) return marks
  return [...marks, { id: edit.id, at_ms: edit.at, name: edit.was, revision: 0 }].sort((one, other) => one.at_ms - other.at_ms)
})
watch(() => !busy.value && !!edit.id && edit.revision !== null && !markNow(edit.id), (lost) => { if (lost) loseMark() })

const nameOf = (mark: TimeMark) => mark.name || t('sound.unnamed')

async function focus(selector: string): Promise<void> {
  await nextTick()
  root.value?.querySelector<HTMLElement>(selector)?.focus()
}

/** Runs one change at a time. False when it was not kept, and `problem` tells why. */
async function change(id: string, run: () => Promise<void>, failed: LiveText): Promise<boolean> {
  if (busy.value) return false
  busy.value = true
  problem.value = null
  try {
    await run()
    return true
  } catch (error) {
    if (error instanceof MarkChanged) {
      takeState(props, error.recording)
      const now = markNow(id)
      if (!now) {
        gone = id
        if (deleted.value?.id === id) deleted.value = null
      }
      if (edit.id === id) {
        if (now) takeNow(now)
        else return loseMark(), false
      }
      problem.value = () => t(now ? 'sound.markChanged' : 'sound.markGone')
    } else problem.value = requestFailureText(error, failed)
    return false
  } finally {
    busy.value = false
  }
}

async function keep(mark: Parameters<typeof saveMark>[1]): Promise<void> {
  takeState(props, await saveMark(props.assetId, mark))
}

/** What the user did not touch shows the present value. What the user typed stays, and only Save sends it. */
function takeNow(now: TimeMark): void {
  if (edit.name === edit.was) edit.name = now.name
  if (edit.time === clock(edit.at / 1000)) edit.time = clock(now.at_ms / 1000)
  Object.assign(edit, { was: now.name, at: now.at_ms, revision: now.revision, conflict: true })
}

/** The mark of the open form was deleted elsewhere. What the user typed stays, and Save makes a new mark of it. */
function loseMark(): void {
  const typed = edited()
  Object.assign(edit, typed ? { id: newMarkId(), revision: null, conflict: true } : { id: '' })
  problem.value = () => t(typed ? 'sound.markGoneTyped' : 'sound.markGone')
}

function open(mark: TimeMark): void {
  problem.value = null
  Object.assign(edit, { id: mark.id, name: mark.name, time: clock(mark.at_ms / 1000), was: mark.name, at: mark.at_ms, revision: mark.revision, conflict: false })
  void focus('[data-mark-name]')
}

/** What stands in the open form is kept first. False: it has to stay open. */
async function keepOpenForm(): Promise<boolean> {
  if (!edit.id || (edit.conflict && !edited())) return true
  if (!edit.conflict) return save()
  problem.value = () => t(edit.revision === null ? 'sound.markGoneTyped' : 'sound.markChanged')
  void focus('[data-mark-name]')
  return false
}

async function changeTo(mark: TimeMark): Promise<void> {
  if (!(await keepOpenForm())) return
  open(markNow(mark.id) ?? mark)
}

/** The time as typed. The fraction of an unchanged time stays. */
function typedTime(): number | null {
  if (edit.time.trim() === clock(edit.at / 1000)) return edit.at
  const time = seconds(edit.time.trim())
  return time === null || time > props.length ? null : Math.round(time * 1000)
}

async function save(): Promise<boolean> {
  const at = typedTime()
  if (at === null) {
    problem.value = () => t('sound.badTime', { length: clock(props.length) })
    void focus('[data-mark-time]')
    return false
  }
  const name = edit.name.replace(/\s+/g, ' ').trim()
  if (edit.revision !== null && edit.was === name && edit.at === at) return true
  return change(edit.id, async () => {
    await keep({ id: edit.id, at_ms: at, name, revision: edit.revision })
  }, () => t('sound.markNotSaved'))
}

async function submit(): Promise<void> {
  const id = edit.id
  if (!(await save())) return
  edit.id = ''
  void focus(`[data-mark-edit="${id}"]`)
}

function cancel(): void {
  if (busy.value) return
  const id = edit.id
  edit.id = ''
  problem.value = null
  void focus(`[data-mark-edit="${id}"]`)
}

async function add(mark: NewMark = { id: newMarkId(), at_ms: Math.round(props.time * 1000) }): Promise<void> {
  if (!(await keepOpenForm())) return
  edit.id = ''
  deleted.value = null
  adding.value = mark
  const done = await change(mark.id, () => keep({ ...mark, name: '', revision: null }), () => t('sound.markNotSaved'))
  adding.value = null
  discard(mark.id)
  if (!done && gone !== mark.id) failed.value.push(mark)
  const kept = done && markNow(mark.id)
  if (kept) open(kept)
}

function discard(id: string): void {
  failed.value = failed.value.filter((one) => one.id !== id)
}

async function remove(mark: TimeMark): Promise<void> {
  if (await change(mark.id, async () => {
    takeState(props, await deleteMark(props.assetId, mark))
    deleted.value = { ...mark, id: newMarkId() }
  }, () => t('sound.markNotDeleted'))) void focus('[data-mark-undo]')
}

async function undo(): Promise<void> {
  const mark = deleted.value!
  if (!(await change(mark.id, async () => {
    await keep({ id: mark.id, at_ms: mark.at_ms, name: mark.name, revision: null })
  }, () => t('sound.markNotSaved')))) return
  deleted.value = null
  void focus(`[data-mark-edit="${mark.id}"]`)
}

defineExpose({ add: () => add() })
</script>

<template>
  <section ref="root" class="sound-marks" :aria-labelledby="headingId" data-prks-role="sound-marks">
    <h2 :id="headingId" class="sound-marks__heading">{{ t('sound.marks') }}</h2>
    <p v-if="!rows.length && !deleted && !unsaved.length" class="meta-row">{{ t('sound.noMarks') }}</p>
    <ul v-else class="sound-marks__list">
      <li v-for="mark in rows" :key="edit.id === mark.id ? 'edit' : mark.id" class="sound-marks__row">
        <form v-if="edit.id === mark.id" class="sound-marks__form" @submit.prevent="submit" @keydown.esc.stop.prevent="cancel">
          <label class="sound-marks__field sound-marks__field--time">
            <span>{{ t('sound.time') }}</span>
            <input v-model="edit.time" :readonly="busy || !length" data-mark-time autocomplete="off" inputmode="numeric" dir="ltr" :aria-describedby="problem ? problemId : undefined">
          </label>
          <label class="sound-marks__field">
            <span>{{ t('sound.name') }}</span>
            <input v-model="edit.name" :readonly="busy" data-mark-name maxlength="200" autocomplete="off" dir="auto" :aria-describedby="problem ? problemId : undefined">
          </label>
          <span class="sound-marks__actions">
            <PrksButton size="sm" type="submit" variant="primary" :busy="busy">{{ t('common.action.save') }}</PrksButton>
            <PrksButton size="sm" variant="ghost" :disabled="busy" @click="cancel">{{ t('common.action.cancel') }}</PrksButton>
            <PrksButton size="sm" variant="ghost" :disabled="busy" @click="edit.time = clock(time)">{{ t('sound.useTime', { time: clock(time) }) }}</PrksButton>
          </span>
        </form>
        <template v-else>
          <button type="button" class="sound-marks__time" :aria-label="t('sound.playFrom', { time: clock(mark.at_ms / 1000), name: nameOf(mark) })" @click="emit('play', mark.at_ms / 1000)">{{ clock(mark.at_ms / 1000) }}</button>
          <span class="sound-marks__name" :class="{ 'sound-marks__name--none': !mark.name }" dir="auto">{{ nameOf(mark) }}</span>
          <PrksIconButton variant="ghost" data-prks-edit :data-mark-edit="mark.id" :disabled="busy" :label="t('sound.editMark', { name: nameOf(mark), time: clock(mark.at_ms / 1000) })" :title="t('common.action.edit')" @click="changeTo(mark)">
            <PrksIcon name="pencil" size="sm" />
          </PrksIconButton>
          <PrksIconButton variant="ghost" data-prks-edit :disabled="busy" :label="t('sound.deleteMark', { name: nameOf(mark), time: clock(mark.at_ms / 1000) })" :title="t('common.action.delete')" @click="remove(mark)">
            <PrksIcon name="trash-2" size="sm" />
          </PrksIconButton>
        </template>
      </li>
      <li v-if="deleted" class="sound-marks__row" data-prks-edit>
        <span class="sound-marks__name" role="status">{{ t('sound.markDeleted', { name: nameOf(deleted), time: clock(deleted.at_ms / 1000) }) }}</span>
        <PrksButton size="sm" variant="ghost" data-mark-undo :busy="busy" @click="undo">{{ t('undo.action') }}</PrksButton>
      </li>
      <li v-for="mark in unsaved" :key="mark.id" class="sound-marks__row" data-prks-edit>
        <span class="sound-marks__name">{{ t('sound.notSaved', { time: clock(mark.at_ms / 1000) }) }}</span>
        <PrksButton size="sm" :disabled="busy" @click="add(mark)">{{ t('common.action.retry') }}</PrksButton>
        <PrksIconButton variant="ghost" :disabled="busy" :label="t('sound.deleteMark', { name: t('sound.unnamed'), time: clock(mark.at_ms / 1000) })" :title="t('common.action.delete')" @click="discard(mark.id)">
          <PrksIcon name="trash-2" size="sm" />
        </PrksIconButton>
      </li>
    </ul>
    <p v-if="problem" :id="problemId" class="prks-status prks-status--danger sound-marks__problem" role="alert">{{ problem() }}</p>
  </section>
</template>

<style scoped>
.sound-marks__heading { margin: 0 0 var(--space-xs); font-size: var(--text-md); font-weight: var(--weight-semibold); }
.sound-marks__list { margin: 0; padding: 0; font-size: var(--text-md); list-style: none; }
.sound-marks__row {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  min-height: 40px;
  border-bottom: 1px solid var(--border);
}
.sound-marks__time {
  flex: none;
  min-width: 4.5em;
  padding: var(--space-sm) 0;
  border: 0;
  background: none;
  color: var(--accent-text);
  font: inherit;
  font-weight: var(--weight-semibold);
  font-variant-numeric: tabular-nums;
  text-align: start;
  cursor: pointer;
}
.sound-marks__time:hover { text-decoration: underline; }
.sound-marks__name { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.sound-marks__name--none { color: var(--text-secondary); }
.sound-marks__form { display: flex; flex: 1 1 auto; flex-wrap: wrap; align-items: flex-end; gap: var(--space-sm); padding: var(--space-sm) 0; }
.sound-marks__field { flex: 1 1 12rem; font-size: var(--text-sm); }
.sound-marks__field--time { flex: 0 0 6.5rem; }
.sound-marks__actions { display: flex; flex-wrap: wrap; gap: var(--space-xs); }
.sound-marks__problem { margin: var(--space-sm) 0 0; }
@media (any-pointer: coarse) {
  .sound-marks__row, .sound-marks__time { min-height: 44px; }
}
</style>
