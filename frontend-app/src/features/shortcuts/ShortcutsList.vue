<script setup lang="ts">
import { computed } from 'vue'
import { t, type PlainMessageKey } from '../../i18n'
import { useDialogLifecycle } from '../../modal/dialogs'
import SettingsSwitch from '../settings/SettingsSwitch.vue'
import PrksKey from '../../components/PrksKey.vue'
import { useBracketSigns } from './key-signs'
import { ALT_KEY as ALT, isMac as mac, MOD_KEY as MOD } from './platform-keys'
import { setSingleKeyShortcuts, singleKeyShortcuts } from './shortcuts'

const SWITCH_ID = 'prks-setting-single-key-shortcuts'
useDialogLifecycle({ focusInitial: () => document.getElementById(SWITCH_ID)?.focus() })

const SHIFT = t('shortcuts.key.shift')
const LEVEL = mac ? [MOD, '⌃'] : [SHIFT, ALT]
const enter = t('shortcuts.key.enter')
const click = t('shortcuts.key.click')

interface Shortcut {
  /** Alternatives; each is the keys pressed together. */
  keys: string[][]
  action: PlainMessageKey
}

const brackets = useBracketSigns()
const groups = computed((): { name: PlainMessageKey; rows: Shortcut[]; hint?: string }[] => [
  {
    name: 'shortcuts.group.page',
    hint: brackets.value.known ? undefined : t('shortcuts.keyPlace'),
    rows: [
      { keys: [[MOD, 'K']], action: 'shortcuts.action.palette' },
      { keys: [['/']], action: 'shortcuts.action.filter' },
      { keys: [['?']], action: 'shortcuts.action.help' },
      { keys: [[MOD, 'Z']], action: 'shortcuts.action.undo' },
      { keys: [[t('shortcuts.key.escape')]], action: 'shortcuts.action.escape' },
      { keys: [[MOD, enter]], action: 'shortcuts.action.save' },
      { keys: [['P']], action: 'shortcuts.action.preview' },
      { keys: [[SHIFT, 'F10']], action: 'shortcuts.action.fileMenu' },
      { keys: [[SHIFT, click], [SHIFT, t('shortcuts.key.arrows')]], action: 'shortcuts.action.selectRange' },
      { keys: [[MOD, ALT, brackets.value.right]], action: 'shortcuts.action.workspaceNext' },
      { keys: [[MOD, ALT, brackets.value.left]], action: 'shortcuts.action.workspacePrevious' },
      { keys: [[SHIFT, 'F10']], action: 'shortcuts.action.tabMenu' },
      { keys: [[t('shortcuts.key.arrows')]], action: 'shortcuts.action.divider' },
      { keys: [[t('shortcuts.key.home')], [t('shortcuts.key.end')]], action: 'shortcuts.action.dividerLimit' },
      { keys: [[enter]], action: 'shortcuts.action.dividerReset' },
    ],
  },
  {
    name: 'shortcuts.group.links',
    rows: [
      { keys: [[MOD, click], [t('shortcuts.key.middleClick')]], action: 'shortcuts.action.newTab' },
      { keys: [[ALT, click]], action: 'shortcuts.action.split' },
      { keys: [[t('shortcuts.key.space')], [t('shortcuts.key.longPress')]], action: 'shortcuts.action.linkCard' },
    ],
  },
  {
    name: 'shortcuts.group.palette',
    rows: [
      { keys: [[enter]], action: 'shortcuts.action.open' },
      { keys: [[MOD, enter]], action: 'shortcuts.action.newTab' },
      { keys: [[ALT, enter]], action: 'shortcuts.action.split' },
    ],
  },
  {
    name: 'shortcuts.group.file',
    rows: [
      { keys: [['F8']], action: 'shortcuts.action.layoutNext' },
      { keys: [[SHIFT, 'F8']], action: 'shortcuts.action.layoutPrevious' },
      { keys: [[MOD, 'F']], action: 'shortcuts.action.find' },
      { keys: [[t('shortcuts.key.arrows')]], action: 'shortcuts.action.pdfStep' },
      { keys: [[t('shortcuts.key.pageDown')], [t('shortcuts.key.space')]], action: 'shortcuts.action.pdfForward' },
      { keys: [[t('shortcuts.key.pageUp')], [SHIFT, t('shortcuts.key.space')]], action: 'shortcuts.action.pdfBack' },
      { keys: [[t('shortcuts.key.home')]], action: 'shortcuts.action.pdfFirst' },
      { keys: [[t('shortcuts.key.end')]], action: 'shortcuts.action.pdfLast' },
      { keys: [['1']], action: 'shortcuts.action.pdfHighlight' },
      { keys: [['S']], action: 'shortcuts.action.pdfSentences' },
      { keys: [['↓'], ['↑']], action: 'shortcuts.action.pdfSentence' },
      { keys: [[SHIFT, '↓'], [SHIFT, '↑']], action: 'shortcuts.action.pdfSentenceMore' },
      { keys: [['→'], ['←']], action: 'shortcuts.action.pdfWordMore' },
      { keys: [[enter]], action: 'shortcuts.action.pdfSentenceMenu' },
      { keys: [[ALT, '←']], action: 'shortcuts.action.pdfPlaceBack' },
      { keys: [[ALT, '→']], action: 'shortcuts.action.pdfPlaceForward' },
    ],
  },
  {
    name: 'shortcuts.group.notes',
    rows: [
      { keys: [[MOD, 'B']], action: 'shortcuts.action.bold' },
      { keys: [[MOD, 'I']], action: 'shortcuts.action.italic' },
      { keys: [[MOD, 'F']], action: 'shortcuts.action.findNotes' },
      { keys: [mac ? [MOD, ALT, 'F'] : [MOD, 'H']], action: 'shortcuts.action.replaceNotes' },
      { keys: [[...LEVEL, '↓']], action: 'shortcuts.action.heading' },
      { keys: [[...LEVEL, '↑']], action: 'shortcuts.action.headingLarger' },
      { keys: [[MOD, 'L']], action: 'shortcuts.action.bulletList' },
      { keys: [[MOD, ALT, 'L']], action: 'shortcuts.action.numberedList' },
      { keys: [[SHIFT, MOD, 'L']], action: 'shortcuts.action.checkList' },
      { keys: [[...LEVEL, '→']], action: 'shortcuts.action.indent' },
      { keys: [[...LEVEL, '←']], action: 'shortcuts.action.outdent' },
      { keys: [[MOD, "'"]], action: 'shortcuts.action.quote' },
      { keys: [[...LEVEL, enter]], action: 'shortcuts.action.insertPlace' },
      { keys: [[MOD, ALT, 'C']], action: 'shortcuts.action.code' },
      { keys: [[MOD, ALT, 'I']], action: 'shortcuts.action.image' },
      { keys: [[MOD, 'E']], action: 'shortcuts.action.plain' },
      { keys: [[SHIFT, MOD, 'V']], action: 'shortcuts.action.pastePlain' },
      { keys: [[MOD, 'P']], action: 'shortcuts.action.togglePreview' },
      { keys: [['F9']], action: 'shortcuts.action.sideBySide' },
      { keys: [['F11']], action: 'shortcuts.action.fullscreen' },
    ],
  },
])
</script>

<template>
  <SettingsSwitch
    :id="SWITCH_ID"
    :on="singleKeyShortcuts"
    :label="t('shortcuts.singleKey')"
    labelled-by="prks-lbl-single-key"
    described-by="prks-hint-single-key"
    @click="setSingleKeyShortcuts(!singleKeyShortcuts)"
  >{{ t('shortcuts.singleKeyHint') }}</SettingsSwitch>
  <section v-for="group in groups" :key="group.name" class="shortcuts">
    <h4>{{ t(group.name) }}</h4>
    <dl>
      <div v-for="row in group.rows" :key="row.action" class="shortcuts__row">
        <dt>{{ t(row.action) }}</dt>
        <dd>
          <template v-for="(combo, at) in row.keys" :key="at">
            <span v-if="at > 0" class="meta-row">{{ t('shortcuts.or') }}</span>
            <span class="shortcuts__combo"><PrksKey v-for="key in combo" :key="key" :sign="key" /></span>
          </template>
        </dd>
      </div>
    </dl>
    <p v-if="group.hint" class="meta-row">{{ group.hint }}</p>
  </section>
</template>

<style scoped>
.shortcuts h4 {
  margin: var(--space-lg) 0 var(--space-xs);
  font-size: var(--text-sm);
}

.shortcuts dl {
  margin: 0;
}

.shortcuts__row {
  display: flex;
  gap: var(--space-md);
  align-items: center;
  justify-content: space-between;
  padding: var(--space-xs) 0;
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm);
}

.shortcuts__row dd {
  display: flex;
  flex: none;
  gap: var(--space-xs);
  align-items: center;
  margin: 0;
}

.shortcuts__combo {
  display: inline-flex;
  gap: 2px;
}
</style>
