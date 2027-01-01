import { computed, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import { hasTime, sayTimeTooLate, shownVideo, type TimePlace } from '../places/open'
import type { SourcePlace } from '../places/place'
import { play, player, savePlace, seek, toggle } from './player'
import type { WorkSound } from './recordings'

export interface RecordingPane {
  readonly workId: string
  readonly title: string
  readonly sound: WorkSound
  /** Where a followed link starts the recording. */
  readonly place?: SourcePlace | null
}

/** A recording on a page: where it stands, and what plays, seeks and links do there. */
export function useRecording(props: RecordingPane, pane: Ref<HTMLElement | null>, file: {
  /** What the file itself says, or 0. */
  readonly length: Ref<number>
  /** The element of a video. */
  readonly screen?: Ref<HTMLVideoElement | null>
}): {
  held: ComputedRef<boolean>
  playing: ComputedRef<boolean>
  time: ComputedRef<number>
  length: ComputedRef<number>
  playFrom: (at: number) => void
  playOrPause: () => void
  go: (to: number) => void
} {
  const { assetId, recording } = props.sound
  /** The player holds this recording, and a video in this pane. */
  const held = computed(() => player.sound?.assetId === assetId && (!file.screen || player.sound.screen === file.screen.value))
  const playing = computed(() => held.value && player.playing)
  /** The time of a followed link, until the length tells whether the recording has it. */
  let asked: TimePlace | null = null
  /** Where Play starts while the player holds another recording, or none. */
  const start = ref(stoppedAt())
  const time = computed(() => (held.value ? player.time : start.value))
  const length = computed(() => (recording.duration_ms ?? 0) / 1000 || (held.value ? player.length : 0) || file.length.value)
  watch(held, (now, before) => {
    if (!before || now) return
    asked = null
    start.value = stoppedAt()
  })

  function stoppedAt(): number {
    if (window.prksGetPdfRememberLastPageEnabled?.() === false) return 0
    return (window.prksReadingPlaces?.open(assetId, props.sound.left)?.page ?? 1) - 1
  }

  function playFrom(at: number): void {
    if (recording.left_out) {
      start.value = at
      return
    }
    play({ workId: props.workId, assetId, title: props.title, url: recording.url, ...(file.screen?.value && { screen: file.screen.value }) }, at)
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
    if (held.value) seek(0)
    else start.value = 0
    sayTimeTooLate(place, length.value)
  }
  watch(length, checkAsked)

  onMounted(() => {
    shownVideo(pane.value!, { time: () => time.value, show, silentSite: () => '' })
    if (props.place?.kind === 'time') show(props.place)
  })
  return { held, playing, time, length, playFrom, playOrPause, go }
}
