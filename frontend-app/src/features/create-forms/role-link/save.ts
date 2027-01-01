/**
 * Create Link in the Link Person to Work dialog (#1036).
 *
 * The classic `prksLinkPersonFromRoleModal` keeps the opener checks and the
 * durable write, the same path the Work panel's Link button takes. This
 * module owns what the dialog does with the outcome: which message to show,
 * and closing only while this opening may still settle UI.
 */
import { t } from '../../../i18n'
import type { NewPerson } from '../person-options'

/** Work role types a link may take. Mentioned is a Work role, not a People role. */
export const LINK_ROLES = [
  'Author',
  'Editor',
  'Reviewer',
  'Mentioned',
  'Translator',
  'Introduction',
  'Foreword',
  'Afterword',
  'Interviewee',
  'Interviewer',
  'Recipient',
] as const

export interface RoleLinkInput {
  person_id: string
  work_id: string
  role_type: string
  credit_name: string
  /** Created together with the link. */
  new_person?: NewPerson | null
}

export interface RoleLinkResult {
  code: string
  maySettle?: () => boolean
  settle?: () => void
}

export interface RoleLinkSaveDeps {
  link: (input: RoleLinkInput) => Promise<RoleLinkResult>
  duplicateAlert: (roleType: string) => Promise<void>
  failureAlert: (message: string) => Promise<void>
  close: () => void
  /** Whether the opening that started this Create Link is still the form's.
   * Stands in for `maySettle` when the result does not carry one, such as a
   * link that threw before reaching the opener checks. */
  current: () => boolean
}

export type RoleLinkOutcome = 'invalid' | 'stale' | 'duplicate' | 'saved' | 'failed'

export function roleLinkFailureMessage(code: string): string {
  switch (code) {
    case 'unavailable':
      return t('createForms.roleLink.failure.unavailable')
    case 'too-long':
      return t('createForms.roleLink.failure.tooLong')
    case 'busy':
      return t('createForms.roleLink.failure.busy')
    case 'dependency-failed':
      return t('createForms.roleLink.failure.dependencyFailed')
    default:
      return t('createForms.roleLink.failure.other')
  }
}

/** Whether a Create Link has both ends picked. The form shows the message. */
export function roleLinkInputReady(input: RoleLinkInput): boolean {
  return !!input.person_id.trim() && !!input.work_id.trim()
}

export async function submitRoleLink(input: RoleLinkInput, deps: RoleLinkSaveDeps): Promise<RoleLinkOutcome> {
  if (!roleLinkInputReady(input)) return 'invalid'
  let result: RoleLinkResult
  try {
    result = await deps.link(input)
  } catch {
    result = { code: 'failed' }
  }
  const maySettle = () =>
    typeof result.maySettle === 'function' ? result.maySettle() === true : deps.current() === true
  if (result.code === 'stale') return 'stale'
  if (result.code === 'duplicate') {
    if (maySettle()) await deps.duplicateAlert(input.role_type)
    return 'duplicate'
  }
  if (result.code === 'saved') {
    // A completion that outlives its opener must not close a newer dialog
    // or switch the pane that is focused now.
    if (maySettle()) {
      deps.close()
      result.settle?.()
    }
    return 'saved'
  }
  if (maySettle()) await deps.failureAlert(roleLinkFailureMessage(result.code))
  return 'failed'
}
