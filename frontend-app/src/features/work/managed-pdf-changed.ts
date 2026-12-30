/**
 * The bytes of a Work's managed PDF are others now. Every cached view that
 * shows the file, its size, the roles its text can add (`Mentioned`) or its
 * Passages reads the server again.
 */
export function managedPdfChanged(workId: string): void {
  window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
  window.prksMarkWorkBrowseDisplayChanged?.()
  window.prksMarkFoldersDomainChanged?.()
  window.prksMarkPeopleDomainChanged?.()
  window.prksMarkPersonGroupsDomainChanged?.()
  window.prksPassageSourceChanged?.(workId)
}
