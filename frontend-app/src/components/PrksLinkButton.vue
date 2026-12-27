<script setup lang="ts">
type Variant = 'primary' | 'secondary'
type Size = 'sm' | 'md'

withDefaults(
  defineProps<{
    href: string
    variant?: Variant
    size?: Size
  }>(),
  {
    variant: 'secondary',
  },
)
</script>

<template>
  <a
    class="prks-btn"
    :class="{
      'prks-btn--primary': variant === 'primary',
      'prks-btn--secondary': variant === 'secondary',
      'prks-btn--sm': size === 'sm',
      'prks-btn--md': size === 'md',
    }"
    :href="href"
  >
    <slot />
  </a>
</template>
