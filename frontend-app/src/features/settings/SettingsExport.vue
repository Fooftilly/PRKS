<script setup lang="ts">
import { NO_TEXT, t, type LiveText, type PlainMessageKey } from '../../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { LOOKUP_SERVICES } from '../../api/metadata-lookup'
import { setBibtexProfileFlush, setBibtexProfileUnreconciled, trackBibtexProfileWrite } from '../citations/bibtex-profile'
import { libraryCitationStyle } from '../citations/styles'
import ImportedCitationStyles from './ImportedCitationStyles.vue'
import { bibtexExportSummary } from './bibtex-summary'
import { settingsOpenCount } from './navigation'
import { createSerialSave } from './serial-save'
import SettingsSwitch from './SettingsSwitch.vue'

withDefaults(defineProps<{ owns?: boolean }>(), { owns: true })

interface ExportField {
  id: string
  label: string
  on: boolean
}

const fields = ref<ExportField[]>([])
const bibtexStatus = shallowRef<LiveText>(NO_TEXT)
/* Toggles wait for a profile PRKS answered: without one a failed save has nothing to roll back to. */
const profileKnown = ref(false)
const savingFields = ref(false)
let dirty = false
let timer = 0
const style = ref(libraryCitationStyle())
const styleStatus = shallowRef<LiveText>(NO_TEXT)
let styleDirty = false
const savingStyle = ref(false)
const styleSave = createSerialSave(style.value, {
  save: (value) => window.prksPatchAppSettings?.({ citation_style: value }) ?? Promise.resolve(),
  onFailed(saved) {
    style.value = saved
    window.prksSetCitationStyleCache?.(saved)
    styleStatus.value = () => t('settings.export.style.saveFailed')
  },
})

function onStyleChange(chosen: string): void {
  style.value = chosen
  styleDirty = true
  styleStatus.value = NO_TEXT
  window.prksSetCitationStyleCache?.(chosen)
  // One save at a time, newest last, so the last response is the newest
  // choice's. prksPatchAppSettings sets the cache from each response; once
  // the queue is idle the selector shows what PRKS saved, even when another
  // session saved a style in between.
  savingStyle.value = true
  void styleSave.choose(chosen).then(() => {
    savingStyle.value = false
    if (style.value !== chosen || styleSave.saved() !== chosen) return
    // What PRKS answered may be another session's newer style; take it as
    // saved too, so choosing ours again sends it.
    const confirmed = libraryCitationStyle()
    styleSave.reset(confirmed)
    style.value = confirmed
  })
}

/** After an import or a delete: a deleted Library style makes PRKS answer the default again. */
async function onStylesChanged(deleted: string | null): Promise<void> {
  if (!deleted || style.value !== deleted) return
  try {
    await window.prksLoadAppSettings?.()
  } catch {
    /* The picker keeps its value until the settings can be read. */
  }
  if (style.value !== deleted) return
  const current = libraryCitationStyle()
  styleSave.reset(current)
  style.value = current
}

const CATALOG_LABEL: Readonly<Record<string, PlainMessageKey>> = {
  author: 'common.role.author', editor: 'common.role.editor', translator: 'common.role.translator',
  introduction: 'common.role.introduction', foreword: 'common.role.foreword', afterword: 'common.role.afterword',
  interviewer: 'common.role.interviewer',
  year: 'fieldLabel.work.year', publisher: 'fieldLabel.work.publisher', location: 'fieldLabel.work.location',
  edition: 'fieldLabel.work.edition', journal: 'fieldLabel.work.journal', volume: 'fieldLabel.work.volume',
  pages: 'fieldLabel.work.pages', isbn: 'fieldLabel.work.isbn', doi: 'fieldLabel.work.doi',
  recipient: 'common.role.recipient', archive: 'settings.export.bibtex.archive',
  abstract: 'fieldLabel.work.abstract', annotation: 'fieldLabel.work.mySummary',
}
const labelOf = ({ id, label }: { id: string, label: string }) => (CATALOG_LABEL[id] ? t(CATALOG_LABEL[id]) : label)

function fieldDefs(): Array<readonly [string, string]> {
  const defs = window.PRKS_BIBTEX_EXPORT_FIELD_DEFS
  return Array.isArray(defs) ? defs : []
}

function applyMap(map: Record<string, boolean> | null | undefined): void {
  const source = map && typeof map === 'object' ? map : {}
  fields.value = fieldDefs().map(([id, label]) => ({
    id,
    label,
    on: source[id] !== false,
  }))
}

const summary = computed(() => bibtexExportSummary(fields.value.map((field) => field.on)))

function currentMap(): Record<string, boolean> {
  const next: Record<string, boolean> = {}
  for (const field of fields.value) next[field.id] = field.on
  return next
}

/* Only the toggles this page changed are sent. A full map would carry this
 * page's stale view of every other toggle and undo what another tab or device
 * saved meanwhile; PRKS merges a partial map under its row lock (#889). */
let changed: Record<string, boolean> = {}
let inFlight = 0
let queue: Promise<void> = Promise.resolve()
/* Patches sent or queued whose answer has not come back. */
const waiting: Array<Record<string, boolean>> = []
/* What PRKS last answered. A failed patch leaves the cache holding the
 * toggles it carried, so the switches and Copy BibTeX return to this. */
let confirmed: Record<string, boolean> | null = null
let failed = false

function storedMap(): Record<string, boolean> | null {
  const stored = window.__prksBibtexExportFields
  return stored && typeof stored === 'object' ? { ...stored } : null
}

function idle(): boolean {
  return !inFlight && !timer && !Object.keys(changed).length
}

/* Every write of the toggles -- a debounced patch or Restore defaults -- runs
 * after the one before it, so an older patch can never land after a newer
 * one. Once nothing of ours is waiting, the switches show what PRKS holds:
 * our toggles merged with any another session saved. */
function send(patch: Record<string, boolean>): Promise<unknown> {
  savingFields.value = true
  inFlight += 1
  waiting.push(patch)
  const run = queue.then(() => Promise.resolve(window.prksPatchAppSettings?.({ bibtex_export_fields: patch })))
    .then(() => {
      confirmed = storedMap()
      return true
    }, (error: unknown) => {
      failed = true
      setBibtexProfileUnreconciled(true)
      bibtexStatus.value = () => t('settings.export.bibtex.saveFailed')
      console.warn(error)
      return false
    })
  queue = run.then(() => undefined)
  trackBibtexProfileWrite(run)
  return run.finally(() => {
    inFlight -= 1
    savingFields.value = inFlight > 0
    waiting.splice(waiting.indexOf(patch), 1)
    const stored = window.__prksBibtexExportFields
    if (!idle()) {
      /* The answer is PRKS before our later toggles. Copy BibTeX reads this
       * cache, so it keeps the toggles the page shows until they are saved. */
      const ours = Object.assign({}, ...waiting, changed)
      window.prksSetBibtexExportFieldsCache?.({ ...(stored && typeof stored === 'object' ? stored : {}), ...ours })
      return
    }
    if (failed) {
      failed = false
      if (confirmed) {
        window.prksSetBibtexExportFieldsCache?.(confirmed)
        applyMap(confirmed)
        setBibtexProfileUnreconciled(false)
        return
      }
    }
    if (stored && typeof stored === 'object') applyMap(stored)
  })
}

function flush(): void {
  const patch = changed
  changed = {}
  if (!Object.keys(patch).length) return
  void send(patch)
}

function persist(id: string, on: boolean): void {
  dirty = true
  bibtexStatus.value = NO_TEXT
  changed[id] = on
  window.prksSetBibtexExportFieldsCache?.(currentMap())
  window.clearTimeout(timer)
  timer = window.setTimeout(() => {
    timer = 0
    flush()
  }, 450)
}

function toggle(id: string): void {
  if (!profileKnown.value) return
  const field = fields.value.find((item) => item.id === id)
  if (!field) return
  field.on = !field.on
  persist(id, field.on)
}

async function restoreDefaults(): Promise<void> {
  if (!profileKnown.value) return
  const allTrue: Record<string, boolean> = {}
  for (const field of fields.value) allTrue[field.id] = true
  window.prksSetBibtexExportFieldsCache?.(allTrue)
  applyMap(allTrue)
  dirty = true
  bibtexStatus.value = NO_TEXT
  window.clearTimeout(timer)
  timer = 0
  changed = {}
  // Restore defaults is an explicit choice about every toggle, so it sends all of them.
  await send(allTrue)
}

function flushDebounced(): void {
  window.clearTimeout(timer)
  timer = 0
  flush()
}

const reading = ref(false)

async function readProfile(): Promise<void> {
  if (reading.value) return
  reading.value = true
  let settings: unknown = null
  try {
    settings = await window.prksLoadAppSettings?.()
  } catch {
    settings = null
  } finally {
    reading.value = false
  }
  if (!styleDirty) {
    style.value = libraryCitationStyle()
    styleSave.reset(style.value)
  }
  const profile = settings && typeof settings === 'object'
    ? (settings as { bibtex_export_fields?: unknown }).bibtex_export_fields : null
  profileKnown.value = !!profile && typeof profile === 'object'
  bibtexStatus.value = profileKnown.value ? NO_TEXT : () => t('settings.export.bibtex.readFailed')
  if (profileKnown.value && !confirmed) confirmed = storedMap()
  if (dirty) return
  const stored = window.__prksBibtexExportFields
  applyMap(stored && typeof stored === 'object' ? stored : {})
}

async function retryRead(): Promise<void> {
  await readProfile()
  await nextTick()
  if (profileKnown.value && document.activeElement === document.body) {
    document.querySelector<HTMLElement>('#prks-bibtex-export-fields button:enabled')?.focus()
  }
}

// Settings stays mounted while closed, so a reopen is the retry for a failed read.
watch(settingsOpenCount, () => {
  if (!profileKnown.value) void readProfile()
})

onMounted(async () => {
  setBibtexProfileFlush(flushDebounced)
  applyMap({})
  await readProfile()
})

onBeforeUnmount(() => {
  setBibtexProfileFlush(null)
  // A toggle still waiting for its debounce is sent, not dropped.
  flushDebounced()
})
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.export.title') }}</h4>
  <section class="prks-settings-section" aria-labelledby="prks-settings-citation-heading">
    <PrksSectionHeader id="prks-settings-citation-heading">
      {{ t('settings.export.style.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.libraryWide') }}</span>
    </PrksSectionHeader>
    <ImportedCitationStyles :selected="style" :owns="owns" @choose="onStyleChange" @changed="onStylesChanged">
      <p v-if="styleStatus()" class="prks-settings-hint prks-inline-message--error" role="alert">{{ styleStatus() }}</p>
      <div role="status" class="prks-preference-feedback">
        <span v-if="savingStyle">{{ t('common.status.saving') }}</span>
      </div>
      <p class="prks-settings-hint">{{ t('settings.export.style.hint') }}</p>
      <p v-if="!owns" class="prks-settings-hint">{{ t('settings.scope.ownerChanges') }}</p>
    </ImportedCitationStyles>
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-bibtex-heading">
    <PrksSectionHeader id="prks-settings-bibtex-heading">
      {{ t('settings.export.bibtex.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.libraryWide') }}</span>
    </PrksSectionHeader>
    <p class="prks-settings-hint">{{ t(owns ? 'settings.export.bibtex.hint' : 'settings.scope.ownerChanges') }}</p>
    <div id="prks-bibtex-export-status" class="prks-preference-feedback" role="alert">
      <PrksInlineMessage v-if="bibtexStatus()" tone="error">{{ bibtexStatus() }}</PrksInlineMessage>
      <PrksButton v-if="!profileKnown && bibtexStatus()" id="prks-bibtex-read-retry" icon="rotate-ccw"
        :busy="reading" :busy-label="t('common.status.loading')" @click="retryRead">{{ t('common.action.retry') }}</PrksButton>
    </div>
    <div id="prks-bibtex-profile" :hidden="!profileKnown">
      <div class="prks-export-actions">
        <div class="prks-export-readout">
          <p id="prks-bibtex-export-summary" class="prks-settings-hint prks-bibtex-export-summary" aria-live="polite">{{ summary }}</p>
          <span role="status" class="prks-settings-hint">{{ savingFields ? t('common.status.saving') : '' }}</span>
        </div>
        <PrksButton
          v-if="owns"
          id="prks-bibtex-export-reset"
          icon="rotate-ccw"
          variant="ghost"
          class="prks-bibtex-export-reset"
          :aria-label="t('settings.export.bibtex.reset')"
          :disabled="!profileKnown"
          @click="restoreDefaults"
        >{{ t('settings.export.bibtex.resetShort') }}</PrksButton>
      </div>
      <div id="prks-bibtex-export-fields" class="prks-bibtex-export-toggles" role="group" :aria-label="t('settings.export.bibtex.fields')">
        <SettingsSwitch
          v-for="field in fields"
          :key="field.id"
          :data-bibtex-field="field.id"
          :on="field.on"
          :label="labelOf(field)"
          :labelled-by="`prks-lbl-bibtex-export-${field.id}`"
          :disabled="!profileKnown || !owns"
          @click="toggle(field.id)"
        />
      </div>
    </div>
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-lookup-heading" data-settings-metadata-lookup>
    <PrksSectionHeader id="prks-settings-lookup-heading">{{ t('settings.export.lookup.heading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.export.lookup.hint') }}</p>
    <ul class="prks-settings-hint">
      <li>{{ t('settings.export.lookup.doi', LOOKUP_SERVICES.doi) }}</li>
      <li>{{ t('settings.export.lookup.isbn', LOOKUP_SERVICES.isbn) }}</li>
    </ul>
  </section>
</template>
