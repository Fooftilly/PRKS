<script setup lang="ts">
import { t } from '../../../i18n'
import { ref } from 'vue'
import { fieldValue, setFieldValue } from '../dom'
import PrksButton from '../../../components/PrksButton.vue'
import FilePickerOption from './FilePickerOption.vue'
import { nameFilterKey, sameSpelling } from '../../name-filter'
import { rankOptions } from './rank-options'
import { useHeldChoice } from '../held-choice'
import { useInlineCombobox } from './combobox'
import { alertMessage, loadList, runtime, type PlaylistRow } from './runtime'
import { PLAYLIST_NOT_PICKED } from './save'
import { useNewFileState } from './state'

/** New File (YouTube): a searchable Playlist picker with inline create. */

const state = useNewFileState()
const rows = ref<PlaylistRow[]>([])
const createTitle = ref('')
const loading = ref(false)
const hasQuery = ref(false)
let edit = 0
let playlists: PlaylistRow[] = []

function normalize(value: unknown): string {
  const text = String(value || '').trim()
  return text ? nameFilterKey(text) : ''
}

function render(): void {
  const raw = fieldValue('work-video-playlist-search').trim()
  // Browse from a chosen playlist only while the catalogue still holds it; a
  // missing one filters on its text, so Enter cannot swap in an unrelated playlist.
  const current = playlists.some(row => row.id === state.playlistId.value) ? state.playlistId.value : ''
  const typed = current ? '' : raw
  const query = normalize(typed)
  hasQuery.value = !!query
  const matches = loading.value ? [] : playlists.filter(row => normalize(row.title).includes(query))
  const ranked = rankOptions(matches, typed, row => String(row.title || ''))
  const selected = current ? ranked.findIndex(row => row.id === current) : -1
  if (selected > 0) ranked.unshift(...ranked.splice(selected, 1))
  rows.value = ranked.slice(0, 40)
  createTitle.value = query && !loading.value && !ranked.some(row => sameSpelling(String(row.title || ''), raw)) ? raw : ''
  combobox.shown()
}

const held = useHeldChoice('work-video-playlist-search', {
  read: () => (state.playlistId.value ? { id: state.playlistId.value, title: fieldValue('work-video-playlist-search') } : null),
  restore: choose,
})

const combobox = useInlineCombobox('work-video-playlist-search', 'work-video-playlist-results', {
  onOpen: onFocus,
  onEscape: held.putBack,
  enterCreates: true,
})

let loadSeq = 0

/** Loads the catalogue; only the newest load for this opening lands. */
async function loadPlaylists(): Promise<boolean> {
  const seq = ++loadSeq
  const opening = state.currentOpening()
  const list = await loadList(runtime().fetchPlaylists)
  if (seq !== loadSeq || !state.isOpening(opening)) return false
  playlists = list
  return true
}

async function onFocus(): Promise<void> {
  combobox.cancelBlur()
  held.onFocus()
  loading.value = true
  render()
  if (!await loadPlaylists()) return
  loading.value = false
  if (combobox.open.value && document.activeElement === document.getElementById('work-video-playlist-search')) render()
}

function clearPlaylist(): void {
  const input = document.getElementById('work-video-playlist-search')
  setFieldValue('work-video-playlist-search', '')
  state.playlistId.value = ''
  held.drop()
  onInput()
  input?.focus()
}

function onInput(): void {
  edit += 1
  state.playlistId.value = ''
  state.errors.playlist = ''
  render()
}

function choose(choice: { id: string; title: string }): void {
  edit += 1
  setFieldValue('work-video-playlist-search', choice.title)
  state.playlistId.value = choice.id
  state.errors.playlist = ''
}

function onBlur(): void {
  combobox.onBlur()
  const opening = state.currentOpening()
  held.onBlur(() => {
    if (state.isOpening(opening) && !creating.value && fieldValue('work-video-playlist-search').trim()) {
      state.errors.playlist = PLAYLIST_NOT_PICKED()
    }
  })
}

function pick(row: PlaylistRow): void {
  choose({ id: String(row.id), title: String(row.title || '') })
  held.picked()
  combobox.hide()
}

/** True while this opening's playlist create runs: a repeat press is ignored. */
const creating = ref(false)

function create(): void {
  const title = createTitle.value
  if (!title || creating.value) return
  held.drop()
  creating.value = true
  const startedAt = edit
  const w = runtime()
  // A create that outlives its opening must never touch the next form.
  const opening = state.currentOpening()
  const stillApplies = () => state.isOpening(opening)
  void state.trackQuickCreate(
    (async () => {
      try {
        // The durable boundary: the id is minted here, so the playlist is
        // pickable at once.
        const id = typeof w.createPlaylist === 'function' ? await w.createPlaylist(title, '') : null
        if (!id) throw new Error('create failed')
        if (!stillApplies()) return false
        // A late create belongs in the catalogue, but must not overwrite a
        // more recent pick, query or clear. Focus will refresh the list.
        if (!playlists.some(row => row.id === id)) playlists = [{ id, title }, ...playlists]
        // A read still in flight began before this create settled: it must not replace this catalogue.
        loadSeq += 1
        loading.value = false
        if (edit !== startedAt) {
          if (combobox.open.value && document.activeElement === document.getElementById('work-video-playlist-search')) render()
          return true
        }
        choose({ id, title })
        held.picked()
        combobox.hide()
        return true
      } catch {
        if (!stillApplies()) return false
        await alertMessage(t('createForms.playlist.createFailed'), t('common.dialogTitle.error'))
        return false
      } finally {
        if (stillApplies()) creating.value = false
      }
    })(),
  )
}

function reset(): void {
  held.drop()
  loadSeq += 1
  playlists = []
  loading.value = false
  edit += 1
  creating.value = false
  setFieldValue('work-video-playlist-search', '')
  state.playlistId.value = ''
  combobox.hideNow()
}

defineExpose({ reset, close: combobox.close })
</script>

<template>
  <div id="work-video-playlist-row" class="prks-field" :class="{ hidden: state.kind.value !== 'video' }">
    <label for="work-video-playlist-search">{{ t('createForms.playlist.field') }}</label>
    <div class="tag-add-shell combobox-container tag-add-shell--flush prks-file-picker">
      <div class="tag-add-shell__field">
        <span class="tag-add-shell__icon"><i data-lucide="search" class="prks-icon" aria-hidden="true"></i></span>
        <input
          id="work-video-playlist-search"
          type="text"
          class="tag-add-shell__input"
          :placeholder="t('createForms.playlist.searchPlaceholder')"
          maxlength="300"
          autocomplete="off"
          aria-describedby="work-video-playlist-error work-video-playlist-hint"
          :aria-invalid="state.errors.playlist ? 'true' : undefined"
          @focus="onFocus"
          @click="!combobox.open.value && onFocus()"
          @input="onInput"
          @blur="onBlur"
        >
        <PrksButton
          class="prks-file-picker__clear"
          variant="ghost"
          icon="x"
          :compact-label="t('createForms.playlist.clear')"
          @mousedown.prevent
          @click="clearPlaylist"
        />
        <input id="work-video-playlist-id" type="hidden" :value="state.playlistId.value" data-prks-count>
      </div>
      <div
        id="work-video-playlist-results"
        class="combobox-results combobox-results--tag-panel"
        :class="{ hidden: combobox.hidden.value, 'is-open': combobox.open.value }"
      >
        <div
          v-if="createTitle"
          class="result-item result-item--create"
          @mousedown.left.prevent="create"
        >
          <FilePickerOption icon="plus" :label="t('createForms.playlist.createRow', { title: createTitle })" :enter="!rows.length" />
        </div>
        <div v-if="rows.length === 0 && !createTitle" class="result-item no-results">{{ loading ? t('common.status.loading') : t('createForms.playlist.noResults') }}</div>
        <div
          v-for="(row, index) in rows"
          :key="row.id"
          class="result-item"
          :aria-current="state.playlistId.value === row.id ? 'true' : undefined"
          @mousedown.left.prevent="pick(row)"
        >
          <FilePickerOption
            :icon="state.playlistId.value === row.id ? 'check' : 'list-video'"
            :label="row.title || t('createForms.playlist.fallbackName')"
            :detail="String(row.description || '').trim().split('\n')[0]"
            :enter="index === 0 && hasQuery"
          />
        </div>
      </div>
    </div>
    <p
      id="work-video-playlist-error"
      class="folder-field-error"
      :class="{ hidden: !state.errors.playlist }"
      data-prks-field-error="work-video-playlist"
      role="alert"
    >{{ state.errors.playlist }}</p>
    <p id="work-video-playlist-hint" class="meta-row meta-row--hint meta-row--compact">{{ t('createForms.playlist.hint') }}</p>
  </div>
</template>
