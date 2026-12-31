<template>
  <!-- Bootstrap fixture only. Not a product surface and not application state. -->
  <span data-prks-vue-bootstrap="ready" hidden></span>
  <Teleport v-if="settingsHostReady" to="#prks-settings-root">
    <SettingsSurface />
  </Teleport>
  <CommandPalette />
  <ModalHost>
    <CreateFormsHost />
    <SettingsDialogs />
    <WorkspacesDialog />
    <WorkPreviewDialog />
    <WorkMergeDialog />
    <PersonMergeDialog />
    <AnnotatedBibliographyDialog />
    <PageLabelsDialog />
    <LookDialog />
    <PdfDownloadDialog />
    <LinkRecordsDialog />
    <ShortcutsDialog />
    <HeldChangesDialog />
  </ModalHost>
  <WorkspaceShell />
  <AppChrome />
  <WorkMenu />
  <SelectionBar />
  <BulkSheet />
  <ChangeMessage />
  <LookUpCards />
  <LinkCard />
  <DropFiles />
  <FolderDragLabel />
</template>

<script setup lang="ts">
import { ref } from 'vue'
import AppChrome from './app-shell/AppChrome.vue'
import SettingsDialogs from './features/settings/SettingsDialogs.vue'
import SettingsSurface from './features/settings/SettingsSurface.vue'
import CreateFormsHost from './features/create-forms/CreateFormsHost.vue'
import CommandPalette from './palette/CommandPalette.vue'
import ModalHost from './modal/ModalHost.vue'
import WorkspaceShell from './workspace-shell/WorkspaceShell.vue'
import WorkspacesDialog from './features/workspaces/WorkspacesDialog.vue'
import WorkPreviewDialog from './components/WorkPreviewDialog.vue'
import WorkMergeDialog from './features/work-merge/WorkMergeDialog.vue'
import PersonMergeDialog from './features/person-merge/PersonMergeDialog.vue'
import LookDialog from './features/looks/LookDialog.vue'
import AnnotatedBibliographyDialog from './features/annotated-bibliography/AnnotatedBibliographyDialog.vue'
import PdfDownloadDialog from './features/pdf-download/PdfDownloadDialog.vue'
import LinkRecordsDialog from './features/projects/LinkRecordsDialog.vue'
import PageLabelsDialog from './features/page-labels/PageLabelsDialog.vue'
import ChangeMessage from './features/undo/ChangeMessage.vue'
import DropFiles from './features/drop-files/DropFiles.vue'
import BulkSheet from './features/work-selection/BulkSheet.vue'
import SelectionBar from './features/work-selection/SelectionBar.vue'
import WorkMenu from './features/work-menu/WorkMenu.vue'
import LinkCard from './features/link-card/LinkCard.vue'
import FolderDragLabel from './features/folder-drag/FolderDragLabel.vue'
import HeldChangesDialog from './features/library-role/HeldChangesDialog.vue'
import LookUpCards from './features/look-up/LookUpCards.vue'
import ShortcutsDialog from './features/shortcuts/ShortcutsDialog.vue'

const settingsHostReady = ref(
  typeof document !== 'undefined' && document.getElementById('prks-settings-root') != null,
)
</script>
