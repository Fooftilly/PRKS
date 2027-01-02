<script setup lang="ts">
/** "Add to…": the Projects and Playlists that changed last, a search for the others, and a new Project. */
import { computed, ref, shallowRef } from 'vue'
import {
  DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger,
} from 'reka-ui'
import { t } from '../../i18n'
import PrksIcon from '../../components/PrksIcon.vue'
import LookIcon from '../looks/LookIcon.vue'
import {
  addElsewhere, addToNewProject, addToPlaylist, addToProject, chosenFiles, placeDetail, readPlaces, recentPlaces, stillChosen,
  type ChosenFile, type Places, type RecentPlace,
} from './add-to'
import { sitesRead } from '../player-sites/video-work'
import { filesText } from './selection'

defineProps<{ disabled: boolean }>()

const open = ref(false)
const places = shallowRef<Places | null>(null)
const opened = shallowRef<readonly ChosenFile[]>([])
const files = computed(() => stillChosen(opened.value))
const recent = computed(() => places.value ? recentPlaces(places.value) : [])
const known = computed(() => !!places.value && places.value.projects.length + places.value.playlists.length > 0)
let pending: (() => Promise<void>) | null = null
let reads = 0

async function onOpen(now: boolean): Promise<void> {
  open.value = now
  if (!now) return
  opened.value = chosenFiles()
  places.value = null
  const mine = ++reads
  // The sites can make videos of some files.
  void sitesRead().then(() => { if (mine === reads) opened.value = chosenFiles() })
  const read = await readPlaces()
  if (mine === reads) places.value = read
}

function add(place: RecentPlace): Promise<void> {
  if (place.type === 'playlist') return addToPlaylist(place.id, place.title, files.value)
  return addToProject({ id: place.id, label: place.title, questionId: null, role: 'related' }, files.value)
}

/** The action runs once the focus is back on the button, so a dialog that it opens returns the focus there. */
function onClosed(): void {
  const action = pending
  pending = null
  if (action) queueMicrotask(() => { void action() })
}
</script>

<template>
  <DropdownMenuRoot :open="open" :modal="false" @update:open="onOpen">
    <DropdownMenuTrigger as="button" type="button" class="prks-btn prks-btn--secondary prks-btn--sm" data-bulk-open="add" :title="t('bulk.addTo.title')" :disabled="disabled">
      <PrksIcon name="plus" size="nav" /><span class="prks-btn__label">{{ t('bulk.addTo.button') }}</span>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent
        id="prks-add-to-menu"
        class="prks-workspace-menu prks-add-to"
        side="top"
        align="center"
        :side-offset="8"
        :collision-padding="8"
        loop
        @close-auto-focus="onClosed"
      >
        <DropdownMenuLabel class="prks-add-to__heading">{{ t('bulk.addTo.heading', { files: filesText(files.length) }) }}</DropdownMenuLabel>
        <p v-if="!places" class="prks-add-to__heading" role="status">{{ t('common.status.loading') }}</p>
        <DropdownMenuItem
          v-for="place in recent"
          :key="`${place.type} ${place.id}`"
          as="button"
          type="button"
          class="prks-workspace-menu__item"
          :data-add-to="place.id"
          :disabled="place.type === 'playlist' && !files.some(({ video }) => video)"
          @select="pending = () => add(place)"
        >
          <span class="prks-workspace-menu__icon" aria-hidden="true"><LookIcon :color="place.look?.color" :symbol="place.look?.symbol" :fallback="place.type === 'project' ? 'folder-kanban' : 'clapperboard'" size="sm" /></span>
          <span class="prks-workspace-menu__label">
            <span class="prks-add-to__name">{{ place.title }}</span>
            <span class="prks-add-to__detail">{{ placeDetail(place, files) }}</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="known" as="button" type="button" class="prks-workspace-menu__item" data-add-to="search" @select="pending = () => addElsewhere(places!, files)">
          <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon name="search" size="sm" /></span>
          <span class="prks-workspace-menu__label">
            <span class="prks-add-to__name">{{ t('bulk.addTo.other') }}</span>
            <span class="prks-add-to__detail">{{ t('bulk.addTo.otherHint') }}</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem as="button" type="button" class="prks-workspace-menu__item" data-add-to="new" @select="pending = () => addToNewProject(files)">
          <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon name="plus" size="sm" /></span>
          <span class="prks-workspace-menu__label"><span class="prks-add-to__name">{{ t('bulk.addTo.newProject') }}</span></span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>
