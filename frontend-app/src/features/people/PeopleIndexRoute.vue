<script setup lang="ts">
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { roleLabel } from '../../domain/labels'
import { computed, inject, ref, watch } from 'vue'
import { newDomId } from '../../components/dom-id'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksButton from '../../components/PrksButton.vue'
import { matchingExcerpt } from '../../research-index/matchingExcerpt'
import { keyHas, keyIs, keyStarts, nameFilterKey, nameHasWords, nameMatches } from '../name-filter'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { peopleIntentsKey } from './intents'
import { roleLabel as peopleRoleLabel, type PeopleIndexProjection } from './projection'
import type { PersonIndexItem } from './types'


const props = defineProps<{
  projection: PeopleIndexProjection
}>()

const intents = inject(peopleIntentsKey)
const listId = newDomId()
const query = ref('')

const unavailable = computed(() => props.projection.availability === 'unavailable')
const unknownRole = computed(() => props.projection.availability === 'unknown-role')
const roleFilter = computed(() => props.projection.roleFilter)
// Each role is a list of its own.
watch(roleFilter, () => { query.value = '' })
const title = computed(() => {
  const role = peopleRoleLabel(props.projection.roleFilter)
  return role ? t('people.index.titleRole', { role }) : t('people.index.title')
})

const rolePeople = computed(() => {
  const role = roleFilter.value
  if (!role) return props.projection.people
  return props.projection.people.filter((person) => person.roles.includes(role))
})

const shown = computed(() => {
  const q = nameFilterKey(query.value)
  const rows = rolePeople.value.flatMap(person => {
    const name = nameFilterKey(`${person.firstName} ${person.lastName}`)
    const alias = matchingAlias(person, q)
    const inBio = !!q && keyHas(nameFilterKey(person.about), q)
    const roles = visibleRoles(person)
    // Match both stored roles and their translated labels, including the active role.
    const named = nameMatches(name, q)
    if (q && !named && !alias && !inBio &&
        !person.roles.some(role => keyHas(nameFilterKey(role), q) || keyHas(nameFilterKey(roleLabel(role)), q)) &&
        !person.groups.some(group => keyHas(nameFilterKey(group.name), q))) return []

    const rank = !q || keyIs(name, q) ? 0 : keyStarts(name, q) ? 1 : named ? 2 : alias ? 3 : 4
    const excerpt = inBio && rank === 4 ? matchingExcerpt(person.about, query.value) : ''
    return [{ person, alias, roles, rank, about: excerpt || preview(person.about), excerpt }]
  })
  // Stable within each group. The underlying directory and role views stay in sync.
  return q ? rows.sort((left, right) => left.rank - right.rank) : rows
})

const collectionEmpty = computed(
  () => !unavailable.value && !unknownRole.value && props.projection.people.length === 0 && !roleFilter.value,
)
const roleEmpty = computed(
  () => !unavailable.value && !unknownRole.value && !!roleFilter.value && rolePeople.value.length === 0,
)
const searchMiss = computed(
  () => !collectionEmpty.value && !roleEmpty.value && !!query.value.trim() && shown.value.length === 0,
)

function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  if (oneLine.length <= 180) return oneLine
  return `${oneLine.slice(0, 179).trim()}…`
}

function visibleRoles(person: PersonIndexItem): string[] {
  const role = roleFilter.value
  return (role ? person.roles.filter((item) => item !== role) : person.roles).map(roleLabel)
}

function rowHref(id: string): string {
  return `#/people/${encodeURIComponent(id)}`
}

function groupHref(id: string): string {
  return `#/people/groups/${encodeURIComponent(id)}`
}

function matchingAlias(person: PersonIndexItem, q: string): string | undefined {
  const name = `${person.firstName} ${person.lastName}`
  if (!q || keyHas(nameFilterKey(name), q)) return
  const aliases = person.aliases.split(',').map(alias => alias.trim())
  return aliases.find(alias => keyHas(nameFilterKey(alias), q))
    ?? (nameHasWords(name, query.value) ? undefined : aliases.find(alias => nameHasWords(alias, query.value)))
}

function openMatch(): void {
  if (query.value.trim() && shown.value.length === 1) intents?.openPerson(shown.value[0].person.id)
}

function onCreate(): void {
  intents?.create()
}

function activateRouteLink(event: KeyboardEvent): void {
  const target = event.currentTarget
  if (target instanceof HTMLElement) target.click()
}

function openRow(event: MouseEvent, id: string): void {
  const target = event.target
  if (target instanceof Element && target.closest('a[href^="#/people/groups/"]')) return
  event.preventDefault()
  intents?.openPerson(id)
}
</script>

<template>
  <div data-prks-people-index-view>
    <PrksPageState v-if="unavailable" kind="offline" :reason="t('people.index.unavailable')" :page="t('routes.people.title')" />
    <template v-else-if="unknownRole">
      <div class="prks-page-header page-header">
        <h1 class="prks-page-title">{{ t('people.index.title') }}</h1>
      </div>
      <PrksInlineMessage>{{ t('people.index.unknownRole') }}</PrksInlineMessage>
    </template>
    <div v-else class="prks-people-library">
      <div class="prks-page-header page-header prks-directory-header prks-people-library__header">
        <div class="page-header__title-row">
          <h1 class="prks-page-title"><PrksIcon name="users" size="nav" />{{ title }}</h1>
          <PrksScopeLine v-if="rolePeople.length" :shown="shown.length" :total="rolePeople.length" :filter="query.trim()" />
        </div>
        <PrksButton
          icon="plus"
          id="prks-people-header-new"
          :compact-label="t('people.index.newPerson')"
          :variant="collectionEmpty ? 'secondary' : 'primary'"
          :data-prks-role="collectionEmpty ? undefined : 'person-create-control'"
          @click="onCreate"
        />
        <div v-if="rolePeople.length" class="prks-directory-header__tools">
          <PrksNameFilter
            v-model="query"
            input-id="prks-people-library-search"
            :placeholder="t('people.index.search')"
            :label="t('people.index.filter')"
            :maxlength="300"
            @submit="openMatch"
          />
        </div>
      </div>
      <div v-if="shown.length" class="prks-people-library__scroll" data-prks-people-list-host>
        <div class="prks-people-list" role="list">
          <div
            v-for="{ person, alias, about, roles, excerpt } in shown"
            :key="person.id"
            class="prks-people-list__row"
            role="listitem"
            :data-person-id="person.id"
          >
            <div class="prks-people-list__body">
              <a
                class="prks-people-list__link"
                role="link"
                tabindex="0"
                :href="rowHref(person.id)"
                :data-prks-route="rowHref(person.id)"
                data-prks-middleclick-nav="1"
                :aria-describedby="alias || about || person.groups.length || roles.length ? `${listId}-${person.id}` : undefined"
                @click="openRow($event, person.id)"
                @keydown.enter.prevent="activateRouteLink"
              >
                <PrksIcon class="prks-people-list__icon" name="user" size="sm" />
                <span class="prks-people-list__title-row">
                  <span class="prks-people-list__title">{{
                    `${person.firstName} ${person.lastName}`.trim() || t('people.index.person')
                  }}</span>
                  <span v-if="person.lifespan" class="prks-people-list__lifespan">{{ person.lifespan }}</span>
                </span>
              </a>
              <div v-if="alias || about || person.groups.length || roles.length" :id="`${listId}-${person.id}`" class="prks-people-list__details">
                <p v-if="alias" class="meta-row">{{ t('aliases.matchedAlias', { alias }) }}</p>
                <p v-if="about" class="meta-row" :class="{ 'person-card-about': !excerpt }">{{ about }}</p>
                <p
                  v-if="person.groups.length || roles.length"
                  class="meta-row prks-people-list__meta-line"
                >
                  <span v-if="person.groups.length" class="prks-people-list__groups">
                    <a
                      v-for="group in person.groups"
                      :key="group.id"
                      data-prks-role="person-group-link"
                      :href="groupHref(group.id)"
                    ><span class="tag">{{ group.name }}</span></a>
                  </span>
                  <span v-if="roles.length" class="prks-people-list__roles">{{
                    roles.join(' · ')
                  }}</span>
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div v-else class="prks-people-library__empty">
        <div v-if="collectionEmpty" class="prks-people-list__empty-state">
          <PrksInlineMessage class="prks-people-list__empty">{{ t('people.index.empty') }}</PrksInlineMessage>
          <PrksButton
            icon="plus"
            id="prks-people-empty-new"
            variant="primary"
            data-prks-role="person-create-control"
            @click="onCreate"
          >
            {{ t('people.index.newPerson') }}
          </PrksButton>
        </div>
        <PrksInlineMessage v-else-if="roleEmpty" class="prks-people-list__empty">
          <I18nText keypath="people.index.roleEmpty">
            <template #role><strong>{{ roleLabel(roleFilter) }}</strong></template>
            <template #file><strong>{{ t('work.panel.manageRelationships') }}</strong></template>
            <template #person><strong>{{ t('people.linkFile') }}</strong></template>
          </I18nText>
        </PrksInlineMessage>
        <PrksInlineMessage v-else-if="searchMiss" class="prks-people-list__empty">{{ t('people.index.noMatch') }}</PrksInlineMessage>
      </div>
    </div>
  </div>
</template>
