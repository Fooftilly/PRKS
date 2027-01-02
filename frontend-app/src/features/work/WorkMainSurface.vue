<script setup lang="ts">
import { t } from '../../i18n'
import type { SourcePlace } from '../places/place'
import PrksDocType from '../../components/PrksDocType.vue'
import PinButton from '../pins/PinButton.vue'
import PrksRelSummary from '../../components/PrksRelSummary.vue'
import type { RelSummaryPart } from '../../components/relSummary'
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { videoSiteName } from '../../domain/video-sites'
import { sayNotInFile } from '../places/open'
import { readPlayerSites, usePlayerSites } from '../player-sites/sites'
import { originalPage, playerOfPage, type WorkVideoSource } from './video-embed'
import WorkPdfEmpty from './pdf-file/WorkPdfEmpty.vue'
import WorkPdfProblem, { type PdfProblem } from './pdf-file/WorkPdfProblem.vue'
import WorkVideoPane from './WorkVideoPane.vue'
import type { WorkMainSurfaceKind } from './main-surface'
import type { WorkSound } from '../sound/recordings'
import type { WorkPictures } from '../pictures/pages'
import type { WorkBook } from '../book/book'
import WorkBookPane from '../book/WorkBookPane.vue'
import WorkPicturesPane from '../pictures/WorkPicturesPane.vue'
import WorkSoundPane from '../sound/WorkSoundPane.vue'
import { pause, player } from '../sound/player'
import WorkVideoFilePane from '../video-file/WorkVideoFilePane.vue'
import FilePane from '../more-files/FilePane.vue'
import { closeFile, dropFile, shownFile } from '../more-files/files'
import { showFurtherFile } from '../places/open'
import { detailEditOwnerKey } from '../detail-edit-leave'
import AddedAnyway from '../alike/AddedAnyway.vue'

const props = defineProps<{
  showHeader: boolean
  title: string
  docType: string
  relSummaryParts: readonly RelSummaryPart[]
  workId: string
  kind: WorkMainSurfaceKind
  hasFile: boolean
  video: WorkVideoSource | null
  sound: WorkSound | null
  pictures: WorkPictures | null
  book: WorkBook | null
  dated: string
  permission: string
  /** Says that the file is on paper, and where. */
  paper: string
  webPage: string
  place?: SourcePlace | null
  found?: readonly string[] | null
}>()
const sites = usePlayerSites(() => props.kind === 'empty' && !!props.webPage)
const added = computed(() => playerOfPage(props.kind, props.webPage, sites.value))
const root = ref<HTMLElement | null>(null)
let open = true
onBeforeUnmount(() => { open = false })
/** A link to a time in a web page: PRKS knows with the list of sites if that is a video. */
async function checkPlace(): Promise<void> {
  const { place, kind } = props
  if (kind !== 'empty' || place?.kind !== 'time') return
  if (!sites.value) await readPlayerSites().catch(() => {})
  if (open && !added.value) sayNotInFile(place)
}
void checkPlace()
// The sites can come after the file is open, and Notes start as beside any other video.
watch(added, (now, before) => {
  if (now && !before && root.value) window.prksWorkNotesStartAsVideo?.(root.value, props.workId)
}, { flush: 'post' })
const original = computed(() => {
  if (added.value) return { href: props.webPage, name: added.value.name }
  const page = props.kind === 'video' && props.video ? originalPage(props.video) : null
  return page && { href: page.href, name: videoSiteName(page.provider) }
})

const tabId = String(inject(detailEditOwnerKey, null)?.tabId ?? '')
const further = computed(() => shownFile(tabId, props.workId))
const workspace = ref<HTMLElement | null>(null)
const showMain = (event: Event) => {
  if (!(event as CustomEvent<{ further?: boolean }>).detail?.further) closeFile(tabId)
}
// A video plays only while a pane shows it. The pane of the main file stays, but it is covered.
watch(() => further.value?.asset_id, (now) => {
  const screen = player.sound?.screen
  if (now && screen && workspace.value?.contains(screen as HTMLVideoElement)) pause()
})
onMounted(() => {
  // A place in the main file is asked for: a highlight, a Passage, a page.
  workspace.value?.addEventListener('prks:work-pdf-reveal', showMain)
  if (props.place?.kind === 'file') showFurtherFile(tabId, props.workId, props.place)
})
onBeforeUnmount(() => dropFile(tabId))

const problem = shallowRef<PdfProblem | null>(null)
/** The PDF reader (`works-pdf.js`) says what stands in place of the PDF. */
function showProblem(event: Event): void {
  problem.value = (event as CustomEvent<PdfProblem | null>).detail
}
</script>

<template>
  <div ref="root" class="work-detail">
    <div v-if="showHeader" class="prks-page-header page-header page-header--work">
      <div class="card-heading-row card-heading-row--wrap">
        <div class="prks-pin-title">
          <h1 class="page-header--work-title">{{ title }}</h1>
          <PinButton type="work" :id="workId" :title="title" />
        </div>
        <PrksDocType data-prks-role="work-header-doc-type" :type="docType" />
        <a v-if="original" class="work-video-original" :href="original.href" target="_blank" rel="noopener noreferrer">{{ t('work.surface.openOnSite', { site: original.name }) }}<span class="prks-sr-only">{{ ' ' + t('work.surface.newTab') }}</span></a>
      </div>
      <PrksRelSummary :parts="relSummaryParts" />
    </div>
    <h1 v-else class="prks-sr-only">{{ title }}</h1>
    <AddedAnyway :work-id="workId" :title="title" />
    <div class="document-view document-view--work">
      <div class="work-main-column">
        <div ref="workspace" class="work-workspace" :data-work-id="workId">
          <div v-if="kind === 'pdf' && hasFile" class="work-pdf-pane" @prks-pdf-problem="showProblem">
            <div data-prks-role="pdf-viewer"></div>
            <WorkPdfProblem v-if="problem" :key="problem.kind" :work-id="workId" :problem="problem" />
            <div data-prks-role="pdf-annotation-popup-host"></div>
          </div>
          <WorkVideoPane v-else-if="kind === 'video' || added" :work-id="workId" :doc-type="docType" :source="added ? { provider: '', providerId: '', sourceUrl: webPage } : video" :place="place" />
          <WorkSoundPane v-else-if="kind === 'audio' && sound" :key="sound.assetId" :work-id="workId" :title="title" :sound="sound" :dated="dated" :permission="permission" :place="place" :found="found" />
          <WorkVideoFilePane v-else-if="kind === 'video_file' && sound" :key="'video ' + sound.assetId" :work-id="workId" :title="title" :sound="sound" :dated="dated" :permission="permission" :place="place" :found="found" />
          <WorkPicturesPane v-else-if="kind === 'pictures' && pictures" :key="workId" :work-id="workId" :title="title" :pictures="pictures" :place="place" :found="found" />
          <WorkBookPane v-else-if="(kind === 'ebook' || kind === 'text') && book" :key="book.assetId" :work-id="workId" :title="title" :file="book" :place="place" :found="found" />
          <div v-else class="work-pdf-pane work-pdf-pane--empty">
            <WorkPdfEmpty :work-id="workId" :paper="paper" :web-page="webPage" />
          </div>
          <FilePane v-if="further" :key="further.asset_id" :work-id="workId" :file="further" :title="title" @close="dropFile(tabId)" />
          <div
            class="work-split-handle"
            role="separator"
            :aria-label="t('work.surface.resize')"
            tabindex="0"
          >
            <span class="work-split-handle-grip" aria-hidden="true"></span>
          </div>
          <div data-prks-role="work-research-notes-anchor"></div>
        </div>
      </div>
    </div>
  </div>
</template>
