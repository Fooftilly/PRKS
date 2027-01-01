import { formatters, t } from '../../i18n'
import { clock } from '../places/place'

/** Below this a part counts as silence. A bar is the fourth root of the power, so this is about 32 dB under the loudest. */
const QUIET = 40
const MOST_QUIET_PARTS = 5

export interface Span { readonly from: number; readonly to: number }

/** The twentieth part of the recording with the most sound in it. */
export function loudestPart(bars: readonly number[], length: number): Span | null {
  const width = Math.max(1, Math.round(bars.length / 20))
  let sum = 0
  let best = { sum: 0, from: 0 }
  bars.forEach((bar, index) => {
    sum += bar - (index >= width ? bars[index - width]! : 0)
    if (index >= width - 1 && sum > best.sum) best = { sum, from: index - width + 1 }
  })
  const seconds = length / bars.length
  return best.sum ? { from: best.from * seconds, to: (best.from + width) * seconds } : null
}

/** The longest quiet parts, in the order of the recording. */
export function quietParts(bars: readonly number[], length: number): Span[] {
  const seconds = length / bars.length
  const found: Span[] = []
  let start = -1
  for (let index = 0; index <= bars.length; index += 1) {
    const quiet = index < bars.length && bars[index]! < QUIET
    if (quiet && start < 0) start = index
    if (quiet || start < 0) continue
    found.push({ from: start * seconds, to: index * seconds })
    start = -1
  }
  return found.filter(({ from, to }) => to - from >= Math.max(5, length / 300))
    .sort((one, other) => (other.to - other.from) - (one.to - one.from))
    .slice(0, MOST_QUIET_PARTS)
    .sort((one, other) => one.from - other.from)
}

/** What the sound shape shows, in words. */
export function shapeText(bars: readonly number[], length: number): string {
  const span = ({ from, to }: Span) => t('sound.span', { from: clock(from), to: clock(Math.min(to, length)) })
  const loudest = loudestPart(bars, length)
  if (!loudest) return t('sound.allQuiet')
  const quiet = quietParts(bars, length)
  return [
    t('sound.loudest', { span: span(loudest) }),
    quiet.length ? t('sound.quiet', { spans: formatters().list(quiet.map(span)) }) : t('sound.noQuiet'),
  ].join(' ')
}
