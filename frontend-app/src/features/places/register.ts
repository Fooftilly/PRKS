import { t } from '../../i18n'
import { followPlaceLink, movePlaceToMergedFile, sayPlaceGone, takePageOnOpen } from './open'
import { parsePlace, placeFragment, placeLabel } from './place'

export function registerPlaces(target: Window): void {
  target.prksPlaceInLink = (text) => {
    const place = parsePlace(text)
    if (!place) return null
    return {
      fragment: placeFragment(place), kind: place.kind === 'page' && place.region ? 'region' : place.kind, label: placeLabel(place),
      ...(place.kind === 'page' ? { page: place.page } : place.kind === 'time' ? { time: placeLabel(place) } : {}),
    }
  }
  target.prksFollowPlaceLink = followPlaceLink
  target.prksMovePlaceToMergedFile = movePlaceToMergedFile
  target.prksTakePageOnOpen = takePageOnOpen
  target.prksSayPdfShorter = (page, count) => { sayPlaceGone({ kind: 'page', page }, t('places.shortPdf', { count })) }
}
