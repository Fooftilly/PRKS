<script setup lang="ts">
import { computed } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { t } from '../../i18n'
import { clock, placeFragment } from '../places/place'
import { player, stop, toggle } from './player'
import { soundOffScreen } from './visible'

const times = computed(() => [clock(player.time), player.length ? clock(player.length) : ''].filter(Boolean).join(' / '))
/** The recording by its id: another file can become the main one while it plays. */
const place = computed(() => soundOffScreen.value && placeFragment({ kind: 'file', file: soundOffScreen.value.assetId }))
</script>

<template>
  <section v-if="soundOffScreen" class="now-playing" :aria-label="t('sound.nowPlaying')">
    <PrksIconButton variant="ghost" :label="player.playing ? t('sound.pause') : t('sound.play')" @click="toggle">
      <PrksIcon :name="player.playing ? 'pause' : 'play'" size="nav" />
    </PrksIconButton>
    <a class="now-playing__title" dir="auto" :href="`#/works/${encodeURIComponent(soundOffScreen.workId)}`" :data-prks-place="place">{{ soundOffScreen.title }}</a>
    <span class="now-playing__times">{{ times }}</span>
    <span v-if="player.problem" class="prks-status prks-status--danger" role="alert">{{ t(player.problem === 'offline' ? 'sound.offline' : 'sound.unplayable') }}</span>
    <PrksIconButton variant="ghost" :label="t('sound.stop')" @click="stop">
      <PrksIcon name="x" size="nav" />
    </PrksIconButton>
  </section>
</template>

<style scoped>
.now-playing {
  margin-bottom: var(--space-sm);
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-xs) var(--space-md);
  border-bottom: 1px solid var(--border);
  background: var(--surface-muted);
  font-size: var(--text-sm);
}
.now-playing__title { overflow: hidden; color: var(--text-primary); text-overflow: ellipsis; white-space: nowrap; }
.now-playing__times { flex: none; margin-inline-end: auto; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
@media (any-pointer: coarse) {
  .now-playing__title { display: flex; align-items: center; min-height: 44px; }
}
</style>
