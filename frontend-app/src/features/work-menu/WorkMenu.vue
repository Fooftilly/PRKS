<script setup lang="ts">
/** The one menu of a file card. The right button, a long press and Shift+F10 open the same menu. */
import { computed, ref, shallowRef, watch } from 'vue'
import {
  DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuRoot, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger,
} from 'reka-ui'
import PrksIcon from '../../components/PrksIcon.vue'
import { workMenu, type WorkMenuRequest } from '../../components/work-menu'
import { workStatusLabel } from '../../domain/labels'
import { isWorkStatus, WORK_STATUSES } from '../../domain/work-status'
import { t, type PlainMessageKey } from '../../i18n'
import { readOnly } from '../library-role/role'
import {
  addToProject, canSelect, changeStatus, copyCitation, copyNoteLink, deleteFile, focusCard, openFile, openSheet, selectFile,
} from './actions'

interface Entry {
  readonly id: string
  readonly icon: string
  readonly label: PlainMessageKey
  readonly hint?: string
  readonly danger?: boolean
  readonly run: (file: WorkMenuRequest) => unknown
}

const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)
const file = shallowRef<WorkMenuRequest | null>(null)
const besides = ref(false)
const selects = ref(false)
let pending: (() => unknown) | null = null
let pointerLeft = false

watch(workMenu, (request) => {
  if (!request) return
  file.value = request
  pending = null
  pointerLeft = false
  besides.value = window.prksWorkspaceSplitFits?.() ?? false
  selects.value = canSelect()
}, { flush: 'sync' })

const open = computed({
  get: () => workMenu.value !== null,
  set: (value) => { if (!value) workMenu.value = null },
})

/** Every menu of a card keeps this order of its groups. A Reader sees only what does not change the library. */
const groups = computed(() => {
  const all: readonly { readonly id: string; readonly entries: readonly Entry[] }[] = [
    {
      id: 'open',
      entries: [
        { id: 'open', icon: 'file-text', label: 'workMenu.open', run: ({ card }) => card.querySelector<HTMLElement>('.work-card__link')?.click() },
        { id: 'new-tab', icon: 'plus', label: 'workMenu.newTab', hint: t('workMenu.newTabKeys', { key: mac ? '⌘' : 'Ctrl' }), run: (it) => openFile(it, 'new-tab') },
        ...(besides.value ? [{ id: 'beside', icon: 'columns-2', label: 'workMenu.beside', run: (it) => openFile(it, 'tile') } satisfies Entry] : []),
      ],
    },
    {
      id: 'change',
      entries: readOnly.value ? [] : [
        { id: 'folder', icon: 'folder', label: 'workMenu.folder', run: (it) => openSheet(it, 'folder') },
        { id: 'project', icon: 'folder-kanban', label: 'workMenu.projectMore', run: addToProject },
        { id: 'tags', icon: 'tags', label: 'workMenu.tags', run: (it) => openSheet(it, 'tags') },
      ],
    },
    {
      id: 'copy',
      entries: [
        { id: 'citation', icon: 'quote', label: 'workMenu.citation', run: copyCitation },
        { id: 'link', icon: 'link', label: 'workMenu.link', run: copyNoteLink },
      ],
    },
    {
      id: 'select',
      entries: [
        ...(selects.value ? [{ id: 'select', icon: 'square-check', label: 'workMenu.select', run: selectFile } satisfies Entry] : []),
        ...(readOnly.value ? [] : [{ id: 'delete', icon: 'trash-2', label: 'workMenu.delete', danger: true, run: deleteFile } satisfies Entry]),
      ],
    },
  ]
  return all.filter((group) => group.entries.length)
})

/** The action runs after the focus is back on the card, so a window it opens returns the focus there. */
function choose(run: Entry['run']): void {
  const it = file.value
  if (it) pending = () => run(it)
}

function onCloseAutoFocus(event: Event): void {
  event.preventDefault()
  if (workMenu.value) return
  const action = pending
  pending = null
  if (file.value && (action || !pointerLeft)) focusCard(file.value)
  if (action) queueMicrotask(action)
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
  // Reka keeps Tab inside an open menu. From the card, the browser finds the next control.
  event.stopPropagation()
  if (file.value) focusCard(file.value)
  if (event.shiftKey) event.preventDefault()
  workMenu.value = null
}
</script>

<template>
  <DropdownMenuRoot v-model:open="open" :modal="false">
    <DropdownMenuPortal>
      <DropdownMenuContent
        v-if="file"
        id="prks-work-menu"
        :key="file.id"
        class="prks-workspace-menu"
        :reference="file.at"
        :aria-label="t('workMenu.label', { title: file.title })"
        :aria-labelledby="undefined"
        side="bottom"
        align="start"
        :side-offset="2"
        :collision-padding="8"
        loop
        @close-auto-focus="onCloseAutoFocus"
        @interact-outside="pointerLeft = true"
        @keydown.capture="onKeydown"
        @contextmenu.prevent
      >
        <template v-for="(group, at) in groups" :key="group.id">
          <DropdownMenuSeparator v-if="at" class="prks-work-menu__line" />
          <DropdownMenuSub v-if="group.id === 'change'">
            <DropdownMenuSubTrigger as="button" type="button" class="prks-workspace-menu__item" data-work-menu="status">
              <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon name="circle-check" size="sm" /></span>
              <span class="prks-workspace-menu__label">{{ t('workMenu.status', { status: isWorkStatus(file.status) ? workStatusLabel(file.status) : file.status }) }}</span>
              <PrksIcon name="chevron-right" size="sm" />
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent class="prks-workspace-menu prks-work-menu__statuses" :side-offset="2" :collision-padding="8" loop @contextmenu.prevent>
                <DropdownMenuRadioGroup :model-value="file.status">
                  <DropdownMenuRadioItem
                    v-for="status in WORK_STATUSES"
                    :key="status"
                    as="button"
                    type="button"
                    class="prks-workspace-menu__item"
                    :value="status"
                    :data-work-menu-status="status"
                    @select="choose((it) => changeStatus(it, status))"
                  >
                    <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon :status="status" size="sm" /></span>
                    <span class="prks-workspace-menu__label">{{ workStatusLabel(status) }}</span>
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
          <DropdownMenuItem
            v-for="entry in group.entries"
            :key="entry.id"
            as="button"
            type="button"
            class="prks-workspace-menu__item"
            :class="{ 'prks-work-menu__danger': entry.danger }"
            :data-work-menu="entry.id"
            @select="choose(entry.run)"
          >
            <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon :name="entry.icon" size="sm" /></span>
            <span class="prks-workspace-menu__label">{{ t(entry.label) }}</span>
            <span v-if="entry.hint" class="prks-work-menu__hint" aria-hidden="true">{{ entry.hint }}</span>
          </DropdownMenuItem>
        </template>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>

<style>
#prks-work-menu,
.prks-work-menu__statuses {
  max-height: calc(100dvh - 16px);
}
.prks-work-menu__line {
  height: 1px;
  margin: var(--space-xs) 0;
  background: var(--border);
}
.prks-work-menu__hint {
  flex: none;
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.prks-work-menu__danger,
.prks-work-menu__danger .prks-workspace-menu__icon {
  color: var(--text-danger);
}
@media (any-pointer: coarse), (max-width: 900px) {
  :is(#prks-work-menu, .prks-work-menu__statuses) .prks-workspace-menu__item {
    min-height: 44px;
  }
}
@media (hover: none) {
  .prks-work-menu__hint { display: none; }
}
</style>
