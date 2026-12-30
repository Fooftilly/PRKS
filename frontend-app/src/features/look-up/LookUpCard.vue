<script setup lang="ts">
/** A looked-up word at its place in the text (#2349): its entries, the Library's files with it, and its Concept. */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { lookUpWord, type DictionaryEntry, type LookedUpWord } from '../../api/dictionaries'
import { PrksApiError } from '../../api/http'
import PrksButton from '../../components/PrksButton.vue'
import PrksLinkButton from '../../components/PrksLinkButton.vue'
import { useConnected } from '../../components/use-connected'
import { i18nRuntime, t } from '../../i18n'
import { hashFromDefinition } from '../search/codec'
import { openSettingsTo } from '../settings/navigation'
import { conceptNamed } from './concept'
import { kindName } from './labels'

const props = defineProps<{ word: string; tabId: string; workId: string }>()
const emit = defineEmits<{ close: [] }>()

/** More than one meaning of a word is common; the first two kinds nearly always answer the question. */
const SHOWN = 2
const SENSES = 3

const root = ref<HTMLElement | null>(null)
const asked = ref(props.word)
const found = shallowRef<LookedUpWord | null>(null)
const failure = ref<'offline' | 'unread' | ''>('')
const loading = ref(true)
const all = ref(false)
const concept = shallowRef<{ id: string; name: string } | null | undefined>(undefined)
const owns = window.prksBrowserScope?.role?.() === 'owner'
const edits = window.prksLibraryReadOnly?.() !== true
let request: AbortController | null = null

const entries = computed(() => found.value?.entries ?? [])
const shown = computed(() => (all.value ? entries.value : entries.value.slice(0, SHOWN)))
const title = computed(() => entries.value[0]?.word ?? asked.value)
/** A second entry repeats only what differs from the title. */
const restHasTitle = (entry: DictionaryEntry): boolean => entry.word === title.value

async function read(): Promise<void> {
  request?.abort()
  const mine = new AbortController()
  request = mine
  loading.value = true
  failure.value = ''
  found.value = null
  concept.value = undefined
  all.value = false
  try {
    const answer = await lookUpWord(asked.value, { work: props.workId, app: i18nRuntime().locale }, mine.signal)
    if (request !== mine) return
    found.value = answer
    void conceptNamed([title.value, asked.value]).then((known) => {
      if (request === mine) concept.value = known
    })
  } catch (error) {
    if (request !== mine) return
    failure.value = error instanceof PrksApiError && error.status > 0 ? 'unread' : 'offline'
  } finally {
    if (request === mine) loading.value = false
  }
}

function lookUpNear(word: string): void {
  asked.value = word
  root.value?.focus()
  void read()
}

async function createConcept(): Promise<void> {
  const created = (await window.prksCreateConceptFlow?.(title.value, {
    tabId: props.tabId,
    // The reader stays where the word is.
    open: () => undefined,
  })) as { id: string; name: string } | null | undefined
  if (created?.id) concept.value = { id: created.id, name: created.name }
}

useConnected(() => {
  if (failure.value) void read()
})
onMounted(() => {
  root.value?.focus({ preventScroll: true })
  void read()
})
onBeforeUnmount(() => {
  request?.abort()
  request = null
})
</script>

<template>
  <div ref="root" class="prks-look-up" tabindex="-1">
    <div class="prks-look-up__head">
      <p class="prks-look-up__title">
        <strong :lang="entries[0]?.language">{{ title }}</strong>
        <span v-if="entries[0]" class="prks-look-up__about">
          {{ [entries[0].sound, kindName(entries[0].kind)].filter(Boolean).join(' · ') }}
        </span>
      </p>
      <PrksButton variant="ghost" size="sm" icon="x" :compact-label="t('dictionary.close')" @click="emit('close')" />
    </div>
    <div class="prks-look-up__body" aria-live="polite">
      <p v-if="loading">{{ t('dictionary.loading', { word: asked }) }}</p>
      <template v-else-if="failure">
        <p>{{ t(failure === 'offline' ? 'dictionary.offline' : 'dictionary.unread') }}</p>
        <PrksButton size="sm" icon="rotate-ccw" @click="read">{{ t('dictionary.retry') }}</PrksButton>
      </template>
      <template v-else-if="found">
        <section v-for="(entry, index) in shown" :key="`${entry.language}-${entry.word}-${index}`" class="prks-look-up__entry">
          <p v-if="index" class="prks-look-up__about">
            <strong v-if="!restHasTitle(entry)" :lang="entry.language">{{ entry.word }}</strong>
            {{ kindName(entry.kind) }}
          </p>
          <p v-if="entry.senses.length === 1">{{ entry.senses[0] }}</p>
          <ol v-else>
            <li v-for="sense in all ? entry.senses : entry.senses.slice(0, SENSES)" :key="sense">{{ sense }}</li>
          </ol>
          <p v-if="entry.translations.length" class="prks-look-up__translations" lang="sh">
            <strong>{{ entry.translations[0] }}</strong>{{ entry.translations.slice(1).map((word) => `, ${word}`).join('') }}
          </p>
        </section>
        <PrksButton v-if="!all && entries.length > SHOWN" variant="ghost" size="sm" icon="chevron-down" @click="all = true">
          {{ t('dictionary.more', { count: entries.length - SHOWN }) }}
        </PrksButton>
        <template v-if="!found.dictionaries.length">
          <p>{{ t('dictionary.noDictionary') }}{{ owns ? '' : ` ${t('dictionary.askOwner')}` }}</p>
        </template>
        <template v-else-if="!entries.length">
          <p>{{ t('dictionary.none', { word: found.word }) }}</p>
          <div v-if="found.nearest.length" class="prks-look-up__near">
            <span>{{ t('dictionary.nearest') }}</span>
            <PrksButton v-for="near in found.nearest" :key="near.language + near.word" size="sm" :lang="near.language" @click="lookUpNear(near.word)">
              {{ near.word }}
            </PrksButton>
          </div>
        </template>
      </template>
    </div>
    <div v-if="found" class="prks-look-up__actions">
      <PrksButton v-if="!found.dictionaries.length && owns" size="sm" icon="download" @click="openSettingsTo('reading')">
        {{ t('dictionary.getDictionary') }}
      </PrksButton>
      <PrksLinkButton v-if="found.files" size="sm" :href="hashFromDefinition({ mode: 'all', q: found.word })">
        {{ t('dictionary.files', { count: found.files }) }}
      </PrksLinkButton>
      <PrksLinkButton v-if="concept" size="sm" :href="`#/concepts/${encodeURIComponent(concept.id)}`">
        {{ t('dictionary.openConcept', { name: concept.name }) }}
      </PrksLinkButton>
      <PrksButton
        v-else-if="concept === null && edits" size="sm" icon="plus" :aria-label="t('dictionary.newConceptNamed', { name: title })"
        :title="t('dictionary.newConceptNamed', { name: title })" @click="createConcept"
      >
        {{ t('dictionary.newConcept') }}
      </PrksButton>
    </div>
    <p v-if="entries.length" class="prks-look-up__source">{{ t('dictionary.source') }}</p>
  </div>
</template>

<style scoped>
.prks-look-up {
  /* The PDF reader says how much of it is free. */
  width: min(420px, var(--prks-pdf-card-width, 92vw));
  max-height: min(420px, var(--prks-pdf-card-height, 60vh));
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--space-md);
  font-size: var(--text-sm);
  line-height: 1.45;
  color: var(--text-primary);
  user-select: text;
}
.prks-look-up:focus { outline: none; }
.prks-look-up p,
.prks-look-up ol { margin: 0; }
.prks-look-up__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-sm);
}
.prks-look-up__title strong { margin-right: var(--space-xs); font-size: var(--text-lg); overflow-wrap: anywhere; }
.prks-look-up__about,
.prks-look-up__source { color: var(--text-secondary); }
.prks-look-up__body,
.prks-look-up__entry {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-xs);
}
.prks-look-up__body { gap: var(--space-sm); margin-top: var(--space-xs); }
.prks-look-up ol { padding-left: 1.4em; }
.prks-look-up__near,
.prks-look-up__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs) var(--space-sm);
}
.prks-look-up__actions { margin-top: var(--space-md); }
.prks-look-up__source { margin-top: var(--space-sm) !important; font-size: var(--text-xs); }
</style>
