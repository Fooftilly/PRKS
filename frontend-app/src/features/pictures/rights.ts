import { t } from '../../i18n'

const COMMONS = 'CC'

/** A short name for the terms at an address of Creative Commons or RightsStatements.org, or '' for other terms. */
export function rightsName(address: string): string {
  const [, group, name = '', version = ''] = /^https?:\/\/(?:www\.)?creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)\/([\d.]*)/i.exec(address) ?? []
  if (group === 'licenses') return [COMMONS, name.toUpperCase(), version].filter(Boolean).join(' ')
  if (group) return name === 'zero' ? `${COMMONS}0` : t('pictures.library.publicDomain')
  const [, statement = ''] = /^https?:\/\/(?:www\.)?rightsstatements\.org\/(?:vocab|page)\/([a-z]+)/i.exec(address) ?? []
  if (/^InC$/i.test(statement)) return t('pictures.library.inCopyright')
  return /^(?:NoC|NKC)$/i.test(statement) ? t('pictures.library.noCopyright') : ''
}
