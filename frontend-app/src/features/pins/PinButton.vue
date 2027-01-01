<script setup lang="ts">
import { computed, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { t } from '../../i18n'
import { lookOf } from '../looks/looks'
import { pinned, PINS_MAX, samePin, type Pin, type PinType } from './pins'

/** `record`: the folder or Research Project, which can have an own color and symbol. */
const props = defineProps<{ type: PinType; id: string; title: string; record?: { color?: unknown; symbol?: unknown } }>()

const pin = computed((): Pin => ({ type: props.type, id: props.id, title: props.title, ...lookOf(props.record) }))

const isPinned = computed(() => pinned.value.some((other) => samePin(other, pin.value)))

watch([pin, isPinned], () => {
  if (isPinned.value && props.title) window.prksPins?.changed(pin.value)
}, { immediate: true })

function toggle(): void {
  if (isPinned.value) window.prksPins?.unpin(pin.value)
  else if (window.prksPins?.pin(pin.value) === false) {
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
