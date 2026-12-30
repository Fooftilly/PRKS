<script setup lang="ts">
import { formatters, t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { roleLabel } from '../../domain/labels'
import { computed, inject, ref, useTemplateRef, watch } from 'vue'
import { newDomId } from '../../components/dom-id'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksButton from '../../components/PrksButton.vue'
import { matchingExcerpt } from '../../research-index/matchingExcerpt'
import { keyHas, keyIs, keyStarts, nameFilterKey, nameHasWords, nameMatches } from '../name-filter'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksListHeader from '../../components/PrksListHeader.vue'
import { PEOPLE_INDEX, peopleRoleLinks } from '../../app-shell/catalog'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PeopleLetters from './PeopleLetters.vue'
import { peopleIntentsKey } from './intents'
import type { PeopleIndexProjection } from './projection'
import type { PersonIndexItem } from './types'

const LETTERS_FROM = 50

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
const link = computed(() => peopleRoleLinks().find((item) => item.role === roleFilter.value) ?? PEOPLE_INDEX)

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
  return rows
})

const listName = (person: PersonIndexItem) => person.lastName.trim() || person.firstName

/** In the order of the names, where a sign before the first letter does not count. */
function byLetter(rows: typeof shown.value): typeof shown.value {
  const start = new Map(rows.map(({ person }) => [person, window.prksNameStart(listName(person))]))
  if (rows.every(({ person }) => start.get(person) === listName(person).trim())) return rows
  return [...rows].sort((a, b) => window.prksCompareNames(start.get(a.person), start.get(b.person)))
}

/** The rows under their letters. With a filter, rows that only match in another field come last. */
const sections = computed(() => {
  const byKey = new Map<string, typeof shown.value>()
  const elsewhere = shown.value.filter(row => row.rank > 2).sort((left, right) => left.rank - right.rank)
  for (const row of byLetter(shown.value.filter(({ rank }) => rank <= 2))) {
    const key = window.prksNameLetter(listName(row.person))
    const rows = byKey.get(key)
    if (rows) rows.push(row)
    else byKey.set(key, [row])
  }
  const out = [...byKey].map(([key, rows]) => ({ key, title: letterTitle(key), rows }))
  if (elsewhere.length) out.push({ key: '', title: t('people.index.otherMatches'), rows: elsewhere })
  return out
})

/** Every letter A to Z, and what else the list has. A filter leaves only the letters with results. */
const letters = computed(() => {
  if (rolePeople.value.length <= LETTERS_FROM) return []
  const present = sections.value.flatMap(({ key }) => key ? [key] : [])
  const all = window.prksNameLetters
  const keys = query.value.trim() ? present : [
    ...present.filter(key => key === '#'),
    ...all,
    ...present.filter(key => key !== '#' && !all.includes(key)),
  ]
  return keys.map(key => ({ key, title: letterTitle(key), present: present.includes(key) }))
})

const host = useTemplateRef<HTMLElement>('host')

function letterTitle(key: string): string {
  if (key === '#') return t('people.index.signs')
  if (key === 'Zzzz') return t('people.index.otherScripts')
  return key.length === 4 ? formatters().scriptName(key) : key
}

function jumpTo(key: string): void {
  const list = host.value
  const section = [...list?.querySelectorAll<HTMLElement>('[data-prks-letter]') ?? []]
    .find(element => element.dataset.prksLetter === key)
  if (!list || !section) return
  // The heading itself sticks to the top, so its own place says nothing.
  list.scrollTop += section.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientTop
  section.querySelector('h2')?.focus({ preventScroll: true })
}

function fullName(person: PersonIndexItem): string {
  return `${person.firstName} ${person.lastName}`.trim() || t('people.index.person')
}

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
      <PrksListHeader :link="PEOPLE_INDEX" />
      <PrksInlineMessage>{{ t('people.index.unknownRole') }}</PrksInlineMessage>
    </template>
    <div v-else class="prks-people-library">
      <PrksListHeader :link="link">
        <template v-if="rolePeople.length" #count>
          <PrksScopeLine :shown="shown.length" :total="rolePeople.length" :filter="query.trim()" />
        </template>
        <template v-if="rolePeople.length" #search>
          <PrksNameFilter
            v-model="query"
            input-id="prks-people-library-search"
            :placeholder="t('people.index.search')"
            :label="t('people.index.filter')"
            :maxlength="300"
            @submit="openMatch"
          />
        </template>
        <template #actions>
          <PrksButton
            icon="plus"
            id="prks-people-header-new"
            :compact-label="t('people.index.newPerson')"
            :variant="collectionEmpty ? 'secondary' : 'primary'"
            :data-prks-role="collectionEmpty ? undefined : 'person-create-control'"
            @click="onCreate"
          />
        </template>
      </PrksListHeader>
      <PeopleLetters v-if="letters.length" :letters="letters" @jump="jumpTo" />
      <div v-if="shown.length" ref="host" class="prks-people-library__scroll" data-prks-people-list-host>
        <section
          v-for="section in sections"
          :key="section.key"
          class="prks-people-list"
          :data-prks-letter="section.key"
          :aria-labelledby="`${listId}-letter-${section.key}`"
        >
          <h2 :id="`${listId}-letter-${section.key}`" class="prks-people-list__letter" tabindex="-1">{{ section.title }}</h2>
          <div role="list">
            <div
              v-for="{ person, alias, about, roles, excerpt } in section.rows"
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
                    <span class="prks-people-list__title">
                      <span class="prks-sr-only">{{ fullName(person) }}</span>
                      <span aria-hidden="true"><template v-if="person.lastName && person.firstName">{{ person.lastName }}<span class="prks-people-list__first-name">, {{ person.firstName }}</span></template><template v-else>{{ fullName(person) }}</template></span>
                    </span>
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
        </section>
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
