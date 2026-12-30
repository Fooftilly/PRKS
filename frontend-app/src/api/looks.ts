import type { ProjectSummary } from './generated/openapi'

export type LookColor = Exclude<ProjectSummary['color'], ''>
export type LookSymbol = Exclude<ProjectSummary['symbol'], ''>

export const LOOK_COLORS = [
  'violet', 'green', 'orange', 'slate', 'crimson', 'blue', 'olive', 'purple',
] as const satisfies readonly LookColor[]

export const LOOK_SYMBOLS = [
  'archive', 'atom', 'book-open', 'brain', 'calculator', 'camera', 'code', 'coins', 'dna', 'feather',
  'flask-conical', 'globe', 'graduation-cap', 'heart', 'landmark', 'leaf', 'lightbulb', 'map',
  'message-square', 'mic', 'microscope', 'music', 'pen-line', 'scale',
] as const satisfies readonly LookSymbol[]
