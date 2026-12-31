/** Every cached list and record that shows the card of a Work reads the server again. */
export function workCardsChanged(): void {
  window.prksMarkWorkBrowseDisplayChanged?.()
  window.prksMarkFoldersDomainChanged?.()
  window.prksMarkPeopleDomainChanged?.()
  window.prksMarkPersonGroupsDomainChanged?.()
}

/**
 * The bytes of a Work's managed PDF are others now. Every cached view that
 * shows the file, its size, the roles its text can add (`Mentioned`) or its
 * Passages reads the server again.
 */
export function managedPdfChanged(workId: string): void {
  window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
  workCardsChanged()
  window.prksPassageSourceChanged?.(workId)
}
