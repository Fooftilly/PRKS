/**
 * The message the durable store would refuse this value with, or null. The
 * store applies the server's limits, so a form shows the refusal at the field
 * before Save instead of after the dialog closed.
 */
export function serverRuleRefusal(operation: string, payload: Record<string, unknown>): string | null {
  const rule = window.prksServerRuleRefusal
  return typeof rule === 'function' ? rule(operation, payload) : null
}
