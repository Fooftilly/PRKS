import { newRequestId } from '../../api/request-id'
import { nameMatches } from '../name-filter'
import { rankWithSimilar } from './new-file/rank-options'
import { splitName } from './person-name'

/** A person row as the shared People catalogue holds it. */
export interface PersonFields {
  id: string | number
  first_name?: string
  last_name?: string
  aliases?: string
}

/** A person typed into a form. The form's own save creates them, together with what credits them. */
export interface NewPerson {
  id: string
  first_name: string
  last_name: string
}

export interface PersonOption<P extends PersonFields = PersonFields> {
  key: string
  person: P
  label: string
  subtitle: string
  /** Not the name typed, but close to it. */
  similar: boolean
}

interface PersonPickerWindow {
  personMatchesComboboxQuery?: (person: PersonFields, query: string) => boolean
  formatPersonComboboxSubtitle?: (person: PersonFields) => string
}

export function personLabel(person: Omit<PersonFields, 'id'>): string {
  return `${person.first_name || ''} ${person.last_name || ''}`.trim()
}

/** The people a typed name can mean. Enter takes the first. */
export function personOptions<P extends PersonFields>(persons: readonly P[], typed: string): PersonOption<P>[] {
  const w = window as unknown as PersonPickerWindow
  const query = typed.trim()
  const matches = persons.filter(person => w.personMatchesComboboxQuery
    ? w.personMatchesComboboxQuery(person, query)
    : nameMatches(personLabel(person), query))
  return rankWithSimilar(persons, matches, query, personLabel, person => String(person.aliases || '').split(','))
    .map(({ item: person, similar }) => ({
      key: String(person.id),
      person,
      label: personLabel(person),
      subtitle: w.formatPersonComboboxSubtitle?.(person) ?? '',
      similar,
    }))
}

export function newEntityId(prefix: string): string {
  return window.prksGenerateEntityId(prefix, newRequestId)
}

/**
 * The person a typed name describes, for the form to keep until it is saved.
 * Null when the user takes the name back, or the form moved on meanwhile.
 */
export async function newPersonFor(typed: string, stillApplies: () => boolean): Promise<NewPerson | null> {
  const names = splitName(typed)
  const confirm = window.prksConfirmCreateAnotherPerson
  if (confirm && !await confirm(personLabel(names), stillApplies)) return null
  return stillApplies() ? { id: newEntityId('P'), ...names } : null
}

