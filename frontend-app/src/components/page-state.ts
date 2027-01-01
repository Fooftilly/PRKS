import { t, type PlainMessageKey } from '../i18n'

const MISSING = {
  file: 'routes.state.gone.file',
  folder: 'routes.state.gone.folder',
  playlist: 'routes.state.gone.playlist',
  person: 'routes.state.gone.person',
  group: 'routes.state.gone.group',
  concept: 'routes.state.gone.concept',
  position: 'routes.state.gone.position',
  argument: 'routes.state.gone.argument',
  project: 'routes.state.gone.project',
  note: 'routes.state.gone.note',
  savedView: 'routes.state.gone.savedView',
  record: 'routes.state.gone.record',
} as const satisfies Record<string, PlainMessageKey>

export type MissingRecord = keyof typeof MISSING

export function missingRecordText(record: MissingRecord): string {
  return t(MISSING[record])
}
