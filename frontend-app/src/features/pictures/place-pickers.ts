import { readMapPlaces, type PictureRegion, type PlaceLink } from '../../api/pictures'
import { requestFailureText } from '../../api/failure-text'
import { t } from '../../i18n'
import { itemKey, loadPickerCatalogs, pickRecord, projectPickerItems, type PickerItem } from '../projects/picker'
import { ProjectCatalogUnavailable, projectRecords } from '../projects/records'

type Item = Pick<PickerItem, 'id' | 'label' | 'kind' | 'detail' | 'haystack'> & { readonly pickType: string }

async function projects(): Promise<Item[]> {
  const rows = await projectRecords().list().catch((error: unknown) => {
    if (error instanceof ProjectCatalogUnavailable) return error.known
    throw error
  })
  return rows.map(({ id, title }) => ({ id, label: title, kind: t('pictures.place.project'), detail: '', pickType: 'project', haystack: `${title} ${id}` }))
}

const TARGETS: readonly string[] = ['work', 'person', 'concept'] satisfies PlaceLink['kind'][]

/** Asks for a record that the place leads to. Null when the user takes none, or left the map while the records came. */
export async function pickPlaceTarget(region: PictureRegion, mapId: string, isOpen: () => boolean): Promise<Pick<PlaceLink, 'kind' | 'id'> | null> {
  const [catalogs, own] = await Promise.all([loadPickerCatalogs(), projects()])
  if (!isOpen()) return null
  const held = new Set([`work:${mapId}`, ...region.links.map(({ kind, id }) => `${kind}:${id}`)])
  const items: Item[] = [...projectPickerItems(catalogs, { questions: [] }, null).filter(({ pickType }) => TARGETS.includes(pickType)), ...own]
  const picked = await pickRecord(t('pictures.place.linkTitle', { name: region.name }), items.filter((item) => !held.has(itemKey(item as PickerItem))))
  return picked && { kind: picked.pickType as PlaceLink['kind'], id: picked.id }
}

/** Asks which place is the same one: its region, or null. The places with the same name come first. */
export async function pickSamePlace(region: PictureRegion, onPage: readonly PictureRegion[], isOpen: () => boolean): Promise<string | null> {
  const held = new Set([...onPage.map(({ id }) => id), ...region.same.map((one) => one.region_id)])
  let places
  try {
    places = (await readMapPlaces()).filter((one) => !held.has(one.region_id))
  } catch (error) {
    if (!isOpen()) return null
    await window.prksAlertMessage?.(requestFailureText(error, () => t('pictures.place.notRead'))(), t('pictures.place.same'))
    return null
  }
  if (!isOpen()) return null
  if (!places.length) {
    await window.prksAlertMessage?.(t('pictures.place.noOther'), t('pictures.place.same'))
    return null
  }
  const named = (name: string) => name.toLocaleLowerCase() === region.name.toLocaleLowerCase()
  const items = [...places.filter(({ name }) => named(name)), ...places.filter(({ name }) => !named(name))].map((one): Item => ({
    id: one.region_id, label: one.name, kind: t('pictures.place.where', { map: one.title, page: one.page, number: one.number }), detail: one.comment, pickType: 'place', haystack: `${one.name} ${one.title} ${one.comment}`,
  }))
  return (await pickRecord(t('pictures.place.sameTitle', { name: region.name }), items))?.id ?? null
}
