<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onBeforeUnmount, onScopeDispose, ref, watch } from 'vue'
import { newDomId } from '../../components/dom-id'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksPictureState from '../../components/PrksPictureState.vue'
import { useConnected } from '../../components/use-connected'
import { saySiteHasNoStart, sayVideoShorter, shownVideo, type TimePlace } from '../places/open'
import type { SourcePlace } from '../places/place'
import { listening, youtubePlayer, type VideoPlayer } from '../places/video-player'
import { readPlayerSites, usePlayerSites } from '../player-sites/sites'
import { acknowledgedOperation } from '../arguments/work-arguments'
import { allowPlayer, everyPlayerAllowed, playerAllowed } from './allowed-players'
import {
  resolveWorkVideoEmbed,
  VIDEO_IFRAME_ALLOW,
  VIDEO_IFRAME_REFERRER_POLICY,
  VIDEO_IFRAME_TITLE,
  type WorkVideoSource,
} from './video-embed'
import SaveCopy from './pdf-file/SaveCopy.vue'

const props = defineProps<{
  source: WorkVideoSource | null
  workId?: string
  docType?: string
  /** Where a followed link starts the video. */
  place?: SourcePlace | null
}>()

const sites = usePlayerSites()
const presentation = computed(() =>
  resolveWorkVideoEmbed(props.source ?? { provider: '', providerId: '', sourceUrl: '' }, sites.value),
)
const player = computed(() => (presentation.value.state === 'embed' ? presentation.value.player : null))
/** A source with books and sound: a person opens an item, and its player lists the parts under it. */
const opens = computed(() => !!player.value?.opens)
/** The page of what can be saved as a PDF: not a video or a recording. */
const copyOf = computed(() => (player.value && opens.value && props.workId && props.docType !== 'online' ? player.value.page : ''))
const linkHref = computed(() => (presentation.value.state === 'link' ? presentation.value.href : ''))
const site = computed(() => player.value?.name ?? '')
const host = computed(() => player.value?.host ?? '')

const key = computed(() => player.value?.key ?? '')
/** The video a person asked for here; another one waits for its own Play. */
const askedFor = ref('')
const autoplayFor = ref('')
const start = ref<number>()
/** A followed link loads the frame again: a new `#t=` in the address of a Vimeo player does not move it. */
const turn = ref(0)
const allowed = computed(() => !!player.value && playerAllowed(player.value.site))
// Without the list of the Library's sites, a site that is switched off must not load.
const playerSrc = computed(() => {
  if (!player.value || !sites.value || !(allowed.value || askedFor.value === key.value)) return ''
  const src = player.value.src(autoplayFor.value === key.value, start.value)
  return player.value.site === 'youtube' ? listening(src) : src
})
function play(): void {
  askedFor.value = autoplayFor.value = key.value
  needSites()
}
const sitesMissing = ref(false)
function needSites(): void {
  sitesMissing.value = false
  if (!sites.value) void readPlayerSites().catch(() => { sitesMissing.value = true })
}
function setAlways(event: Event): void {
  if (!player.value) return
  allowPlayer(player.value.site, (event.target as HTMLInputElement).checked)
}

const picture = computed(() => (props.source?.picture && window.prksSafeWorkThumbSrc?.(props.source.picture)) || '')
const brokenPicture = ref('')
// The server gives a picture only when a file it has names it: a file created just now is still on its way.
onScopeDispose(window.prksSync?.subscribe?.((event) => {
  if (acknowledgedOperation(event) === 'CREATE_WORK') brokenPicture.value = ''
}) ?? (() => {}))

// PRKS can lose its own server while the site still answers, so a player that is there stays.
const connected = useConnected()
const loadedFor = ref('')
// Clearing the permission, here, in another pane or in another tab, keeps a player that is there.
watch(allowed, (now) => { if (!now && loadedFor.value === key.value) askedFor.value = key.value })
watch([connected, playerSrc], ([now, src]) => { if (now && src) loadedFor.value = key.value }, { immediate: true })
const offline = computed(() => (sitesMissing.value && !sites.value) || (!connected.value && loadedFor.value !== key.value))
function retry(): void {
  needSites()
  loadedFor.value = key.value
}
const noticeId = newDomId()
const lead = computed(() => {
  const now = presentation.value
  return now.state === 'link' && now.off ? t('work.surface.siteOff', { site: now.off }) : t('work.surface.noEmbed')
})

const pane = ref<HTMLElement | null>(null)
const frame = ref<HTMLIFrameElement | null>(null)
let live: VideoPlayer | null = null
/** The time that the frame opens with. A later one goes to the player that is there. */
let asked: TimePlace | undefined
/** The end of a span is a whole second, so it can be after the last part of one. */
const has = (length: number, place: TimePlace) => place.from < length && (place.to ?? 0) <= Math.ceil(length)
function checkLength(length: number): void {
  if (!asked || has(length, asked)) return
  live?.seek(0)
  sayVideoShorter(asked, length)
  asked = undefined
}
/** A link to a time is a Play for that video. */
function playAt(place: TimePlace): void {
  if (player.value && place.from && !player.value.takesStart) {
    saySiteHasNoStart(place, site.value)
    if (frame.value) return
  }
  asked = place
  start.value = place.from
  turn.value += 1
  play()
}
watch(frame, (element) => {
  live?.stop()
  live = element && player.value?.site === 'youtube' ? youtubePlayer(element, checkLength) : null
}, { flush: 'sync' })
watch(key, () => {
  start.value = undefined
  asked = undefined
}, { flush: 'sync' })
if (props.place?.kind === 'time') playAt(props.place)
// The pane is another element after its site was switched off and on.
watch(pane, (element) => {
  if (element) shownVideo(element, {
    time: () => live?.time() ?? null,
    silentSite: () => (player.value?.site === 'youtube' ? '' : site.value),
    show(place) {
      if (!live) return playAt(place)
      asked = place
      const length = live.length()
      if (length && !has(length, place)) checkLength(length)
      else live.seek(place.from)
    },
  })
}, { flush: 'sync' })
onBeforeUnmount(() => { live?.stop() })
</script>

<template>
  <div v-if="player" ref="pane" class="work-pdf-pane work-video-pane">
    <PrksPictureState v-if="offline" class="work-video-pane__offline" picture="plug" :heading="t('work.surface.videoOffline')" :message="t('work.surface.videoOfflineText')">
      <PrksButton @click="retry">{{ t('work.surface.videoRetry') }}</PrksButton>
    </PrksPictureState>
    <template v-else>
      <div class="prks-work-video-frame" :class="{ 'prks-work-video-frame--fill': opens }">
        <iframe
          v-if="playerSrc"
          :key="turn"
          ref="frame"
          :src="playerSrc"
          :allow="VIDEO_IFRAME_ALLOW"
          :referrerpolicy="VIDEO_IFRAME_REFERRER_POLICY"
          :title="VIDEO_IFRAME_TITLE()"
          allowfullscreen
        ></iframe>
        <div v-else class="work-video-poster">
          <img v-if="picture && picture !== brokenPicture" :src="picture" alt="" @error="brokenPicture = picture">
          <button type="button" class="work-video-poster__play" data-prks-video-play :aria-describedby="noticeId" @click="play">
            <span class="work-video-poster__symbol" aria-hidden="true"><PrksIcon name="play" /></span>
            {{ t(opens ? 'work.surface.openFrom' : 'work.surface.playFrom', { host }) }}
          </button>
          <p :id="noticeId" class="work-video-poster__notice">{{ t(opens ? 'work.surface.openNotice' : 'work.surface.playNotice', { site }) }}</p>
        </div>
      </div>
      <label v-if="!everyPlayerAllowed()" class="work-video-always">
        <input type="checkbox" :checked="allowed" @change="setAlways">
        {{ t(opens ? 'work.surface.alwaysOpen' : 'work.surface.alwaysPlay', { site }) }}
      </label>
      <SaveCopy v-if="copyOf" :key="copyOf" :work-id="workId!" :address="copyOf" drop />
    </template>
  </div>
  <div v-else class="work-pdf-pane work-pdf-pane--empty">
    <p class="work-pdf-empty">
      {{ lead }}<template v-if="linkHref">{{ ' ' }}<a :href="linkHref" target="_blank" rel="noopener">{{ t('work.surface.openLink') }}</a></template>
    </p>
  </div>
</template>

<style scoped>
.work-video-poster {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-sm);
  width: 100%;
  max-height: 100%;
  aspect-ratio: 16 / 9;
  padding: var(--space-md);
  overflow: hidden;
  background: #14181f;
  color: #fff;
  text-align: center;
}
.work-video-poster > img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0.3;
}
.work-video-poster__play {
  display: inline-flex;
  position: relative;
  flex-direction: column;
  align-items: center;
  gap: var(--space-sm);
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  cursor: pointer;
}
.work-video-poster__play:focus-visible { outline-color: currentColor; }
.work-video-poster__symbol {
  display: grid;
  place-items: center;
  width: 64px;
  height: 64px;
  background: var(--accent);
}
.work-video-poster__notice {
  position: relative;
  max-width: 34rem;
  margin: 0;
  font-size: var(--text-sm);
}
.work-video-always {
  display: inline-flex;
  flex: none;
  align-items: center;
  align-self: flex-end;
  gap: var(--space-xs);
  margin: 0 var(--space-md) var(--space-sm);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  cursor: pointer;
}
.work-video-always > input { width: 1rem; height: 1rem; margin: 0; accent-color: var(--accent); }
@media (any-pointer: coarse) {
  .work-video-always { min-height: 44px; margin-bottom: 0; }
}
</style>
