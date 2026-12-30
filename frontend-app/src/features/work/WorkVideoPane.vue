<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksPictureState from '../../components/PrksPictureState.vue'
import { useConnected } from '../../components/use-connected'
import { sayVideoShorter, shownVideo, type TimePlace } from '../places/open'
import type { SourcePlace } from '../places/place'
import { youtubePlayer, type VideoPlayer } from '../places/video-player'
import {
  playerSrc,
  resolveWorkVideoEmbed,
  VIDEO_IFRAME_ALLOW,
  VIDEO_IFRAME_REFERRER_POLICY,
  VIDEO_IFRAME_TITLE,
  type WorkVideoSource,
} from './video-embed'

const props = defineProps<{
  source: WorkVideoSource | null
  /** Where a followed link starts the video. */
  place?: SourcePlace | null
}>()

const presentation = computed(() =>
  resolveWorkVideoEmbed(props.source ?? { provider: '', providerId: '', sourceUrl: '' }),
)
const embedSrc = computed(() => (presentation.value.state === 'embed' ? presentation.value.src : ''))
const linkHref = computed(() => (presentation.value.state === 'link' ? presentation.value.href : ''))
// PRKS can lose its own server while YouTube still answers, so a player that is there stays.
const connected = useConnected()
const loaded = ref(connected.value)
watch(connected, (now) => { if (now) loaded.value = true })
const lead = computed(() => t('work.surface.noEmbed'))

const pane = ref<HTMLElement | null>(null)
const frame = ref<HTMLIFrameElement | null>(null)
let player: VideoPlayer | null = null
/** The time that the frame opens with. A later one goes to the player that is there. */
let asked: TimePlace | undefined = props.place?.kind === 'time' ? props.place : undefined
const start = ref(asked?.from)
/** The end of a span is a whole second, so it can be after the last part of one. */
const has = (length: number, place: TimePlace) => place.from < length && (place.to ?? 0) <= Math.ceil(length)
function checkLength(length: number): void {
  if (!asked || has(length, asked)) return
  player?.seek(0)
  sayVideoShorter(asked, length)
  asked = undefined
}
watch(frame, (element) => {
  player?.stop()
  player = element && youtubePlayer(element, checkLength)
}, { flush: 'sync' })
watch(embedSrc, () => {
  start.value = undefined
  asked = undefined
}, { flush: 'sync' })
onMounted(() => {
  if (!pane.value) return
  shownVideo(pane.value, {
    time: () => player?.time() ?? null,
    show(place) {
      asked = place
      const length = player?.length()
      if (!player) start.value = place.from
      else if (length && !has(length, place)) checkLength(length)
      else player.seek(place.from)
    },
  })
})
onBeforeUnmount(() => { player?.stop() })
</script>

<template>
  <div v-if="embedSrc" ref="pane" class="work-pdf-pane work-video-pane">
    <PrksPictureState v-if="!loaded" class="work-video-pane__offline" picture="plug" :heading="t('work.surface.videoOffline')" :message="t('work.surface.videoOfflineText')">
      <PrksButton @click="loaded = true">{{ t('work.surface.videoRetry') }}</PrksButton>
    </PrksPictureState>
    <div v-else class="prks-work-video-frame">
      <iframe
        ref="frame"
        :src="playerSrc(embedSrc, start)"
        :allow="VIDEO_IFRAME_ALLOW"
        :referrerpolicy="VIDEO_IFRAME_REFERRER_POLICY"
        :title="VIDEO_IFRAME_TITLE()"
        allowfullscreen
      ></iframe>
    </div>
  </div>
  <div v-else class="work-pdf-pane work-pdf-pane--empty">
    <p class="work-pdf-empty">
      {{ lead }}<template v-if="linkHref">{{ ' ' }}<a :href="linkHref" target="_blank" rel="noopener">{{ t('work.surface.openLink') }}</a></template>
    </p>
  </div>
</template>
