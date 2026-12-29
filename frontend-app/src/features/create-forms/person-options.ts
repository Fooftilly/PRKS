import { newRequestId } from '../../api/request-id'
import { nameFilterKey, nameMatches } from '../name-filter'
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

/** The people whose name or other name is this one; accents do not count. */
export function peopleNamed<P extends PersonFields>(persons: readonly P[], name: string): P[] {
  const names = splitName(name)
  const keys = new Set([name, personLabel(names)].map(nameFilterKey))
  return persons.filter(person => [personLabel(person), ...String(person.aliases || '').split(',')]
    .some(own => own.trim() && keys.has(nameFilterKey(own))))
}

/** A new person for a name that no question is asked about. */
export function newPersonNamed(name: string): NewPerson {
  return { id: window.prksGenerateEntityId('P', newRequestId), ...splitName(name) }
}

/** "Research Group," is a family name alone, as a DOI lookup writes one of several words. "Čolić, Ana" and "Ana Čolić" name the same person. */
function splitName(typed: string): Pick<NewPerson, 'first_name' | 'last_name'> {
  const name = typed.trim().replace(/\s+/g, ' ')
  const [last, first, ...more] = name.split(',').map(part => part.trim())
  if (last && first && !more.length) return { first_name: first, last_name: last }
  if (last?.includes(' ') && first === '' && !more.length) return { first_name: '', last_name: last }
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
  return stillApplies() ? newPersonNamed(typed) : null
}

