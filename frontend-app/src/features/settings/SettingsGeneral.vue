<script setup lang="ts">
import { t, type PlainMessageKey } from '../../i18n'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import SettingsSwitch from './SettingsSwitch.vue'
import LanguagePicker from './LanguagePicker.vue'
import AnimationsPicker from './AnimationsPicker.vue'
import { settingsOpenCount } from './navigation'

/** Whether this session's role may change what the whole Library uses. */
withDefaults(defineProps<{ owns?: boolean }>(), { owns: true })

const THEMES = [
  { id: 'system', icon: 'monitor', label: 'settings.general.theme.system', title: 'settings.general.theme.systemTitle', aria: 'settings.general.theme.systemAria' },
  { id: 'light', icon: 'sun', label: 'settings.general.theme.light', title: 'settings.general.theme.lightTitle', aria: 'settings.general.theme.lightTitle' },
  { id: 'dark', icon: 'moon', label: 'settings.general.theme.dark', title: 'settings.general.theme.darkTitle', aria: 'settings.general.theme.darkTitle' },
] as const satisfies readonly { id: string, icon: string, label: PlainMessageKey, title: PlainMessageKey, aria: PlainMessageKey }[]

const theme = ref(window.prksReadStoredTheme?.() ?? 'system')
// Search or jump changes the theme too.
watch(settingsOpenCount, () => { theme.value = window.prksReadStoredTheme?.() ?? 'system' })
const keepsSearches = ref(window.prksActivity?.view().keepSearches ?? true)
const hints = ref(window.prksGetHintsEnabled?.() ?? true)
const author = ref(typeof window.__prksAnnotationAuthor === 'string' ? window.__prksAnnotationAuthor : '')
const authorState = ref<'idle' | 'saving' | 'saved' | 'failed'>('idle')
let confirmed = author.value
let savedLocally = false
let revision = 0
let writing = false
let queued = false
let authorTimer = 0

function commitTheme(next: string): void {
  theme.value = next
  window.prksCommitTheme?.(next)
}

function toggleKeepsSearches(): void {
  window.prksActivity?.setKeepSearches(!keepsSearches.value)
}

function toggleHints(): void {
  hints.value = !hints.value
  window.prksSetHintsEnabled?.(hints.value)
  window.prksApplyHintsPreferenceToDocument?.()
  window.prksCloseHintPopover?.()
}

function onAuthorInput(event: Event): void {
  const el = event.target
  if (!(el instanceof HTMLInputElement)) return
  if (author.value === el.value) return
  author.value = el.value
  revision++
  authorState.value = 'saving'
  window.prksSetAnnotationAuthorCache?.(author.value.trim())
  window.clearTimeout(authorTimer)
  queued = false
  authorTimer = window.setTimeout(saveAuthor, 450)
}

// Keep edits in order even when the next debounce expires before the last
// response. The field retains the draft, while PDF creation uses the cache.
async function saveAuthor(): Promise<void> {
  if (writing) {
    queued = true
    return
  }
  const edit = revision
  const next = author.value.trim()
  writing = true
  authorState.value = 'saving'
  try {
    if (!window.prksPatchAppSettings) throw new Error()
    const answer = await window.prksPatchAppSettings({ annotation_author: next })
    savedLocally = true
    confirmed = answer && typeof answer === 'object' && 'annotation_author' in answer &&
      typeof answer.annotation_author === 'string' ? answer.annotation_author.trim() : next
    if (edit === revision) authorState.value = 'saved'
  } catch {
    if (edit === revision) authorState.value = 'failed'
  } finally {
    writing = false
    window.prksSetAnnotationAuthorCache?.(edit === revision ? confirmed : author.value.trim())
    if (queued) {
      queued = false
      void saveAuthor()
    }
  }
}

function serverAuthor(settings: unknown): string | null {
  return settings && typeof settings === 'object' && 'annotation_author' in settings &&
    typeof settings.annotation_author === 'string' ? settings.annotation_author.trim() : null
}

// A later read, such as Retry in Export, can succeed after the first one failed.
function onSettingsRead(event: Event): void {
  const name = serverAuthor((event as CustomEvent<unknown>).detail)
  if (savedLocally || name === null) return
  confirmed = name
  if (!revision) author.value = name
}

// Retry unmounts with the failure, so focus goes back to the draft.
function retryAuthor(): void {
  document.getElementById('annotation-author-input')?.focus()
  void saveAuthor()
}

let stopActivity: (() => void) | undefined
onMounted(() => {
  stopActivity = window.prksActivity?.subscribe(() => { keepsSearches.value = window.prksActivity?.view().keepSearches ?? true })
})
watch(settingsOpenCount, () => { void window.prksActivity?.refresh() })
onMounted(async () => {
  window.addEventListener('prks:app-settings-read', onSettingsRead)
  try {
    const initial = serverAuthor(await window.prksLoadAppSettings?.())
    if (!savedLocally && initial !== null) confirmed = initial
  } catch {
    // The field stays editable even if the initial read failed.
  }
  if (revision) {
    window.prksSetAnnotationAuthorCache?.(authorState.value === 'saving' ? author.value.trim() : confirmed)
    return
  }
  confirmed = typeof window.__prksAnnotationAuthor === 'string' ? window.__prksAnnotationAuthor : confirmed
  author.value = confirmed
})

onBeforeUnmount(() => {
  stopActivity?.()
  window.removeEventListener('prks:app-settings-read', onSettingsRead)
  window.clearTimeout(authorTimer)
})
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.general.title') }}</h4>
  <fieldset class="prks-theme-picker">
    <legend class="prks-theme-picker__legend">
      {{ t('settings.general.appearance') }} <span class="prks-settings-scope">{{ t('settings.scope.thisDevice') }}</span>
    </legend>
    <div class="prks-settings-options prks-segmented prks-segmented--normal" role="group" :aria-label="t('settings.general.chooseTheme')">
      <button
        v-for="option in THEMES"
        :key="option.id"
        type="button"
        class="prks-segmented__btn"
        :data-prks-theme="option.id"
        :title="t(option.title)"
        :aria-label="t(option.aria)"
        :aria-pressed="theme === option.id ? 'true' : 'false'"
        @click="commitTheme(option.id)"
      >
        <PrksIcon class="prks-theme-option__icon" :name="option.icon" size="nav" />
        <span>{{ t(option.label) }}</span>
      </button>
    </div>
  </fieldset>
  <LanguagePicker />
  <AnimationsPicker />
  <section class="prks-settings-section" aria-labelledby="prks-settings-author-heading">
    <PrksSectionHeader id="prks-settings-author-heading">
      {{ t('settings.general.author.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.libraryWide') }}</span>
    </PrksSectionHeader>
    <label for="annotation-author-input" class="prks-sr-only">{{ t('settings.general.author.label') }}</label>
    <input
      id="annotation-author-input"
      :value="author"
      type="text"
      class="prks-settings-text-input"
      autocomplete="name"
      :readonly="!owns"
      aria-describedby="prks-author-hint prks-author-status"
      :placeholder="t('settings.general.author.label')"
      @input="onAuthorInput"
      @change="onAuthorInput"
    >
    <div id="prks-author-status" class="prks-preference-feedback" role="status">
      <template v-if="authorState === 'failed'">
        <PrksInlineMessage tone="error">{{ t('settings.general.author.failed') }}</PrksInlineMessage>
        <PrksButton id="prks-author-retry" icon="rotate-ccw" @click="retryAuthor">{{ t('common.action.retry') }}</PrksButton>
      </template>
      <span v-else-if="authorState === 'saving'">{{ t('common.status.saving') }}</span>
      <template v-else-if="authorState === 'saved'">
        <PrksIcon name="check" size="nav" />{{ t('settings.general.author.saved') }}
      </template>
    </div>
    <p id="prks-author-hint" class="prks-settings-hint">{{ t(owns ? 'settings.general.author.hint' : 'settings.scope.ownerChanges') }}</p>
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-searches-heading">
    <PrksSectionHeader id="prks-settings-searches-heading">
      {{ t('settings.general.searches.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.yourAccount') }}</span>
    </PrksSectionHeader>
    <SettingsSwitch
      id="prks-setting-keep-searches"
      icon="clock"
      :on="keepsSearches"
      :label="t('settings.general.searches.keep')"
      labelled-by="prks-lbl-keep-searches"
      described-by="prks-hint-keep-searches"
      @click="toggleKeepsSearches"
    >{{ t('settings.general.searches.hint') }}</SettingsSwitch>
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-help-heading">
    <PrksSectionHeader id="prks-settings-help-heading">
      {{ t('settings.general.help.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.thisDevice') }}</span>
    </PrksSectionHeader>
    <SettingsSwitch
      id="prks-setting-ui-hints"
      icon="circle-help"
      :on="hints"
      :label="t('settings.general.help.hints')"
      labelled-by="prks-lbl-ui-hints"
      @click="toggleHints"
    />
  </section>
</template>
