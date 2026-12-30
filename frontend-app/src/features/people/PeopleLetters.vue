<script setup lang="ts">
import { computed, ref } from 'vue'
import { t } from '../../i18n'

const props = defineProps<{
  letters: readonly { readonly key: string; readonly title: string; readonly present: boolean }[]
}>()
const emit = defineEmits<{ jump: [key: string] }>()

const chosen = ref('')
const present = computed(() => props.letters.filter(letter => letter.present))
/** The row is one stop for Tab: the letter used last, or the first with people. */
const stop = computed(() =>
  (present.value.find(letter => letter.key === chosen.value) ?? present.value[0])?.key)

function jump(key: string): void {
  chosen.value = key
  emit('jump', key)
}

function move(event: KeyboardEvent): void {
  const buttons = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('button:enabled')]
  const at = buttons.findIndex(button => button === event.target)
  const next = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: buttons.length - 1 }[event.key]
  if (next === undefined || at < 0) return
  event.preventDefault()
  const button = buttons[Math.min(Math.max(next, 0), buttons.length - 1)]
  chosen.value = button?.dataset.key ?? ''
  button?.focus()
}
</script>

<template>
  <div class="prks-people-letters" role="toolbar" :aria-label="t('people.index.letters')" @keydown="move">
    <button
      v-for="letter in letters"
      :key="letter.key"
      type="button"
      class="prks-people-letters__letter"
      :disabled="!letter.present"
      :data-key="letter.key"
      :aria-label="letter.key === '#' ? letter.title : undefined"
      :tabindex="letter.key === stop ? 0 : -1"
      @click="jump(letter.key)"
    >{{ letter.key === '#' ? '#' : letter.title }}</button>
  </div>
</template>
