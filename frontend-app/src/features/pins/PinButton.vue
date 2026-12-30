<script setup lang="ts">
import { computed, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { t } from '../../i18n'
import { pinned, PINS_MAX, samePin, type PinType } from './pins'

const props = defineProps<{ type: PinType; id: string; title: string }>()

const isPinned = computed(() => pinned.value.some((pin) => samePin(pin, props)))

watch([() => props.type, () => props.id, () => props.title, isPinned], () => {
  if (isPinned.value && props.title) window.prksPins?.named({ type: props.type, id: props.id, title: props.title })
}, { immediate: true })

function toggle(): void {
  const { type, id, title } = props
  if (isPinned.value) window.prksPins?.unpin({ type, id, title })
  else if (window.prksPins?.pin({ type, id, title }) === false) {
    void window.prksAlertDialog?.({ title: t('pins.pin'), message: t('pins.full', { max: PINS_MAX }) })
  }
}
</script>

<template>
  <PrksIconButton
    class="prks-pin-button"
    variant="ghost"
    size="sm"
    :label="t('pins.pin')"
    :title="t(isPinned ? 'pins.unpin' : 'pins.pin')"
    :aria-pressed="isPinned"
    @click="toggle"
  >
    <PrksIcon name="pin" size="nav" />
  </PrksIconButton>
</template>

<style scoped>
.prks-pin-button { flex: none; color: var(--text-secondary); }
.prks-pin-button[aria-pressed="true"] { background: var(--surface-selected); color: var(--text-primary); }
.prks-pin-button[aria-pressed="true"] :deep(svg) { fill: currentColor; }
@media (any-pointer: coarse), (max-width: 900px) {
  .prks-pin-button { min-width: 44px; min-height: 44px; }
}
</style>
