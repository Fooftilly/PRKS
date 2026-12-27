import { newRequestId } from '../../api/request-id'
import { keyHas, nameFilterKey } from '../name-filter'
import { rankWithSimilar } from './new-file/rank-options'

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
    : keyHas(nameFilterKey(personLabel(person)), nameFilterKey(query)))
  return rankWithSimilar(persons, matches, query, personLabel, person => String(person.aliases || '').split(','))
    .map(({ item: person, similar }) => ({
      key: String(person.id),
      person,
      label: personLabel(person),
      subtitle: w.formatPersonComboboxSubtitle?.(person) ?? '',
      similar,
    }))
}

/** "Čolić, Ana" and "Ana Čolić" name the same person. */
function splitName(typed: string): Pick<NewPerson, 'first_name' | 'last_name'> {
  const name = typed.trim().replace(/\s+/g, ' ')
  const [last, first, ...more] = name.split(',').map(part => part.trim())
  if (last && first && !more.length) return { first_name: first, last_name: last }
  const space = name.indexOf(' ')
  return space < 0
    ? { first_name: name, last_name: '' }
    : { first_name: name.slice(0, space), last_name: name.slice(space + 1) }
}

/**
 * The person a typed name describes, for the form to keep until it is saved.
 * Null when the user takes the name back, or the form moved on meanwhile.
 */
export async function newPersonFor(typed: string, stillApplies: () => boolean): Promise<NewPerson | null> {
  const names = splitName(typed)
  const confirm = window.prksConfirmCreateAnotherPerson
  if (confirm && !await confirm(personLabel(names), stillApplies)) return null
  return stillApplies() ? { id: window.prksGenerateEntityId('P', newRequestId), ...names } : null
}

