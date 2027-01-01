import type { PrksRouteParamsByName } from '../../routing/route-model'
import type { PrksRouteInstanceBase } from '../../route-surface/route-instance'

export interface NotesIndexRouteInstance extends PrksRouteInstanceBase {
  readonly name: 'notes'
  readonly params: Record<string, never>
}

export interface NoteDetailRouteInstance extends PrksRouteInstanceBase {
  readonly name: 'note-detail'
  readonly params: PrksRouteParamsByName['note-detail']
}
