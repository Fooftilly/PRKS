<script setup lang="ts">
/** The linked people of a file in Details, by role. Each chip has a menu to change the link where it is shown. */
import { computed, ref } from 'vue'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'reka-ui'
import PrksIcon from '../../components/PrksIcon.vue'
import { roleLabel } from '../../domain/labels'
import { t } from '../../i18n'
import { LINK_ROLES } from '../create-forms/role-link/save'
import { readOnly } from '../library-role/role'
import type { WorkPanelPerson } from './panel-read'
import { useRemovalFocus } from './removal-focus'

const props = defineProps<{ workId: string; people: readonly WorkPanelPerson[] }>()

const root = ref<HTMLElement | null>(null)
const holdFocus = useRemovalFocus(root, '.work-linked-persons__menu', '#panel-content .work-link-person-btn')

const groups = computed(() => {
  const byRole = new Map<string, WorkPanelPerson[]>()
  for (const person of props.people) {
    const group = byRole.get(person.roleType)
    if (group) group.push(person)
    else byRole.set(person.roleType, [person])
  }
  return Array.from(byRole, ([role, people]) => ({ role, people }))
})

function linked(person: WorkPanelPerson, role: string): boolean {
  return props.people.some((other) => other.personId === person.personId && other.roleType === role)
}

function linkOf(person: WorkPanelPerson) {
  return {
    workId: props.workId,
    personId: person.personId,
    roleType: person.roleType,
    displayName: person.displayName,
    canonicalName: person.canonicalName,
  }
}

let pending: (() => void) | null = null

function menuButton(person: WorkPanelPerson): HTMLElement | null {
  return root.value?.querySelector<HTMLElement>(menuSelector(person.personId, person.roleType)) ?? null
}

/** The action runs with the focus on the button of the chip, so a dialog it opens returns the focus there. */
function onCloseAutoFocus(event: Event, person: WorkPanelPerson): void {
  const action = pending
  pending = null
  if (!action) return
  event.preventDefault()
  menuButton(person)?.focus()
  action()
}

function menuSelector(personId: string, role: string): string {
  return `[data-person-id="${CSS.escape(personId)}"][data-role-type="${CSS.escape(role)}"]`
}

/** Holds the focus for the next chip, or for the chip of the same person under `role`. */
function hold(person: WorkPanelPerson, role?: string): void {
  const button = menuButton(person)
  if (button) holdFocus(button, role && menuSelector(person.personId, role))
}

function changeRole(person: WorkPanelPerson, role: string): void {
  if (role === person.roleType) return
  pending = () => {
    hold(person, role)
    void window.prksChangeWorkPersonRole?.(linkOf(person), role)
  }
}

function editCredit(person: WorkPanelPerson): void {
  pending = () => void window.prksEditRoleCreditOnWork?.(linkOf(person))
}

function unlink(person: WorkPanelPerson): void {
  pending = () => {
    hold(person)
    void window.prksRemoveWorkRoleLink?.(linkOf(person))
  }
}
</script>

<template>
  <div ref="root">
    <p v-if="people.length === 0" class="meta-row work-linked-persons__empty">{{ t('work.panel.noPeople') }}</p>
    <div v-for="group in groups" :key="group.role" class="work-linked-persons__role">
      <h4 class="work-linked-persons__role-title">{{ roleLabel(group.role) }}</h4>
      <div class="tag-cloud">
        <span v-for="person in group.people" :key="person.personId" class="work-linked-persons__chip tag">
          <a
            class="work-linked-persons__chip-link"
            :href="`#/people/${encodeURIComponent(person.personId)}`"
            :title="person.displayName !== person.canonicalName ? t('work.panel.profile', { name: person.canonicalName }) : undefined"
          >
            <PrksIcon name="user" size="sm" />
            {{ person.displayName }}
          </a>
          <DropdownMenuRoot v-if="!readOnly" :modal="false">
            <DropdownMenuTrigger as-child>
              <button
                type="button"
                class="work-linked-persons__menu"
                :data-person-id="person.personId"
                :data-role-type="group.role"
                :aria-label="t('work.panel.personMenu', { name: person.displayName, role: roleLabel(group.role) })"
                :title="t('work.panel.personMenu', { name: person.displayName, role: roleLabel(group.role) })"
              >
                <PrksIcon name="ellipsis" size="sm" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuPortal>
              <DropdownMenuContent
                class="prks-workspace-menu work-person-menu"
                side="bottom"
                align="end"
                :side-offset="4"
                :collision-padding="8"
                loop
                @close-auto-focus="onCloseAutoFocus($event, person)"
              >
                <DropdownMenuLabel class="prks-workspace-menu__heading">{{ t('work.panel.role') }}</DropdownMenuLabel>
                <DropdownMenuRadioGroup :model-value="group.role">
                  <DropdownMenuRadioItem
                    v-for="role in LINK_ROLES"
                    :key="role"
                    as="button"
                    type="button"
                    class="prks-workspace-menu__item"
                    :value="role"
                    :disabled="role !== group.role && linked(person, role)"
                    :data-role="role"
                    @select="changeRole(person, role)"
                  >
                    <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon v-if="linked(person, role)" name="check" size="sm" /></span>
                    <span class="prks-workspace-menu__label">{{ roleLabel(role) }}</span>
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator class="work-person-menu__line" />
                <DropdownMenuItem as="button" type="button" class="prks-workspace-menu__item" data-person-action="credit" @select="editCredit(person)">
                  <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon name="pencil" size="sm" /></span>
                  <span class="prks-workspace-menu__label">{{ t('work.panel.editCredit') }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem as="button" type="button" class="prks-workspace-menu__item work-person-menu__unlink" data-person-action="unlink" @select="unlink(person)">
                  <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon name="unlink" size="sm" /></span>
                  <span class="prks-workspace-menu__label">{{ t('work.panel.unlinkPerson') }}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenuRoot>
        </span>
      </div>
    </div>
  </div>
</template>

<style>
.work-person-menu {
  max-height: min(30rem, calc(100dvh - 16px));
}
.work-person-menu__line {
  height: 1px;
  margin: var(--space-xs) 0;
  background: var(--border);
}
.work-person-menu .prks-workspace-menu__item[data-disabled] {
  color: var(--text-tertiary);
  cursor: default;
}
.work-person-menu__unlink,
.work-person-menu__unlink .prks-workspace-menu__icon {
  color: var(--text-danger);
}
@media (any-pointer: coarse) {
  .work-person-menu .prks-workspace-menu__item {
    min-height: 44px;
  }
}
</style>
