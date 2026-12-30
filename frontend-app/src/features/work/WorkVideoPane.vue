<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onScopeDispose, ref, watch } from 'vue'
import { newDomId } from '../../components/dom-id'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksPictureState from '../../components/PrksPictureState.vue'
import { useConnected } from '../../components/use-connected'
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

const props = defineProps<{
  source: WorkVideoSource | null
}>()

const sites = usePlayerSites()
const presentation = computed(() =>
  resolveWorkVideoEmbed(props.source ?? { provider: '', providerId: '', sourceUrl: '' }, sites.value),
)
const player = computed(() => (presentation.value.state === 'embed' ? presentation.value.player : null))
/** The Internet Archive has books and sound too, and its player lists the recordings under it. */
const archived = computed(() => player.value?.site === 'archive')
const linkHref = computed(() => (presentation.value.state === 'link' ? presentation.value.href : ''))
const site = computed(() => player.value?.name ?? '')
const host = computed(() => player.value?.host ?? '')

const key = computed(() => player.value?.key ?? '')
/** The video a person asked for here; another one waits for its own Play. */
const askedFor = ref('')
const autoplayFor = ref('')
const allowed = computed(() => !!player.value && playerAllowed(player.value.site))
// Without the list of the Library's sites, a site that is switched off must not load.
const playerSrc = computed(() =>
  player.value && sites.value && (allowed.value || askedFor.value === key.value) ? player.value.src(autoplayFor.value === key.value) : '',
)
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
</script>

<template>
  <div v-if="player" class="work-pdf-pane work-video-pane">
    <PrksPictureState v-if="offline" class="work-video-pane__offline" picture="plug" :heading="t('work.surface.videoOffline')" :message="t('work.surface.videoOfflineText')">
      <PrksButton @click="retry">{{ t('work.surface.videoRetry') }}</PrksButton>
    </PrksPictureState>
    <template v-else>
      <div class="prks-work-video-frame" :class="{ 'prks-work-video-frame--fill': archived }">
        <iframe
          v-if="playerSrc"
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
            {{ t(archived ? 'work.surface.openFrom' : 'work.surface.playFrom', { host }) }}
          </button>
          <p :id="noticeId" class="work-video-poster__notice">{{ t(archived ? 'work.surface.openNotice' : 'work.surface.playNotice', { site }) }}</p>
        </div>
      </div>
      <label v-if="!everyPlayerAllowed()" class="work-video-always">
        <input type="checkbox" :checked="allowed" @change="setAlways">
        {{ t(archived ? 'work.surface.alwaysOpen' : 'work.surface.alwaysPlay', { site }) }}
      </label>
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
