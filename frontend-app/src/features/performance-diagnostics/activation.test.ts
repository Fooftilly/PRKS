import { describe, expect, it } from 'vitest'
import {
  activatePerformanceDiagnostics,
  performanceDiagnosticsEnabled,
  registerPerformanceDiagnosticsBridge,
  resetPerformanceDiagnosticsActivationForTests,
} from './activation'

describe('performance diagnostics activation', () => {
  it('stays idle until the legacy settings category asks', () => {
    resetPerformanceDiagnosticsActivationForTests()
    expect(performanceDiagnosticsEnabled().value).toBe(false)
    const target = {
      __prksPerformanceDiagnosticsRequested: true,
    } as Window
    registerPerformanceDiagnosticsBridge(target)
    expect(performanceDiagnosticsEnabled().value).toBe(true)
    resetPerformanceDiagnosticsActivationForTests()
  })

  it('activates when Settings asks later', () => {
    resetPerformanceDiagnosticsActivationForTests()
    const target = {} as Window
    registerPerformanceDiagnosticsBridge(target)
    expect(performanceDiagnosticsEnabled().value).toBe(false)
    activatePerformanceDiagnostics()
    expect(performanceDiagnosticsEnabled().value).toBe(true)
    activatePerformanceDiagnostics()
    expect(performanceDiagnosticsEnabled().value).toBe(true)
    resetPerformanceDiagnosticsActivationForTests()
  })
})
