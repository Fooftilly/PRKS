<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Transcript } from '../../api/recordings'
import { soundIsThere } from '../../api/recordings'
import { requestFailureText } from '../../api/failure-text'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useConnected } from '../../components/use-connected'
import { formatters, t, type LiveText } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'
import { formatByteSize } from '../create-forms/new-file/byte-size'
import { readOnly } from '../library-role/role'
import { clock, type SourcePlace } from '../places/place'
import { player, RATES, setRate, stop, toggle } from '../sound/player'
import type { WorkSound } from '../sound/recordings'
import SoundMarks from '../sound/SoundMarks.vue'
import SoundShape from '../sound/SoundShape.vue'
import SoundTranscript from '../sound/SoundTranscript.vue'
import { languageOf } from '../sound/transcript-file'
import { useRecording } from '../sound/use-recording'
import { useSoundOnScreen } from '../sound/visible'
import { showMessage } from '../undo/undo'
import { videoFormatName } from './formats'
import { frameOf } from './frame'
import { keepCover, measureVideo, wantsMeasure } from './measure'
import { subtitlesOf } from './subtitles'

const props = defineProps<{
  workId: string
  title: string
  sound: WorkSound
  dated: string
  permission: string
  /** Where a followed link starts the video. */
  place?: SourcePlace | null
  /** What the search found in the subtitles: the first one that it holds is shown. */
  found?: readonly string[] | null
  /** It stands beside the main file of its source: its times and pictures are not those of the source. */
  further?: boolean
}>()

const { assetId, recording } = props.sound
const pane = ref<HTMLElement | null>(null)
const stage = ref<HTMLElement | null>(null)
const screen = ref<HTMLVideoElement | null>(null)
const marks = ref<InstanceType<typeof SoundMarks> | null>(null)
useSoundOnScreen(pane, assetId)

const ownLength = ref(0)
const { held, playing, time, length, playFrom, playOrPause, go } = useRecording(props, pane, { screen, length: ownLength })

const date = computed(() => {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(props.dated) ?? []
  return day ? formatters().calendarDate(Number(year), Number(month), Number(day)) : props.dated
})
const format = computed(() => videoFormatName(recording.format) ?? recording.format)
const facts = computed(() => joinFacts([
  date.value, length.value ? clock(length.value) : '', format.value, formatByteSize(recording.byte_size),
]))

// -- what this browser can show -----------------------------------------------------------

const onlySound = ref(false)
const ownProblem = ref<'offline' | 'unplayable' | null>(null)
const problem = computed(() => (held.value ? player.problem : ownProblem.value))
function known(): void {
  const video = screen.value!
  if (Number.isFinite(video.duration)) ownLength.value = video.duration
  onlySound.value = !video.videoWidth
  ownProblem.value = null
  if (!held.value) video.currentTime = time.value
}
async function failed(): Promise<void> {
  if (!held.value) ownProblem.value = await soundIsThere(recording.url) ? 'unplayable' : 'offline'
}
function again(): void {
  if (held.value) return toggle()
  ownProblem.value = null
  screen.value?.load()
}
/** The picture follows the line while nothing plays. */
function show(to: number): void {
  go(to)
  if (!held.value && ownLength.value) screen.value!.currentTime = time.value
}

// -- the full screen ------------------------------------------------------------------------

const full = ref(false)
const fullChanged = () => { full.value = document.fullscreenElement === stage.value }
async function fullScreen(): Promise<void> {
  if (full.value) return document.exitFullscreen()
  // An iPhone puts only the video itself on the full screen.
  if (!stage.value!.requestFullscreen) return (screen.value as HTMLVideoElement & { webkitEnterFullscreen?: () => void }).webkitEnterFullscreen?.()
  await stage.value!.requestFullscreen().catch(() => {})
}

// -- the subtitles --------------------------------------------------------------------------

let subtitles: ReturnType<typeof subtitlesOf> | null = null
const said = ref<Transcript | null>(null)
const withSubtitles = ref(true)
const timed = computed(() => !!said.value?.cues.some((cue) => cue.at_ms != null))
function putSubtitles(): void {
  subtitles?.put(said.value, languageOf(said.value?.name ?? '') ?? '')
  subtitles?.show(withSubtitles.value)
}
watch(said, putSubtitles)
watch(withSubtitles, (on) => subtitles?.show(on))

function key(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || recording.left_out) return
  const own = (event.target as Element).closest('button, select')
  const letter = event.key.toLowerCase()
  if (event.key === ' ' && !own) playOrPause()
  else if (event.key === 'ArrowLeft' && !own) show(time.value - 5)
  else if (event.key === 'ArrowRight' && !own) show(time.value + 5)
  else if (letter === 'f') void fullScreen()
  else if (letter === 'c' && timed.value) withSubtitles.value = !withSubtitles.value
  else return
  event.preventDefault()
}

// -- pictures of the video --------------------------------------------------------------------

const connected = useConnected()
const pictureProblem = ref<LiveText | null>(null)
const busy = ref(false)
async function insertPicture(): Promise<void> {
  pictureProblem.value = null
  const picture = await frameOf(screen.value!)
  if (!picture) pictureProblem.value = () => t('video.noPicture')
  else if (pane.value) window.prksInsertPictureInNotes?.(pane.value, props.workId, picture, Math.floor(screen.value!.currentTime))
}
async function useAsCover(): Promise<void> {
  busy.value = true
  pictureProblem.value = null
  try {
    if (await keepCover(props.sound, screen.value!, true)) showMessage(t('video.coverKept'))
    else pictureProblem.value = () => t('video.noPicture')
  } catch (error) {
    pictureProblem.value = requestFailureText(error, () => t('video.coverNotKept'))
  } finally {
    busy.value = false
  }
}
function insertTime(): void {
  if (pane.value) window.prksInsertPlaceInNotes?.(pane.value, props.workId)
}

const end = new AbortController()
watch([connected, readOnly], ([now, reader]) => {
  // The next opening tries again.
  if (now && !reader && wantsMeasure(props.sound)) void measureVideo(props.sound, end.signal).catch(() => {})
}, { immediate: true })

onMounted(() => {
  if (screen.value) subtitles = subtitlesOf(screen.value)
  putSubtitles()
  document.addEventListener('fullscreenchange', fullChanged)
})
onBeforeUnmount(() => {
  end.abort()
  if (held.value) stop()
  document.removeEventListener('fullscreenchange', fullChanged)
})
</script>

<template>
  <div ref="pane" class="work-pdf-pane work-video-pane work-video-file">
    <PrksInlineMessage v-if="recording.left_out" class="work-video-file__left-out" tone="warning" data-sound-left-out>{{ t('video.leftOut') }}</PrksInlineMessage>
    <div v-else ref="stage" class="work-video-file__stage" :class="{ 'work-video-file__stage--full': full }" @keydown="key">
      <video
        ref="screen" class="work-video-file__screen" :src="recording.url" preload="metadata" playsinline tabindex="0" :aria-label="t('video.keys')"
        data-video-screen @click="playOrPause" @loadedmetadata="known" @error="failed"
      ></video>
      <div class="work-video-file__controls">
        <SoundShape line :bars="null" :length="length" :time="time" :marks="recording.marks" @seek="show" @toggle="playOrPause" />
        <div class="work-video-file__row">
          <PrksButton size="sm" :aria-label="t('sound.back')" @click="show(time - 10)">{{ t('sound.backShort') }}</PrksButton>
          <PrksButton class="work-video-file__play" size="sm" variant="primary" data-sound-play :aria-label="playing ? t('sound.pause') : t('sound.play')" :title="playing ? t('sound.pause') : t('sound.play')" @click="playOrPause">
            <PrksIcon :name="playing ? 'pause' : 'play'" size="nav" />
          </PrksButton>
          <PrksButton size="sm" :aria-label="t('sound.forward')" @click="show(time + 10)">{{ t('sound.forwardShort') }}</PrksButton>
          <select class="prks-select work-video-file__speed" :aria-label="t('sound.speed')" :value="player.rate" @change="setRate(Number(($event.target as HTMLSelectElement).value))">
            <option v-for="rate in RATES" :key="rate" :value="rate">{{ t('sound.rate', { rate: formatters().number(rate) }) }}</option>
          </select>
          <span class="work-video-file__end">
            <PrksIconButton v-if="timed" :label="t('video.showSubtitles')" :title="t('video.showSubtitles')" :aria-pressed="withSubtitles" data-video-subtitles @click="withSubtitles = !withSubtitles"><PrksIcon name="captions" size="nav" /></PrksIconButton>
            <PrksIconButton :label="full ? t('video.leaveFullScreen') : t('video.fullScreen')" :title="full ? t('video.leaveFullScreen') : t('video.fullScreen')" data-video-full @click="fullScreen"><PrksIcon :name="full ? 'minimize' : 'maximize'" size="nav" /></PrksIconButton>
          </span>
        </div>
      </div>
    </div>
    <div class="work-video-file__below">
      <div v-if="problem || onlySound" class="work-video-file__problem" role="alert" data-video-problem>
        <template v-if="problem === 'offline'">
          <span>{{ t('video.offlineText') }}</span>
          <PrksButton size="sm" @click="again">{{ t('common.action.retry') }}</PrksButton>
        </template>
        <template v-else>
          <span>{{ problem ? t('video.unplayableText', { format }) : t('video.onlySoundText') }}</span>
          <a class="prks-btn prks-btn--secondary prks-btn--sm" :href="recording.url" download>{{ t('video.download') }}</a>
        </template>
      </div>
      <div v-if="!recording.left_out" class="work-video-file__row" data-prks-edit>
        <PrksButton v-if="!further" size="sm" icon="clock" data-sound-insert @click="insertTime">{{ t('sound.insertTime', { time: clock(time) }) }}</PrksButton>
        <PrksButton v-if="!further" size="sm" icon="image" data-video-picture :disabled="!connected || !!problem || onlySound" @click="insertPicture">{{ t('video.insertPicture') }}</PrksButton>
        <PrksButton size="sm" icon="map-pin" data-sound-mark @click="marks?.add()">{{ t('sound.addMark') }}</PrksButton>
        <PrksButton v-if="!further" size="sm" variant="ghost" data-video-cover :busy="busy" :disabled="!connected || !!problem || onlySound" @click="useAsCover">{{ t('video.cover') }}</PrksButton>
      </div>
      <p v-if="pictureProblem" class="prks-status prks-status--danger" role="alert">{{ pictureProblem() }}</p>
      <p class="work-video-file__facts">{{ facts }}</p>
      <p v-if="permission" class="work-video-file__permission" data-sound-permission>
        <PrksIcon name="quote" size="nav" /><span><strong>{{ t('fieldLabel.work.quotePermission') }}</strong> {{ permission }}</span>
      </p>
      <SoundTranscript video :work-id="workId" :asset-id="assetId" :recording="recording" :time="time" :found="found" @play="playFrom" @shown="said = $event" />
      <SoundMarks ref="marks" :work-id="workId" :asset-id="assetId" :recording="recording" :time="time" :length="length" @play="playFrom" />
    </div>
  </div>
</template>

<style scoped>
.work-video-file.work-pdf-pane.work-video-pane { overflow-y: auto; background: var(--surface); }
.work-video-file__left-out { margin: var(--space-lg) var(--space-lg) 0; }
.work-video-file__stage { display: flex; flex: none; flex-direction: column; background: var(--surface); }
.work-video-file__screen { display: block; width: 100%; max-height: 62vh; background: #000; cursor: pointer; }
.work-video-file__screen:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.work-video-file__controls { flex: none; padding: var(--space-sm) var(--space-md); }
.work-video-file__stage--full .work-video-file__screen { flex: 1 1 0; min-height: 0; max-height: none; }
.work-video-file__row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.work-video-file__play { min-width: 56px; }
.work-video-file__speed { width: auto; }
.work-video-file__end { display: flex; gap: var(--space-xs); margin-inline-start: auto; }
.work-video-file__end [aria-pressed="true"] { background: var(--surface-selected); color: var(--text-primary); }
.work-video-file__below { display: flex; flex: none; flex-direction: column; gap: var(--space-md); padding: var(--space-sm) var(--space-md) var(--space-lg); }
.work-video-file__below p { margin: 0; }
.work-video-file__facts { color: var(--text-secondary); font-size: var(--text-sm); }
.work-video-file__permission { display: flex; align-items: flex-start; gap: var(--space-sm); overflow-wrap: anywhere; }
.work-video-file__permission strong { font-weight: var(--weight-semibold); }
.work-video-file__problem { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); color: var(--text-danger); font-size: var(--text-sm); }
</style>
