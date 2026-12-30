/** A place not taken by then belongs to a navigation that did not happen. */
const WAIT_MS = 60_000

interface Expected<Place> {
  readonly place: Place
  readonly until: number
}

/** Places in a file that a followed link names, until the page of the file takes them. */
export class ExpectedPlaces<Place extends { readonly ownerId: string }> {
  private readonly inTabs = new Map<string, Expected<Place>>()
  /** For a link whose tab is not known. */
  private next: Expected<Place> | null = null

  /** The workspace follows a link. No place ends the one before in the same tab. `waits`: in a background tab, until the user goes to it. */
  followed(place: Place | null, tabId?: string | null, waits = false): void {
    const expected = place && { place, until: waits ? Infinity : Date.now() + WAIT_MS }
    if (!tabId) this.next = expected
    else if (expected) this.inTabs.set(tabId, expected)
    else this.inTabs.delete(tabId)
  }

  /** Work `from` was merged into `to`, which opens in its place. */
  moved(from: string, to: string, tabId: string): void {
    const place = this.take(from, tabId)
    if (place) this.followed({ ...place, ownerId: to }, tabId)
  }

  take(ownerId: string, tabId: string): Place | null {
    const ofTab = this.inTabs.get(tabId)
    this.inTabs.delete(tabId)
    const expected = ofTab?.place.ownerId === ownerId ? ofTab : this.next
    if (expected?.place.ownerId !== ownerId) return null
    if (expected === this.next) this.next = null
    return Date.now() <= expected.until ? expected.place : null
  }
}
