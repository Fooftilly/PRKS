import type { ImportEntry } from '../../api/works-import'
import { t } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'
import { sameSpelling } from '../name-filter'

/** How many tags an import of all `entries` adds to the Library. */
export function newTagCount(entries: readonly ImportEntry[]): number {
  return new Set(entries.flatMap(entry => entry.tags.filter(tag => !tag.tag_id).map(tag => tag.name))).size
}

/** The tags of an entry: a new one names a similar tag, and a tag with another spelling than the keyword says for which one it stands. */
export function tagLine(entry: ImportEntry): string {
  const tags = entry.tags.map(({ name, keyword, similar }) => {
    if (!sameSpelling(name, keyword)) return t('processing.citation.tagFor', { name, keyword })
    return similar ? t('processing.citation.tagNew', { name, similar }) : name
  })
  return tags.length ? t('processing.citation.tags', { tags: tags.join(', ') }) : ''
}

/** Who gets linked, and who stays text for which reason. */
export function peopleLine(entry: ImportEntry): string {
  const links: string[] = []
  const texts: string[] = []
  for (const { name, standing, person } of entry.authors) {
    if (standing === 'known') links.push(person || name)
    else if (standing === 'several') texts.push(t('processing.citation.several', { name }))
    else if (standing === 'similar') texts.push(t('processing.citation.similar', { name, person: person ?? '' }))
    else texts.push(t('processing.citation.notInPeople', { name }))
  }
  return joinFacts([
    links.length ? t('processing.citation.links', { names: links.join(', ') }) : '',
    texts.length ? t('processing.citation.staysText', { names: texts.join(', ') }) : '',
  ])
}
