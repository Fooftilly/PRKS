import { PrksApiError } from '../../api/http'
import { requestFailureText } from '../../api/failure-text'
import { LOOKUP_SERVICES, lookupMetadata, type LookupResult } from '../../api/metadata-lookup'
import { findAlikeWorks, type AlikeWork } from '../../api/works-alike'
import type { Identifier } from '../../domain/identifiers'
import { t, type LiveText } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'

export const kindLabel = (identifier: Identifier): string => (identifier.kind === 'doi' ? 'DOI' : 'ISBN')

/** The files of this Library that have the identifier. Only PRKS is asked. */
export async function filesWith(identifier: Identifier, signal?: AbortSignal): Promise<AlikeWork[]> {
  return (await findAlikeWorks({ [identifier.kind]: identifier.value }, signal)).filter(work => work.match === 'same')
}

export type Answer = { known: AlikeWork[] } | { found: LookupResult }

/** Looks the identifier up at its service, unless the Library has it already. */
export async function askFor(identifier: Identifier, signal?: AbortSignal): Promise<Answer> {
  const known = await filesWith(identifier, signal)
  if (known.length) return { known }
  return { found: await lookupMetadata(identifier.kind, identifier.value, signal) }
}

export function askFailure(error: unknown, identifier: Identifier): LiveText {
  const kind = kindLabel(identifier)
  const service = LOOKUP_SERVICES[identifier.kind].name
  if (error instanceof PrksApiError && error.code === 'LOOKUP_NOT_FOUND') return () => t('identifier.notFound', { service, kind })
  if (error instanceof PrksApiError && error.code === 'LOOKUP_UNAVAILABLE') return () => t('identifier.unavailable', { service })
  return requestFailureText(error, () => t('identifier.offline', { kind }))
}

/** "Thomas Nagel · 1974 · The Philosophical Review 83 (4), 435" */
export function foundFacts({ fields }: LookupResult): string {
  const people = (fields.author_text || '').split(';').map((name) => {
    const [last, first] = name.split(',').map(part => part.trim())
    return [first, last].filter(Boolean).join(' ')
  }).filter(Boolean).join(', ')
  const issue = [fields.volume, fields.issue && `(${fields.issue})`].filter(Boolean).join(' ')
  const place = [[fields.journal || fields.publisher, fields.journal && issue].filter(Boolean).join(' '), fields.journal && fields.pages]
    .filter(Boolean).join(', ')
  return joinFacts([people, fields.year || fields.published_date?.slice(0, 4) || '', place])
}
