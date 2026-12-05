/**
 * Edit Profile Using Template (#1036).
 *
 * The template is the open person's profile fields as strict JSON: exact
 * keys, string values only. Applying it opens that person's profile editor
 * and fills its fields; nothing is saved until the editor's own Save, so
 * this dialog performs no durable write of its own.
 */
import { formatters, t } from '../../../i18n'

/** Template keys in order, with the profile editor field each one fills. */
export const PERSON_TEMPLATE_FIELDS = [
  { key: 'first_name', id: 'pd-first-name' },
  { key: 'last_name', id: 'pd-last-name' },
  { key: 'aliases', id: 'pd-aliases' },
  { key: 'about', id: 'pd-about' },
  { key: 'birth_date', id: 'pd-birth-date' },
  { key: 'death_date', id: 'pd-death-date' },
  { key: 'image_url', id: 'pd-image-url' },
  { key: 'link_wikipedia', id: 'pd-link-wikipedia' },
  { key: 'link_stanford_encyclopedia', id: 'pd-link-stanford' },
  { key: 'link_iep', id: 'pd-link-iep' },
  { key: 'links_other', id: 'pd-links-other' },
] as const

export type PersonTemplateKey = (typeof PERSON_TEMPLATE_FIELDS)[number]['key']
export type PersonTemplateValues = Record<PersonTemplateKey, string>

/** The field guide rules. Text between backticks is a key or literal value, shown as code. */
export function personTemplateRules(): string[] {
  return [
    t('createForms.template.rule.names'),
    t('createForms.template.rule.about'),
    t('createForms.template.rule.dates'),
    t('createForms.template.rule.image'),
    t('createForms.template.rule.links'),
    t('createForms.template.rule.linksOther'),
    t('createForms.template.rule.empty'),
    t('createForms.template.rule.aliases'),
    t('createForms.template.rule.keys'),
    t('createForms.template.rule.strings'),
  ]
}

/** The field guide as plain text, for the copy buttons. */
export function personTemplateHelpText(): string {
  const rules = personTemplateRules().map((rule) => `- ${rule.replace(/`/g, '')}`)
  return [t('createForms.template.guideIntro'), '', ...rules].join('\n')
}

export type PersonTemplateParse =
  | { ok: true; values: PersonTemplateValues }
  | { ok: false; error: string }

/** The template for a person record. Dates use the profile editor's display format. */
export function templateFromPerson(
  person: Partial<Record<PersonTemplateKey, unknown>> | null | undefined,
  displayDate: (value: string) => string = (value) => value,
): PersonTemplateValues {
  const p = person || {}
  const text = (key: PersonTemplateKey) => String(p[key] ?? '')
  const out = {} as PersonTemplateValues
  for (const { key } of PERSON_TEMPLATE_FIELDS) out[key] = text(key)
  out.birth_date = String(displayDate(out.birth_date) ?? '')
  out.death_date = String(displayDate(out.death_date) ?? '')
  return out
}

export function formatPersonTemplate(values: PersonTemplateValues): string {
  return JSON.stringify(values, null, 2)
}

/** Strict parse: a JSON object with exactly the template keys, all strings. */
export function parsePersonTemplate(raw: string): PersonTemplateParse {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: t('createForms.template.invalidJson') }
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    return { ok: false, error: t('createForms.template.notObject') }
  }
  const record = parsed as Record<string, unknown>
  const allowed = new Set<string>(PERSON_TEMPLATE_FIELDS.map((f) => f.key))
  const unknown = Object.keys(record).filter((k) => !allowed.has(k))
  if (unknown.length) return { ok: false, error: t('createForms.template.unknownFields', { fields: formatters().list(unknown, 'unit') }) }
  const missing = PERSON_TEMPLATE_FIELDS.map((f) => f.key).filter(
    (k) => !Object.prototype.hasOwnProperty.call(record, k),
  )
  if (missing.length) return { ok: false, error: t('createForms.template.missingFields', { fields: formatters().list(missing, 'unit') }) }
  const values = {} as PersonTemplateValues
  for (const { key } of PERSON_TEMPLATE_FIELDS) {
    const value = record[key]
    if (typeof value !== 'string') return { ok: false, error: t('createForms.template.notString', { field: key }) }
    values[key] = value
  }
  return { ok: true, values }
}

/**
 * Fills the profile editor's fields. Each field takes its value and an
 * input event, so the editor's own draft (v-model) records it. Nothing is
 * written when a field is missing.
 */
export function fillProfileEditor(
  values: PersonTemplateValues,
  root: Pick<Document, 'getElementById'> = document,
): { ok: true } | { ok: false; error: string } {
  const targets: Array<[HTMLInputElement | HTMLTextAreaElement, string]> = []
  for (const { key, id } of PERSON_TEMPLATE_FIELDS) {
    const el = root.getElementById(id)
    if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement)) {
      return { ok: false, error: t('createForms.template.fieldMissing', { field: key }) }
    }
    targets.push([el, values[key]])
  }
  for (const [el, value] of targets) {
    el.value = value
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  return { ok: true }
}

/** Clipboard write with the hidden-textarea fallback the classic dialog used. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to the selection copy.
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.left = '-9999px'
  document.body.appendChild(ta)
  const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null
  ta.focus()
  ta.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  } finally {
    ta.remove()
    restore?.focus()
  }
  return ok
}
