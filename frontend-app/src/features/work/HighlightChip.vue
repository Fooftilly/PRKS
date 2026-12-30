<script setup lang="ts">
import PrksIcon from '../../components/PrksIcon.vue'

/** The color of a highlight with the icon of its meaning. It names nothing: the name stands beside it. */
defineProps<{ color: string; icon?: string; ink?: string }>()
</script>

<template>
  <span class="prks-highlight-chip" :class="{ 'prks-highlight-chip--soft': ink }" :style="{ backgroundColor: color, color: ink }" aria-hidden="true">
    <PrksIcon v-if="icon" :name="icon" size="nav" />
  </span>
</template>

<style scoped>
/* The colors are the same in a dark theme, and so is the icon on them. */
.prks-highlight-chip {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  color: #0f172a;
  border: 1px solid #475569;
}
.prks-highlight-chip--soft {
  background-image: linear-gradient(rgb(255 255 255 / 45%), rgb(255 255 255 / 45%));
  border: 0;
}
.prks-highlight-chip > span { display: inline-flex; }
</style>
