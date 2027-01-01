<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useConnected } from '../../components/use-connected'
import { formatters, t } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'
import { formatByteSize } from '../create-forms/new-file/byte-size'
import { readOnly } from '../library-role/role'
import { hasTime, sayTimeTooLate, shownVideo, type TimePlace } from '../places/open'
import { clock, type SourcePlace } from '../places/place'
import { formatName } from './formats'
import { lengthOf, measure, measuring, readUnasked } from './measure'
import { play, player, RATES, savePlace, seek, setRate, skip, toggle } from './player'
import type { WorkSound } from './recordings'
import SoundMarks from './SoundMarks.vue'
import SoundShape from './SoundShape.vue'
import SoundTranscript from './SoundTranscript.vue'
import { useSoundOnScreen } from './visible'

const props = defineProps<{
  workId: string
  title: string
  sound: WorkSound
  dated: string
  permission: string
  /** Where a followed link starts the recording. */
  place?: SourcePlace | null
  /** What the search found in the transcript: the first one that it holds is shown. */
  found?: readonly string[] | null
}>()

const { assetId, recording } = props.sound
const pane = ref<HTMLElement | null>(null)
const marks = ref<InstanceType<typeof SoundMarks> | null>(null)
useSoundOnScreen(pane, assetId)

/** The player holds this recording. */
const held = computed(() => player.sound?.assetId === assetId)
const playing = computed(() => held.value && player.playing)
/** The time of a followed link, until the length tells whether the recording has it. */
let asked: TimePlace | null = null
/** Where Play starts while the player holds another recording, or none. */
const start = ref(stoppedAt())
const time = computed(() => (held.value ? player.time : start.value))
/** What the file itself says, while PRKS does not keep its length. */
const told = ref(0)
const length = computed(() => (recording.duration_ms ?? 0) / 1000 || (held.value && player.length) || told.value)
watch(held, (now, before) => {
  if (!before || now) return
  asked = null
  start.value = stoppedAt()
})

function stoppedAt(): number {
  if (window.prksGetPdfRememberLastPageEnabled?.() === false) return 0
  return (window.prksReadingPlaces?.open(assetId, props.sound.left)?.page ?? 1) - 1
}

const date = computed(() => {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(props.dated) ?? []
  return day ? formatters().calendarDate(Number(year), Number(month), Number(day)) : props.dated
})
const facts = computed(() => joinFacts([
  date.value, length.value ? clock(length.value) : '', formatName(recording.format), formatByteSize(recording.byte_size),
]))

function playFrom(at: number): void {
  if (recording.left_out) {
    start.value = at
    return
  }
  play({ workId: props.workId, assetId, title: props.title, url: recording.url }, at)
}
function playOrPause(): void {
  if (held.value) toggle()
  else playFrom(start.value)
}
function go(to: number): void {
  if (held.value) return seek(to)
  if (!length.value) return
  const at = Math.max(0, Math.min(to, length.value))
  start.value = at
  savePlace(assetId, at, length.value)
}

function show(place: TimePlace): void {
  asked = place
  playFrom(length.value && !hasTime(length.value, place) ? 0 : place.from)
  checkAsked()
}
function checkAsked(): void {
  if (!asked || !length.value) return
  const place = asked
  asked = null
  if (hasTime(length.value, place)) return
  // The player can hold another recording.
  if (held.value) seek(0)
  else start.value = 0
  sayTimeTooLate(place, length.value)
}
watch(length, checkAsked)

const connected = useConnected()
const reading = computed(() => measuring.has(assetId))
const cannotRead = ref(false)
const end = new AbortController()
async function read(): Promise<void> {
  cannotRead.value = false
  try {
    cannotRead.value = !(await measure(props.sound, end.signal))
  } catch { /* The button stays, and the next opening tries again. */ }
}
watch(connected, async (now) => {
  if (now && !length.value) told.value = await lengthOf(recording.url, end.signal)
}, { immediate: true })
watch([connected, readOnly], ([now, reader]) => {
  if (now && !reader && !reading.value && readUnasked(props.sound)) void read()
}, { immediate: true })

function insertTime(): void {
  if (pane.value) window.prksInsertPlaceInNotes?.(pane.value, props.workId)
}

onMounted(() => {
  shownVideo(pane.value!, { time: () => time.value, show, silentSite: () => '' })
  if (props.place?.kind === 'time') show(props.place)
})
onBeforeUnmount(() => end.abort())
</script>

<template>
  <div ref="pane" class="work-pdf-pane work-video-pane work-sound-pane">
    <div class="work-sound">
      <p class="work-sound__facts"><PrksIcon name="music" size="nav" /><span>{{ facts }}</span></p>
      <p v-if="permission" class="work-sound__permission" data-sound-permission>
        <PrksIcon name="quote" size="nav" /><span><strong>{{ t('fieldLabel.work.quotePermission') }}</strong> {{ permission }}</span>
      </p>
      <SoundShape v-if="!recording.left_out" :bars="recording.bars" :length="length" :time="time" :marks="recording.marks" @seek="go" @toggle="playOrPause" />
      <PrksInlineMessage v-if="recording.left_out" tone="warning" data-sound-left-out>{{ t('sound.leftOut') }}</PrksInlineMessage>
      <p v-else-if="reading" class="meta-row" role="status">{{ t('sound.reading') }}</p>
      <p v-else-if="!recording.bars && !readOnly" class="meta-row work-sound__draw" data-prks-edit>
        <span v-if="cannotRead" role="status">{{ t('sound.cannotRead') }}</span>
        <PrksButton v-else size="sm" :disabled="!connected" @click="read">{{ t('sound.draw') }}</PrksButton>
      </p>
      <div class="work-sound__controls">
        <PrksButton :aria-label="t('sound.back')" :disabled="!held && !length" @click="held ? skip(-10) : go(start - 10)">{{ t('sound.backShort') }}</PrksButton>
        <PrksButton class="work-sound__play" variant="primary" data-sound-play :disabled="recording.left_out" :aria-label="playing ? t('sound.pause') : t('sound.play')" :title="playing ? t('sound.pause') : t('sound.play')" @click="playOrPause">
          <PrksIcon :name="playing ? 'pause' : 'play'" size="nav" />
        </PrksButton>
        <PrksButton :aria-label="t('sound.forward')" :disabled="!held && !length" @click="held ? skip(10) : go(start + 10)">{{ t('sound.forwardShort') }}</PrksButton>
        <select class="prks-select work-sound__speed" :aria-label="t('sound.speed')" :value="player.rate" @change="setRate(Number(($event.target as HTMLSelectElement).value))">
          <option v-for="rate in RATES" :key="rate" :value="rate">{{ t('sound.rate', { rate: formatters().number(rate) }) }}</option>
        </select>
        <span class="work-sound__edit" data-prks-edit>
          <PrksButton icon="map-pin" data-sound-mark @click="marks?.add()">{{ t('sound.addMark') }}</PrksButton>
          <PrksButton icon="clock" data-sound-insert @click="insertTime">{{ t('sound.insertTime', { time: clock(time) }) }}</PrksButton>
        </span>
      </div>
      <div v-if="held && player.problem" class="work-sound__problem" role="alert">
        <template v-if="player.problem === 'offline'">
          <span>{{ t('sound.offlineText') }}</span>
          <PrksButton size="sm" @click="toggle">{{ t('common.action.retry') }}</PrksButton>
        </template>
        <template v-else>
          <span>{{ t('sound.unplayableText', { format: formatName(recording.format) }) }}</span>
          <a class="prks-btn prks-btn--secondary prks-btn--sm" :href="recording.url" download>{{ t('sound.download') }}</a>
        </template>
      </div>
      <SoundMarks ref="marks" :work-id="workId" :asset-id="assetId" :recording="recording" :time="time" :length="length" @play="playFrom" />
      <SoundTranscript :work-id="workId" :asset-id="assetId" :recording="recording" :time="time" :found="found" @play="playFrom" />
    </div>
  </div>
</template>

<style scoped>
.work-sound-pane.work-pdf-pane.work-video-pane { overflow-y: auto; background: var(--surface); }
.work-sound {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: var(--space-md);
  box-sizing: border-box;
  width: 100%;
  padding: var(--space-lg);
}
.work-sound p { margin: 0; }
.work-sound__facts { display: flex; align-items: center; gap: var(--space-sm); color: var(--text-secondary); font-size: var(--text-sm); }
.work-sound__permission { display: flex; align-items: flex-start; gap: var(--space-sm); overflow-wrap: anywhere; }
.work-sound__permission strong { font-weight: var(--weight-semibold); }
.work-sound__controls, .work-sound__edit { display: flex; flex-wrap: wrap; gap: var(--space-sm); }
.work-sound__edit { margin-inline-start: auto; }
.work-sound__play { min-width: 64px; }
.work-sound__speed { width: auto; }
.work-sound__problem { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); color: var(--text-danger); font-size: var(--text-sm); }
@container prks-pdf-pane (max-width: 560px) {
  .work-sound { padding: var(--space-md); }
  .work-sound__edit { margin-inline-start: 0; }
}
</style>
