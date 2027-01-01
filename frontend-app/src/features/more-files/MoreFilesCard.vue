<script setup lang="ts">
/** "More files" in the Details of a source: what belongs to it beside its main file. */
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import { computed, nextTick, onBeforeUnmount, ref, shallowRef } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { deleteFile, FilesChanged, readFiles, renameFile, useAsMainFile, type MoreFile, type MoreFiles } from '../../api/more-files'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { t, type LiveText } from '../../i18n'
import LargeUploadRow from '../add-source/LargeUploadRow.vue'
import { readOnly } from '../library-role/role'
import { managedPdfChanged } from '../work/managed-pdf-changed'
import { addFiles, addingTo, filesChanged, largeOf, leaveOut, tryAgain } from './add'
import { becomesMain, closeFile, dropFile, heldFiles, mayBecomeMain, openFile, revealFile, putFiles, putRead, shownFile } from './files'
import { factsOf, iconOf, madeOn, viewOf } from './kinds'
import { dropUnchangedNames, nameDrafts, type NameDraft } from './names'

const props = defineProps<{ workId: string; ownerTabId: string; sourceKind: string }>()

const headingId = newDomId()
const nameId = newDomId()
const root = ref<HTMLElement | null>(null)
const picker = ref<HTMLInputElement | null>(null)
const connected = useConnected()
const canEdit = computed(() => !readOnly.value)
const held = computed(() => heldFiles(props.workId))
const files = computed(() => held.value?.files ?? [])
const adding = computed(() => addingTo(props.workId))
const open = computed(() => shownFile(props.ownerTabId, props.workId)?.asset_id ?? '')

const busy = ref(false)
const failure = shallowRef<LiveText | null>(null)

/** A source of pictures and a video of a site have no file that could make room. */
const mainMayChange = computed(() => (held.value?.main ? ['pdf', 'audio', 'video_file', 'ebook', 'text'].includes(props.sourceKind) : props.sourceKind !== 'video'))

/** A refusal names the files, but not the main one, which another member can have changed too. */
async function readAgain(): Promise<void> {
  try {
    putRead(props.workId, await readFiles(props.workId))
  } catch { /* The files of the refusal are shown, and the next try reads again. */ }
}

async function change(run: () => Promise<MoreFiles>, failed: LiveText): Promise<boolean> {
  if (busy.value) return false
  busy.value = true
  failure.value = null
  try {
    putFiles(props.workId, await run())
    filesChanged(props.workId)
    return true
  } catch (error) {
    if (error instanceof FilesChanged) {
      putFiles(props.workId, error.now)
      await readAgain()
      failure.value = () => t('moreFiles.changed')
    } else failure.value = requestFailureText(error, failed)
    return false
  } finally {
    busy.value = false
  }
}

function add(chosen: readonly File[]): void {
  if (chosen.length) addFiles(props.workId, chosen)
}
function onPicked(): void {
  add([...picker.value?.files ?? []])
  picker.value!.value = ''
}

const dropping = ref(false)
const takesDrop = (event: DragEvent) => canEdit.value && connected.value && !!event.dataTransfer?.types.includes('Files')
function onDragOver(event: DragEvent): void {
  if (!takesDrop(event)) return
  event.preventDefault()
  dropping.value = true
}
function onDrop(event: DragEvent): void {
  dropping.value = false
  if (!takesDrop(event)) return
  event.preventDefault()
  add([...event.dataTransfer!.files])
}

interface OwnerPane {
  generation?: number
  mounted?: boolean
  getEntity?: (name: string) => { id?: unknown } | null | undefined
  query?: (selector: string) => Element | null
  lastResolvedRoute?: { canonicalHash?: string }
}
const ownerPane = () => (window.prksGetTabContext as ((tabId: string) => OwnerPane | null) | undefined)?.(props.ownerTabId)

function show(file: MoreFile): void {
  revealFile(ownerPane()?.query?.('.work-workspace'))
  // On a phone the Details cover it.
  if (document.body.classList.contains('prks-overlay-open')) window.prksToggleRightPanelOverlay?.(false)
  openFile(props.ownerTabId, props.workId, file.asset_id)
}

// The menu of a file

type Action = 'download' | 'rename' | 'main' | 'delete'
let chosen: { action: Action; file: MoreFile } | null = null
const actionsOf = (file: MoreFile) => [
  { id: 'download', icon: 'download', label: t('moreFiles.download') },
  ...(canEdit.value ? [{ id: 'rename', icon: 'pencil', label: t('moreFiles.rename') }] : []),
  ...(canEdit.value && file.may_be_main && mainMayChange.value ? [{ id: 'main', icon: 'arrow-left-right', label: t('moreFiles.useAsMain') }] : []),
  ...(canEdit.value ? [{ id: 'delete', icon: 'trash', label: t('moreFiles.delete') }] : []),
] as { id: Action; icon: string; label: string }[]

function runChosen(event: Event): void {
  if (!chosen) return
  event.preventDefault()
  const { action, file } = chosen
  chosen = null
  if (action !== 'rename') focus(file.asset_id)
  if (action === 'download') download(file)
  else if (action === 'rename') startRename(file)
  else if (action === 'main') void makeMain(file)
  else void remove(file)
}
function focus(id: string): void {
  root.value?.querySelector<HTMLElement>(`[data-file-menu="${id}"]`)?.focus()
}
function download({ url, name }: MoreFile): void {
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
}

const draftOf = ({ asset_id: id }: MoreFile) => (canEdit.value ? nameDrafts.get(id) : undefined)
onBeforeUnmount(() => dropUnchangedNames(props.workId))
function startRename(file: MoreFile): void {
  nameDrafts.set(file.asset_id, { workId: props.workId, name: file.name, was: file.name })
  void nextTick(() => {
    const field = document.getElementById(`${nameId}-${file.asset_id}`) as HTMLInputElement | null
    field?.focus()
    // The ending tells what the file is.
    field?.setSelectionRange(0, file.name.includes('.') ? file.name.lastIndexOf('.') : file.name.length)
  })
}
async function rename({ asset_id: id }: MoreFile, draft: NameDraft): Promise<void> {
  const sent = draft.name
  if (!sent.trim() || busy.value || renamedMeanwhile(id, draft)) return
  if (!(await change(() => renameFile(props.workId, id, sent, held.value!.changed), () => t('moreFiles.notSaved')))) {
    renamedMeanwhile(id, draft)
    return
  }
  draft.was = sent.trim()
  // What was typed during the request stays in the field.
  if (nameDrafts.get(id) === draft && draft.name === sent) endRename(id)
}
/** Tells the user once about a newer name that the field hides. */
function renamedMeanwhile(id: string, draft: NameDraft): boolean {
  const now = files.value.find((file) => file.asset_id === id)?.name
  if (now === undefined || now === draft.was || now === draft.name) return false
  draft.was = now
  failure.value = () => t('moreFiles.renamed', { name: now })
  return true
}
function endRename(id: string): void {
  nameDrafts.delete(id)
  void nextTick(() => focus(id))
}

async function remove(file: MoreFile): Promise<void> {
  const { changed } = held.value!
  const seen = { ...file }
  const made = madeOn(seen)
  const confirmed = await window.prksConfirmDestructive?.({
    title: t('moreFiles.deleteTitle', { name: file.name }),
    message: made ? t('moreFiles.deleteWith', { what: made }) : t('moreFiles.deleteMessage'),
    confirmLabel: t('moreFiles.delete'),
  })
  if (!confirmed || !await change(() => deleteFile(props.workId, seen, changed), () => t('moreFiles.notDeleted'))) return
  // Its Passages went with it, and no Argument quotes them now.
  window.prksPassageSourceChanged?.(props.workId, seen.asset_id)
  if (seen.passages) window.prksMarkArgumentsDomainChanged?.()
}

/** The same page again, which reads the source anew; it asks about what is typed there. */
function showAgain(tabId: string, pane: OwnerPane | null | undefined): void {
  const hash = pane?.lastResolvedRoute?.canonicalHash
  if (hash) void window.prksNavigate?.(hash, { replace: true, tabId })
}
function refreshOtherPanes(): void {
  window.prksForEachLiveTabContext?.((pane: OwnerPane & { tabId?: unknown }) => {
    const tabId = String(pane.tabId)
    if (pane.mounted && tabId !== props.ownerTabId && String(pane.getEntity?.('work')?.id) === props.workId) showAgain(tabId, pane)
  })
}

async function makeMain(file: MoreFile): Promise<void> {
  const route = ownerPane()?.generation
  const { main, changed } = held.value!
  const confirmed = await window.prksConfirmDialog?.({
    title: t('moreFiles.mainTitle', { name: file.name }),
    message: main ? t('moreFiles.mainMessage') : t('moreFiles.mainMessageNone'),
    confirmLabel: t('moreFiles.useAsMain'),
    danger: false,
  })
  if (!confirmed || !await mayBecomeMain(props.ownerTabId, file.asset_id)) return
  const before = open.value
  const done = await becomesMain(props.ownerTabId, file.asset_id,
    () => change(() => useAsMainFile(props.workId, file.asset_id, main, changed), () => t('moreFiles.notSaved')))
  if (!done) return
  // A citation of its Passages can name another Version now.
  if (file.passages) window.prksMarkArgumentsDomainChanged?.()
  managedPdfChanged(props.workId)
  refreshOtherPanes()
  if (ownerPane()?.generation !== route) return
  const showMain = () => showAgain(props.ownerTabId, ownerPane())
  // A file that was opened during the request can hold something typed.
  if (open.value && open.value !== before) return closeFile(props.ownerTabId, showMain)
  dropFile(props.ownerTabId)
  showMain()
}
</script>

<template>
  <div
    v-if="canEdit || files.length" ref="root" class="doc-meta-card more-files" :class="{ 'more-files--over': dropping }" role="group" :aria-labelledby="headingId" data-more-files
    @dragover="onDragOver" @dragleave="dropping = false" @drop="onDrop"
  >
    <div class="card-heading-row card-heading-row--wrap">
      <h3 :id="headingId">{{ t('moreFiles.title') }}</h3>
      <PrksButton v-if="canEdit" size="sm" icon="plus" data-prks-edit data-file-add :disabled="!connected" :title="connected ? t('moreFiles.addTitle') : t('moreFiles.offline')" @click="picker?.click()">{{ t('moreFiles.add') }}</PrksButton>
      <input ref="picker" type="file" multiple hidden data-file-picker @change="onPicked">
    </div>
    <p v-if="!files.length && !adding.length" class="meta-row more-files__none">{{ t('moreFiles.none') }}</p>
    <ul v-if="files.length" class="more-files__list">
      <li v-for="file in files" :key="file.asset_id" class="more-files__row" :class="{ 'more-files__row--open': file.asset_id === open }">
        <form v-if="draftOf(file)" class="more-files__form" @submit.prevent="rename(file, draftOf(file)!)" @keydown.esc.stop.prevent="endRename(file.asset_id)">
          <input :id="`${nameId}-${file.asset_id}`" v-model="draftOf(file)!.name" class="prks-input" maxlength="250" :aria-label="t('moreFiles.name')">
          <span class="more-files__buttons">
            <PrksButton size="sm" variant="primary" type="submit" :busy="busy" :disabled="!connected || !draftOf(file)!.name.trim()">{{ t('common.action.save') }}</PrksButton>
            <PrksButton size="sm" variant="ghost" @click="endRename(file.asset_id)">{{ t('common.action.cancel') }}</PrksButton>
          </span>
        </form>
        <template v-else>
          <component
            :is="viewOf(file) ? 'button' : 'a'" class="more-files__file" :data-file="file.asset_id" v-bind="viewOf(file) ? { type: 'button', 'aria-current': file.asset_id === open ? 'true' : undefined } : { href: file.url, download: file.name }"
            :title="file.name" @click="viewOf(file) && show(file)"
          >
            <PrksIcon :name="iconOf(file)" size="nav" />
            <span class="more-files__words">
              <strong dir="auto">{{ file.name }}</strong>
              <span>{{ factsOf(file) }}</span>
              <span v-if="madeOn(file)" data-file-made>{{ madeOn(file) }}</span>
            </span>
          </component>
          <DropdownMenuRoot :modal="false">
            <DropdownMenuTrigger as-child>
              <PrksIconButton :label="t('moreFiles.menu', { name: file.name })" :title="t('moreFiles.menuTitle')" :data-file-menu="file.asset_id"><PrksIcon name="ellipsis" size="nav" /></PrksIconButton>
            </DropdownMenuTrigger>
            <DropdownMenuPortal>
              <DropdownMenuContent class="prks-workspace-menu" side="bottom" align="end" :collision-padding="8" loop @close-auto-focus="runChosen">
                <DropdownMenuItem
                  v-for="entry in actionsOf(file)" :key="entry.id" as="button" type="button" class="prks-workspace-menu__item" :data-file-action="entry.id"
                  :disabled="entry.id !== 'download' && (busy || !connected)" @select="chosen = { action: entry.id, file }"
                >
                  <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon :name="entry.icon" size="sm" extra-class="prks-workspace-menu__icon-svg" /></span>
                  <span class="prks-workspace-menu__label">{{ entry.label }}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenuRoot>
        </template>
      </li>
    </ul>
    <ul v-if="adding.length" class="more-files__list" data-files-adding>
      <li v-for="one in adding" :key="one.key" class="more-files__adding">
        <template v-if="one.failure">
          <p class="more-files__failed" role="alert"><strong dir="auto">{{ one.file.name }}</strong> {{ one.failure() }}</p>
          <span class="more-files__buttons">
            <PrksButton size="sm" :disabled="!connected" @click="tryAgain(workId, one.key)">{{ t('common.action.retry') }}</PrksButton>
            <PrksButton size="sm" variant="ghost" @click="leaveOut(workId, one.key)">{{ t('moreFiles.leaveOut') }}</PrksButton>
          </span>
        </template>
        <LargeUploadRow v-else-if="largeOf(one.key)" :upload="largeOf(one.key)!" />
        <template v-else>
          <span class="more-files__sending" dir="auto">{{ one.file.name }}</span>
          <progress max="1" :value="one.sent" :aria-label="t('processing.queue.uploadingFile', { file: one.file.name })"></progress>
        </template>
      </li>
    </ul>
    <p v-if="failure" class="prks-status prks-status--danger" role="alert">{{ failure() }}</p>
  </div>
</template>

<style scoped>
.more-files--over { outline: 2px dashed var(--accent); outline-offset: -2px; }
.more-files__none { margin: 0; }
.more-files__list { margin: 0; padding: 0; list-style: none; }
.more-files__row { display: flex; align-items: center; gap: var(--space-xs); }
li + li { border-top: 1px solid var(--border); }
.more-files__row--open { background: var(--surface-selected); }
.more-files__file { display: flex; flex: 1 1 0; align-items: flex-start; gap: var(--space-sm); min-width: 0; padding: var(--space-sm); border: 0; background: transparent; color: var(--text-primary); font: inherit; font-size: var(--text-md); line-height: 1.4; text-align: start; text-decoration: none; cursor: pointer; }
.more-files__file :deep(svg) { flex: none; margin-top: 2px; color: var(--text-secondary); }
.more-files__file:is(:hover, :focus-visible) { background: var(--accent-soft); }
.more-files__file:focus-visible { outline-offset: -2px; }
.more-files__words { display: grid; min-width: 0; }
.more-files__words > strong { overflow-wrap: anywhere; font-weight: var(--weight-medium); }
.more-files__words > span { color: var(--text-secondary); font-size: var(--text-sm); }
.more-files__form { display: grid; flex: 1; gap: var(--space-xs); padding: var(--space-sm) 0; }
.more-files__buttons { display: flex; flex-wrap: wrap; gap: var(--space-xs); }
.more-files__adding { display: grid; gap: var(--space-xs); padding: var(--space-sm) 0; }
.more-files__adding progress { width: 100%; accent-color: var(--accent); }
.more-files__sending { font-size: var(--text-sm); overflow-wrap: anywhere; }
.more-files__failed { margin: 0; color: var(--text-danger); font-size: var(--text-sm); overflow-wrap: anywhere; }
@media (max-width: 900px), (any-pointer: coarse) {
  .more-files__file { min-height: 44px; }
}
</style>
