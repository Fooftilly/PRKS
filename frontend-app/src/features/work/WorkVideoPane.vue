<script setup lang="ts">
import { t } from '../../i18n'
import { computed, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksPictureState from '../../components/PrksPictureState.vue'
import { useConnected } from '../../components/use-connected'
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
</script>

<template>
  <div v-if="embedSrc" class="work-pdf-pane work-video-pane">
    <PrksPictureState v-if="!loaded" class="work-video-pane__offline" picture="plug" :heading="t('work.surface.videoOffline')" :message="t('work.surface.videoOfflineText')">
      <PrksButton @click="loaded = true">{{ t('work.surface.videoRetry') }}</PrksButton>
    </PrksPictureState>
    <div v-else class="prks-work-video-frame">
      <iframe
        :src="embedSrc"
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
