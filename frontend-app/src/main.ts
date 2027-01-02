import { setSourceMessages } from './i18n'
import { englishMessages } from './i18n/english'
import { installLocaleReactivity } from './i18n/vue'
import { mountPrksVue, PRKS_VUE_ROOT_ID } from './mount'
import { registerConceptsBridge } from './features/concepts/session'
import { registerFolderDetailBridge } from './features/folder-detail/session'
import { registerFolderLibraryBridge } from './features/folder-library/session'
import { registerRecentBridge } from './features/recent/session'
import { registerTypesBridge } from './features/types/session'
import { registerTagsBridge } from './features/tags/session'
import { registerPublishersBridge } from './features/publishers/session'
import { registerProcessingQueueBridge } from './features/processing-queue/session'
import { registerResearchGraphBridge } from './features/research-graph/session'
import { registerSavedViewsBridge } from './features/saved-views/session'
import { registerNotesBridge } from './features/notes/session'
import { registerProjectsBridge } from './features/projects/session'
import { registerSearchBridge } from './features/search/session'
import { registerDetailEditLeave } from './features/detail-edit-leave'
import { registerArgumentsBridge } from './features/arguments/session'
import { registerPeopleBridge } from './features/people/session'
import { registerPersonGroupsBridge } from './features/person-groups/session'
import { registerPlaylistsBridge } from './features/playlists/session'
import { registerPositionsBridge } from './features/positions/session'
import { registerPerformanceDiagnosticsBridge } from './features/performance-diagnostics/activation'
import { registerSettingsNavigationBridge } from './features/settings/navigation'
import { registerLibraryRole } from './features/library-role/role'
import { registerProgressBridge } from './features/progress/session'
import { registerWorkPanelReadBridge } from './features/work/panel-session'
import { registerWorkMetadataEditorBridge } from './features/work/metadata-session'
import { registerLookUpBridge } from './features/look-up/cards'
import { registerTopLayerBridge } from './app-shell/top-layer'
import { registerPageLeaveGuardBridge } from './lifecycle/page-leave-guard'
import { registerWorkLists } from './components/work-lists'
import { registerWorkSelection } from './features/work-selection/selection'
import { registerWorkPrivateNotesBridge } from './features/work/private-note-session'
import { watchNotesFreshness } from './features/work/notes-freshness'
import { registerWorkResearchNotesBridge } from './features/work/research-note-session'
import { registerResearchNotesRecoveryBridge } from './features/work/research-notes-recovery'
import { registerPrivateNotesRecoveryBridge } from './features/work/private-notes-recovery'
import { registerFolderPrivateNotesRecoveryBridge } from './features/folder-detail/private-notes-recovery'
import { registerIdentifierRows } from './features/add-by-identifier/palette'
import { registerPagePrint } from './features/print/page-print'
import { registerNoteEditorBridge } from './note-editor/editor'
import { registerNoteMarkdownBridge } from './note-markdown/bridge'
import { registerUndo } from './features/undo/undo'
import { registerWorkStatus } from './features/work/work-status'
import { registerWorkDetailBridge } from './features/work/session'
import { registerHighlightsPanelBridge } from './features/highlights/session'
import { registerPdfLinks } from './features/passages/linked-text'
import { registerHighlightMeanings } from './features/work/highlight-meanings'
import { registerWorkPdfAnnotationPopupBridge } from './features/work/pdf-annotation-popup'
import { registerMapPlaces } from './features/pictures/map-places'
import { registerNoteMentions } from './features/note-mentions/register'
import { registerPlaces } from './features/places/register'
import { registerPassageTitleLeave } from './features/passages/leave'
import { registerSavedPassageBridge } from './features/passages/saved'
import { registerWorkPdfAnnotationDrawerBridge } from './features/work/pdf-annotation-drawer'
import { registerCitationsBridge } from './features/citations/session'
import { registerPageStatePresenter } from './route-surface/page-state'
import { registerPdfDownload } from './features/pdf-download/opening'
import { registerPageLabelsBridge } from './features/page-labels/session'
import { registerSoundPlayer } from './features/sound/player'
import { registerPaletteActions } from './palette/actions'
import { registerActivity } from './features/activity/activity'
import { registerPins } from './features/pins/pins'
import { registerTriedManifests } from './features/pictures/tried-manifests'
import { registerReadingPlaces } from './features/work/reading-places'
import { registerReadingRoom } from './features/reading-room/mount'
import { mountPrksSetup, PRKS_SETUP_ROOT_ID } from './features/setup/mount'

setSourceMessages(englishMessages())
installLocaleReactivity()

// Settings subscribes to it when it mounts.
registerActivity(window)
// The sidebar shows them at once.
registerPins(window)

const target = document.getElementById(PRKS_VUE_ROOT_ID)
if (target) {
  mountPrksVue(target)
}
// frontend/setup.html: a first run waiting for setup serves only this (#612).
const setupTarget = document.getElementById(PRKS_SETUP_ROOT_ID)
if (setupTarget) {
  mountPrksSetup(setupTarget)
}

registerPerformanceDiagnosticsBridge(window)
registerNoteMarkdownBridge(window)
registerNoteEditorBridge(window)
registerSettingsNavigationBridge(window)
registerProgressBridge(window)
registerConceptsBridge(window)
registerFolderLibraryBridge(window)
registerFolderDetailBridge(window)
registerRecentBridge(window)
registerTypesBridge(window)
registerTagsBridge(window)
registerPublishersBridge(window)
registerProcessingQueueBridge(window)
registerResearchGraphBridge(window)
registerSearchBridge(window)
registerSavedViewsBridge(window)
registerProjectsBridge(window)
registerNotesBridge(window)
registerPositionsBridge(window)
registerArgumentsBridge(window)
registerDetailEditLeave(window)
registerLibraryRole(window)
registerPlaylistsBridge(window)
registerPeopleBridge(window)
registerPersonGroupsBridge(window)
registerWorkPanelReadBridge(window)
registerWorkMetadataEditorBridge(window)
registerPageLeaveGuardBridge(window)
registerTopLayerBridge(window)
registerLookUpBridge(window)
registerWorkLists(window)
registerWorkSelection(window)
registerWorkPrivateNotesBridge(window)
registerWorkResearchNotesBridge(window)
watchNotesFreshness(window)
registerResearchNotesRecoveryBridge(window)
registerPrivateNotesRecoveryBridge(window)
registerFolderPrivateNotesRecoveryBridge(window)
registerWorkDetailBridge(window)
registerIdentifierRows(window)
registerPagePrint(window)
registerUndo(window)
registerWorkStatus(window)
registerHighlightMeanings(window)
registerHighlightsPanelBridge(window)
registerPdfLinks(document)
registerWorkPdfAnnotationPopupBridge(window)
registerPassageTitleLeave(window)
registerSavedPassageBridge(window)
registerNoteMentions(window)
registerMapPlaces(window)
registerPlaces(window)
registerWorkPdfAnnotationDrawerBridge(window)
registerCitationsBridge(window)
registerPageLabelsBridge(window)
registerPdfDownload(window)
registerSoundPlayer(window)
registerReadingPlaces(window)
registerTriedManifests(window)
registerPaletteActions(window)
registerPageStatePresenter(window)
registerReadingRoom(window)
