interface RuleWindow {
  prksServerRuleRefusal?: (operation: string, payload: Record<string, unknown>) => string | null
}

/**
 * The message the durable store would refuse this value with, or null. The
 * store applies the server's limits, so a form shows the refusal at the field
 * before Save instead of after the dialog closed.
 */
export function serverRuleRefusal(operation: string, payload: Record<string, unknown>): string | null {
  const rule = (window as unknown as RuleWindow).prksServerRuleRefusal
  return typeof rule === 'function' ? rule(operation, payload) : null
}
