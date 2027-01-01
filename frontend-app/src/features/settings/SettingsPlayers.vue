<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import { allowPlayerSite, checkPlayerSite, removePlayerSite, switchPlayerSite, testPlayer, type PlayerSites } from '../../api/player-sites'
import type { PlayerSiteCheck } from '../../api/generated/openapi'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { VIDEO_PROVIDERS, videoKeepsDocType, videoPlayerHost, videoSiteName } from '../../domain/video-sites'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { playerSites, readPlayerSites, takePlayerSites } from '../player-sites/sites'
import { allowEveryPlayer, everyPlayerAllowed } from '../work/allowed-players'
import { VIDEO_IFRAME_ALLOW, VIDEO_IFRAME_REFERRER_POLICY } from '../work/video-embed'
import { settingsActiveCategory, settingsOpenCount } from './navigation'
import { onSettingsClosed } from './onSettingsClosed'
import SettingsSwitch from './SettingsSwitch.vue'

const props = defineProps<{ owns: boolean }>()

interface Row {
  readonly id: string
  readonly name: string
  readonly detail: string
  readonly on: boolean
  readonly added: boolean
}

const rows = computed<Row[]>(() => {
  const sites = playerSites.value
  if (!sites) return []
  return [
    ...VIDEO_PROVIDERS.map((id) => {
      const host = videoPlayerHost(id)
      return {
        id, name: videoSiteName(id), on: !sites.off.includes(id), added: false,
        detail: videoKeepsDocType(id) ? t('settings.players.alsoSound', { host }) : host,
      }
    }),
    ...sites.added.map((site) => ({
      id: site.id, name: site.host, on: site.enabled, added: true,
      detail: site.peertube ? t('settings.players.peertube')
        : site.playerHost.replace(/^www\./, '') === site.host ? t('settings.players.added')
          : t('settings.players.playerFrom', { host: site.playerHost }),
    })),
  ]
})

const root = ref<HTMLElement | null>(null)
const unread = shallowRef<LiveText>(NO_TEXT)
const failure = shallowRef<LiveText>(NO_TEXT)
const working = ref('')

async function read(): Promise<void> {
  try {
    await readPlayerSites()
    unread.value = NO_TEXT
  } catch {
    unread.value = () => t('settings.players.loadFailed')
  }
}
watch([settingsActiveCategory, settingsOpenCount], ([category]) => { if (category === 'players') void read() }, { immediate: true })

const REFUSALS: Readonly<Record<string, LiveText>> = {
  PLAYER_SITE_ADDRESS: () => t('settings.players.refused.address'),
  PLAYER_SITE_KNOWN: () => t('settings.players.refused.known'),
  PLAYER_SITE_UNREACHABLE: () => t('settings.players.refused.silent'),
  PLAYER_SITE_NO_PLAYER: () => t('settings.players.refused.noPlayer'),
  PLAYER_SITE_SHORT_LINK: () => t('settings.players.refused.shortLink'),
  PLAYER_SITE_FORBIDS: () => t('settings.players.refused.forbids'),
  PLAYER_SITE_CHANGED: () => t('settings.players.refused.changed'),
  PLAYER_SITE_LIMIT: () => t('settings.players.refused.limit'),
}
const codeOf = (caught: unknown): string => (caught instanceof PrksApiError ? caught.code ?? '' : '')
const reason = (caught: unknown): LiveText =>
  REFUSALS[codeOf(caught)] ?? requestFailureText(caught, () => t('settings.players.unreachable'))

async function change(id: string, send: () => Promise<PlayerSites>): Promise<boolean> {
  if (working.value) return false
  working.value = id
  failure.value = NO_TEXT
  try {
    takePlayerSites(await send())
    return true
  } catch (caught) {
    failure.value = reason(caught)
    return false
  } finally {
    working.value = ''
  }
}

const flip = (row: Row): Promise<boolean> => change(row.id, () => switchPlayerSite(row.id, !row.on))

async function remove(row: Row): Promise<void> {
  if (!await window.prksConfirmDestructive?.({
    title: t('settings.players.removeTitle'),
    message: t('settings.players.removeMessage', { site: row.name }),
    confirmLabel: t('settings.players.removeConfirm'),
  })) return
  const gone = await change(row.id, async () => {
    await removePlayerSite(row.id).catch((caught: unknown) => {
      // Somebody else removed it: what this wanted.
      if (!(caught instanceof PrksApiError && caught.status === 404)) throw caught
    })
    const sites = playerSites.value!
    return { ...sites, added: sites.added.filter(({ id }) => id !== row.id) }
  })
  if (!gone) return
  await nextTick()
  addressInput.value?.focus()
}

const addressInput = ref<HTMLInputElement | null>(null)
const address = ref('')
const inPrivate = ref(false)
const ownNetwork = ref(false)
const checked = shallowRef<PlayerSiteCheck | null>(null)
const refusal = shallowRef<LiveText>(NO_TEXT)
const status = shallowRef<LiveText>(NO_TEXT)
const asking = ref(false)
let question: AbortController | null = null

function forget(): void {
  question?.abort()
  question = null
  asking.value = false
  checked.value = null
  refusal.value = status.value = NO_TEXT
}

function typed(): void {
  forget()
  inPrivate.value = ownNetwork.value = false
}

async function check(): Promise<void> {
  if (asking.value) return
  forget()
  const url = address.value.trim()
  if (!url) {
    refusal.value = () => t('settings.players.refused.address')
    addressInput.value?.focus()
    return
  }
  const mine = question = new AbortController()
  asking.value = true
  status.value = () => t('settings.players.checking')
  try {
    const found = await checkPlayerSite(/^[a-z]+:/i.test(url) ? url : `https://${url}`, ownNetwork.value, mine.signal)
    if (question !== mine) return
    checked.value = found
    status.value = NO_TEXT
    await nextTick()
    root.value?.querySelector<HTMLElement>('[data-prks-player-test]')?.focus()
  } catch (caught) {
    if (question !== mine) return
    status.value = NO_TEXT
    if (codeOf(caught) === 'PLAYER_SITE_PRIVATE') {
      refusal.value = ownNetwork.value ? () => t('settings.players.refused.privateElsewhere') : () => t('settings.players.refused.private')
      inPrivate.value = true
    } else refusal.value = reason(caught)
  } finally {
    if (question === mine) asking.value = false
  }
}

async function allow(): Promise<void> {
  const site = checked.value
  if (!site) return
  const url = address.value.trim()
  const done = await change('add', () => allowPlayerSite(/^[a-z]+:/i.test(url) ? url : `https://${url}`, ownNetwork.value, site.player_host))
  // The form is for another address by now, or Settings is closed. The list has the site all the same.
  const here = checked.value === site
  if (!done) {
    if (here) refusal.value = failure.value
    failure.value = NO_TEXT
    return
  }
  if (!here) return
  address.value = ''
  typed()
  status.value = () => t('settings.players.allowed', { host: site.host })
  await nextTick()
  addressInput.value?.focus()
}

function cancel(): void {
  forget()
  addressInput.value?.focus()
}

// The panel stays in the page when Settings closes: a player must not go on there.
onSettingsClosed(() => {
  address.value = ''
  typed()
  failure.value = NO_TEXT
})
watch(settingsActiveCategory, (category) => { if (category !== 'players') forget() })

const askFirst = computed(() => !everyPlayerAllowed())
</script>

<template>
  <div ref="root" class="prks-players">
    <h4 class="prks-settings-panel__title">{{ t('settings.players.title') }} <span class="prks-settings-scope">{{ t('settings.scope.libraryWide') }}</span></h4>
    <p class="prks-settings-hint">{{ t('settings.players.hint') }}</p>
    <div v-if="unread()" class="prks-export-actions">
      <PrksInlineMessage tone="error" status>{{ unread() }}</PrksInlineMessage>
      <PrksButton icon="refresh-cw" @click="read">{{ t('common.action.retry') }}</PrksButton>
    </div>
    <ul v-if="rows.length" class="prks-players__list" role="list">
      <li v-for="row in rows" :key="row.id" class="prks-players__row" :data-prks-player-site="row.id">
        <SettingsSwitch
          v-if="props.owns" :on="row.on" :label="row.name" :labelled-by="`prks-player-${row.id}`" :described-by="`prks-player-${row.id}-hint`"
          :aria-busy="working === row.id || undefined" @click="flip(row)"
        >{{ row.detail }}</SettingsSwitch>
        <p v-else class="prks-players__fixed">
          <span><span class="prks-players__name">{{ row.name }}</span> <span class="prks-settings-hint">{{ row.detail }}</span></span>
          <span class="prks-settings-hint">{{ t(row.on ? 'settings.players.stateOn' : 'settings.players.stateOff') }}</span>
        </p>
        <span v-if="props.owns && rows.some(({ added }) => added)" class="prks-players__remove">
          <PrksButton
            v-if="row.added" size="sm" variant="quiet-danger" icon="x" :disabled="working !== ''"
            :compact-label="t('settings.players.remove', { site: row.name })" @click="remove(row)"
          />
        </span>
      </li>
    </ul>
    <PrksInlineMessage v-if="failure()" tone="error" status>{{ failure() }}</PrksInlineMessage>
    <p v-if="!props.owns" class="prks-settings-hint">{{ t('settings.scope.ownerChanges') }}</p>

    <section v-else class="prks-settings-section" aria-labelledby="prks-settings-player-add-heading">
      <PrksSectionHeader id="prks-settings-player-add-heading">{{ t('settings.players.add') }}</PrksSectionHeader>
      <form class="prks-players__add" novalidate @submit.prevent="check">
        <label for="prks-player-address" class="prks-setting-row__label">{{ t('settings.players.address') }}</label>
        <div class="prks-players__line">
          <input
            id="prks-player-address" ref="addressInput" v-model="address" type="url" inputmode="url" class="prks-settings-text-input" maxlength="2048"
            autocomplete="off" translate="no" :placeholder="t('settings.players.addressPlaceholder')"
            aria-describedby="prks-player-address-hint prks-player-refusal" :aria-invalid="refusal() ? 'true' : undefined" @input="typed"
          >
          <PrksButton type="submit" :variant="checked ? 'secondary' : 'primary'" :busy="asking" :busy-label="t('settings.players.checking')">{{ t('settings.players.check') }}</PrksButton>
        </div>
        <p id="prks-player-address-hint" class="prks-settings-hint">{{ t('settings.players.addHint') }}</p>
        <p id="prks-player-refusal" class="prks-players__refusal" role="alert">{{ refusal() }}</p>
        <label v-if="inPrivate" class="prks-field__check">
          <input v-model="ownNetwork" type="checkbox" data-prks-own-network>
          <span>{{ t('settings.players.ownNetwork') }}</span>
        </label>
      </form>
      <div v-if="checked" class="prks-players__test" tabindex="-1" data-prks-player-test role="group" :aria-label="t('settings.players.testFrame')">
        <p>{{ t('settings.players.test', { host: checked.host, playerHost: checked.player_host }) }}</p>
        <iframe
          :src="testPlayer(checked.player)" :title="t('settings.players.testFrame')" :allow="VIDEO_IFRAME_ALLOW"
          :referrerpolicy="VIDEO_IFRAME_REFERRER_POLICY" allowfullscreen
        ></iframe>
        <div class="prks-players__actions">
          <PrksButton variant="primary" :busy="working === 'add'" data-prks-player-allow @click="allow">{{ t('settings.players.allow', { host: checked.host }) }}</PrksButton>
          <PrksButton @click="cancel">{{ t('settings.players.cancel') }}</PrksButton>
        </div>
      </div>
      <p class="prks-settings-hint" role="status">{{ status() }}</p>
    </section>

    <section class="prks-settings-section" :aria-label="t('settings.scope.thisDevice')">
      <SettingsSwitch
        id="prks-setting-player-after-play" :on="askFirst" :label="t('settings.players.afterPlay')" labelled-by="prks-lbl-player-after-play"
        described-by="prks-hint-player-after-play" @click="allowEveryPlayer(askFirst)"
      >{{ t('settings.scope.thisDevice') }}. {{ t('settings.players.afterPlayHint') }}</SettingsSwitch>
    </section>
  </div>
</template>

<style scoped>
.prks-players { container-type: inline-size; }
.prks-players__list { margin: var(--space-sm) 0; padding: 0; list-style: none; }
.prks-players__row {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  border-bottom: 1px solid var(--border);
}
.prks-players__remove {
  display: flex;
  flex: 0 0 2.75rem;
  justify-content: flex-end;
}
.prks-players__name { font-weight: var(--weight-semibold); }
.prks-players :deep(.prks-setting-row__label) { font-size: var(--text-md); font-weight: var(--weight-semibold); }
.prks-players__fixed {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
  min-height: 44px;
  margin: 0;
  overflow-wrap: anywhere;
}
.prks-players__add > .prks-setting-row__label { margin-bottom: var(--space-xs); font-size: var(--text-sm); font-weight: var(--weight-normal); }
.prks-players__line { display: flex; gap: var(--space-sm); }
.prks-players__line > input { flex: 1; min-width: 0; margin: 0; }
.prks-players__line > .prks-btn { flex: none; }
.prks-players__refusal { margin: var(--space-xs) 0 0; color: var(--text-danger); font-size: var(--text-sm); }
.prks-players__refusal:empty { display: none; }
.prks-players__test { display: grid; gap: var(--space-sm); margin-top: var(--space-md); }
.prks-players__test > p { margin: 0; }
.prks-players__test > iframe { width: 100%; aspect-ratio: 16 / 9; border: 0; background: #000; }
.prks-players__actions { display: flex; flex-wrap: wrap; gap: var(--space-sm); }
@container (max-width: 420px) {
  .prks-players__line { flex-direction: column; }
}
</style>
