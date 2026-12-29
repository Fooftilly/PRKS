/**
 * The own color and symbol of a folder or a Research Project (#2331). Both are
 * names that the server checks (`backend/domain/looks.py`); `''` is none. The
 * stylesheet owns what a color name looks like (`[data-prks-color]`).
 */
import { LOOK_COLORS, LOOK_SYMBOLS, type LookColor, type LookSymbol } from '../../api/looks'
import { t } from '../../i18n'

export interface Look {
  readonly color: LookColor | ''
  readonly symbol: LookSymbol | ''
}

const COLOR_LABELS: Record<LookColor, () => string> = {
  violet: () => t('tags.colors.violet'),
  green: () => t('tags.colors.green'),
  orange: () => t('tags.colors.orange'),
  slate: () => t('tags.colors.slate'),
  crimson: () => t('tags.colors.crimson'),
  blue: () => t('tags.colors.blue'),
  olive: () => t('tags.colors.olive'),
  purple: () => t('tags.colors.purple'),
}

const SYMBOL_LABELS: Record<LookSymbol, () => string> = {
  archive: () => t('looks.symbols.archive'),
  atom: () => t('looks.symbols.atom'),
  'book-open': () => t('looks.symbols.bookOpen'),
  brain: () => t('looks.symbols.brain'),
  calculator: () => t('looks.symbols.calculator'),
  camera: () => t('looks.symbols.camera'),
  code: () => t('looks.symbols.code'),
  coins: () => t('looks.symbols.coins'),
  dna: () => t('looks.symbols.dna'),
  feather: () => t('looks.symbols.feather'),
  'flask-conical': () => t('looks.symbols.flask'),
  globe: () => t('looks.symbols.globe'),
  'graduation-cap': () => t('looks.symbols.graduationCap'),
  heart: () => t('looks.symbols.heart'),
  landmark: () => t('looks.symbols.landmark'),
  leaf: () => t('looks.symbols.leaf'),
  lightbulb: () => t('looks.symbols.lightbulb'),
  map: () => t('looks.symbols.map'),
  'message-square': () => t('looks.symbols.message'),
  mic: () => t('looks.symbols.microphone'),
  microscope: () => t('looks.symbols.microscope'),
  music: () => t('looks.symbols.music'),
  'pen-line': () => t('looks.symbols.pen'),
  scale: () => t('looks.symbols.scale'),
}

export const COLOR_CHOICES = LOOK_COLORS.map((value) => ({ value, label: COLOR_LABELS[value] }))
/** The value is also the Lucide name of the icon. */
export const SYMBOL_CHOICES = LOOK_SYMBOLS.map((value) => ({ value, label: SYMBOL_LABELS[value] }))

const named = <T extends string>(names: readonly T[], value: unknown): T | '' => names.find((name) => name === value) ?? ''

export function lookOf(row: { readonly color?: unknown; readonly symbol?: unknown } | null | undefined): Look {
  return { color: named(LOOK_COLORS, row?.color), symbol: named(LOOK_SYMBOLS, row?.symbol) }
}

/** Only what the user chose: another window can have changed the other one. */
export function lookChanges(from: Look, to: Look): Partial<Look> {
  return {
    ...(from.color === to.color ? {} : { color: to.color }),
    ...(from.symbol === to.symbol ? {} : { symbol: to.symbol }),
  }
}
