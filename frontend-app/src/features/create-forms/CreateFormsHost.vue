<script setup lang="ts">
import { computed, ref } from 'vue'
import FolderCreateForm from './FolderCreateForm.vue'
import GroupCreateForm from './GroupCreateForm.vue'
import NewFileForm from './NewFileForm.vue'
import PersonCreateForm from './PersonCreateForm.vue'
import PersonTemplateForm from './PersonTemplateForm.vue'
import PlaylistCreateForm from './PlaylistCreateForm.vue'
import RoleLinkForm from './RoleLinkForm.vue'
import SavedViewForm from '../saved-views/SavedViewForm.vue'
import ModalDialog from '../../modal/ModalDialog.vue'
import { t } from '../../i18n'

const savedViewRef = ref<InstanceType<typeof SavedViewForm> | null>(null)

/** Saved View's heading follows its mode (new or edit). */
const savedViewTitle = computed(() => savedViewRef.value?.title ?? '')
</script>

<template>
  <!--
    ModalHost renders this inside its own layer (#1036): each form is the
    body of a ModalDialog shell and registers its own opening, close and
    Escape steps with it. openModal / closeModals reach the shells through
    window.prksModalHost. Settings keeps its classic shell.
  -->
  <ModalDialog
    edits
    id="work-modal"
    :title="t('createForms.title.newFile')"
    dialog-class="modal-wide modal--create-file"
    body-class="modal-body--scroll"
    with-footer
  >
    <NewFileForm />
  </ModalDialog>
  <ModalDialog edits id="folder-modal" dialog-class="modal--create-record" body-class="modal-body--scroll" title-icon="folder" :title="t('createForms.title.newFolder')" with-footer>
    <FolderCreateForm />
  </ModalDialog>
  <ModalDialog edits id="playlist-modal" dialog-class="modal--create-record" body-class="modal-body--scroll" title-icon="list-video" :title="t('createForms.title.newPlaylist')" with-footer>
    <PlaylistCreateForm />
  </ModalDialog>
  <ModalDialog edits id="saved-view-modal" dialog-class="modal--create-record" body-class="modal-body--scroll" title-icon="bookmark" :title="savedViewTitle" with-footer>
    <SavedViewForm ref="savedViewRef" />
  </ModalDialog>
  <ModalDialog edits id="group-modal" dialog-class="modal--create-record" body-class="modal-body--scroll" title-icon="users" :title="t('createForms.title.newGroup')" with-footer>
    <GroupCreateForm />
  </ModalDialog>
  <ModalDialog
    edits
    id="person-modal"
    dialog-class="modal--create-record"
    body-class="modal-body--scroll"
    title-icon="user"
    :title="t('createForms.title.newPerson')"
    with-footer
  >
    <PersonCreateForm />
  </ModalDialog>
  <ModalDialog edits id="person-template-modal" dialog-class="modal--create-record" title-icon="file-text" :title="t('createForms.title.personTemplate')">
    <PersonTemplateForm />
  </ModalDialog>
  <ModalDialog edits id="role-modal" dialog-class="modal--create-record" body-class="modal-body--scroll" title-icon="link" :title="t('createForms.title.roleLink')" with-footer>
    <RoleLinkForm />
  </ModalDialog>
</template>
