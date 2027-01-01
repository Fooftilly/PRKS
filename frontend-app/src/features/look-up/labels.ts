import type { Dictionary, DictionaryEntry } from '../../api/dictionaries'
import { t, type PlainMessageKey } from '../../i18n'

const LANGUAGES: Record<Dictionary['language'], PlainMessageKey> = {
  en: 'dictionary.language.en',
  sh: 'dictionary.language.sh',
}

const KINDS: Record<DictionaryEntry['kind'], PlainMessageKey> = {
  noun: 'dictionary.kind.noun',
  verb: 'dictionary.kind.verb',
  adjective: 'dictionary.kind.adjective',
  adverb: 'dictionary.kind.adverb',
  name: 'dictionary.kind.name',
  pronoun: 'dictionary.kind.pronoun',
  preposition: 'dictionary.kind.preposition',
  conjunction: 'dictionary.kind.conjunction',
  determiner: 'dictionary.kind.determiner',
  article: 'dictionary.kind.article',
  numeral: 'dictionary.kind.numeral',
  interjection: 'dictionary.kind.interjection',
  particle: 'dictionary.kind.particle',
  phrase: 'dictionary.kind.phrase',
  proverb: 'dictionary.kind.proverb',
  prefix: 'dictionary.kind.prefix',
  suffix: 'dictionary.kind.suffix',
  other: 'dictionary.kind.other',
}

const FAILURES: Record<NonNullable<Dictionary['error']>, PlainMessageKey> = {
  unreachable: 'dictionary.settings.failed.unreachable',
  broken: 'dictionary.settings.failed.broken',
  storage: 'dictionary.settings.failed.storage',
  stopped: 'dictionary.settings.failed.stopped',
}

export const languageName = (language: Dictionary['language']): string => t(LANGUAGES[language])
export const kindName = (kind: DictionaryEntry['kind']): string => t(KINDS[kind])
export const failureText = (error: NonNullable<Dictionary['error']>): string => t(FAILURES[error])
