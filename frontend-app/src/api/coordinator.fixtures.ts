import coordinatorSource from '../../../frontend/js/request-coordinator.js?raw'

export type Send = (url: string, init: RequestInit) => Promise<Response>
type Factory = (deps: { fetchImpl: Send, origin: string }) => { prksRequest: Send }

let factory: Factory | null = null

/** The real request coordinator over `fetchImpl`, as `window.prksRequest`. */
export function installCoordinator(fetchImpl: Send): void {
  if (!factory) {
    const scope: { createPrksRequestCoordinator?: Factory } = {}
    new Function('window', 'module', coordinatorSource)(scope, undefined)
    factory = scope.createPrksRequestCoordinator!
  }
  window.prksRequest = factory({ fetchImpl, origin: location.origin }).prksRequest
}

export function removeCoordinator(): void {
  delete window.prksRequest
}
