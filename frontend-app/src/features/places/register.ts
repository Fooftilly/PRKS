import { t } from '../../i18n'
import { followPlaceLink, sayPlaceGone, takePageOnOpen } from './open'
import { clock, parsePlace, placeFragment, placeLabel } from './place'

export function registerPlaces(target: Window): void {
  target.prksPlaceInLink = (text) => {
    const place = parsePlace(text)
    if (!place) return null
    return {
      fragment: placeFragment(place), kind: place.kind, label: placeLabel(place),
      ...(place.kind === 'page' ? { page: place.page } : { time: clock(place.from) }),
    }
  }
  target.prksFollowPlaceLink = followPlaceLink
  target.prksTakePageOnOpen = takePageOnOpen
  target.prksSayPdfShorter = (page, count) => { sayPlaceGone({ kind: 'page', page }, t('places.shortPdf', { count })) }
}
