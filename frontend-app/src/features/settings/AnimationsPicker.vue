<script setup lang="ts">
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { t, type PlainMessageKey } from '../../i18n'
import { animationChoice, chooseAnimations, chooseStopButton, stopButtonChosen, type AnimationChoice } from '../../motion'
import SettingsSwitch from './SettingsSwitch.vue'

const CHOICES = [
  { id: 'system', label: 'settings.animations.system' },
  { id: 'on', label: 'settings.animations.on' },
  { id: 'reduced', label: 'settings.animations.reduced' },
] as const satisfies readonly { id: AnimationChoice, label: PlainMessageKey }[]
</script>

<template>
  <section class="prks-settings-section" aria-labelledby="prks-settings-animations-heading">
    <PrksSectionHeader id="prks-settings-animations-heading">
      {{ t('settings.animations.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.thisDevice') }}</span>
    </PrksSectionHeader>
    <div
      class="prks-settings-options prks-segmented prks-segmented--normal"
      role="group"
      :aria-label="t('settings.animations.choose')"
      aria-describedby="prks-settings-animations-help"
    >
      <button
        v-for="choice in CHOICES"
        :key="choice.id"
        type="button"
        class="prks-segmented__btn"
        :data-prks-animations-choice="choice.id"
        :aria-pressed="animationChoice === choice.id"
        @click="chooseAnimations(choice.id)"
      >{{ t(choice.label) }}</button>
    </div>
    <p id="prks-settings-animations-help" class="prks-settings-hint">{{ t('settings.animations.help') }}</p>
    <SettingsSwitch
      id="prks-setting-stop-animations"
      class="stop-switch"
      :on="stopButtonChosen"
      :label="t('settings.animations.stopButton')"
      labelled-by="prks-lbl-stop-animations"
      described-by="prks-hint-stop-animations"
      @click="chooseStopButton(!stopButtonChosen)"
    >{{ t('settings.animations.stopButtonHint') }}</SettingsSwitch>
  </section>
</template>

<style scoped>
.stop-switch {
  margin-top: var(--space-md);
}
</style>
