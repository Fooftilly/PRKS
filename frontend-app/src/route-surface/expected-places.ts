/** A place not taken by then belongs to a navigation that did not happen. */
const WAIT_MS = 60_000

/** Places in a file that a followed link names, until the page of the file takes them. */
export class ExpectedPlaces<Place extends { readonly workId: string }> {
  /** By tab, for a tab that waits in the background until the user goes to it. */
  private readonly inTabs = new Map<string, Place>()
  /** For the pane that opens now. */
  private next: { readonly place: Place, readonly until: number } | null = null

  /** The workspace follows a link: in this pane, or in a new tab in the background. No place ends the one before. */
  followed(place: Place | null, tabId?: string): void {
    if (!tabId) this.next = place && { place, until: Date.now() + WAIT_MS }
    else if (place) this.inTabs.set(tabId, place)
  }

  take(workId: string, tabId: string): Place | null {
    const ofTab = this.inTabs.get(tabId)
    this.inTabs.delete(tabId)
    if (ofTab?.workId === workId) return ofTab
    if (this.next?.place.workId !== workId) return null
    const { place, until } = this.next
    this.next = null
    return Date.now() <= until ? place : null
  }
}
