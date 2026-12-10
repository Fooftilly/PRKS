import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pageLeaveGuard, resetPageLeaveGuardForTests } from '../../lifecycle/page-leave-guard'
import {
  assessAnnotationCommentLeave,
  dismissWorkPdfAnnotationPopup,
  syncWorkPdfAnnotationPopup,
  type AnnotationPopupOwner,
} from './pdf-annotation-popup'

function owner(comment: string): AnnotationPopupOwner & { popup: { open: boolean; comment: string } } {
  const root = document.createElement('div')
  root.innerHTML = '<div class="work-pdf-pane"></div>'
  document.body.appendChild(root)
  const popup = { open: true, comment }
  return {
    tabId: 'tab-a',
    root,
    generation: 1,
    isCurrent: () => true,
    popup,
    getResource: (name: string) => name === 'pdf'
      ? { readAnnotationPopup: () => ({ ...popup, annId: 'A', epoch: 1, meta: 'Page 1', pageIndex: 0 }) }
      : null,
  }
}

async function type(text: string): Promise<void> {
  const area = document.querySelector('[data-prks-role="pdf-annotation-popup-text"]') as HTMLTextAreaElement
  area.value = text
  area.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

describe('annotation comment leave guard', () => {
  afterEach(() => {
    dismissWorkPdfAnnotationPopup()
    resetPageLeaveGuardForTests()
    document.body.innerHTML = ''
    delete (window as { prksConfirmUnsavedRouteLeave?: unknown }).prksConfirmUnsavedRouteLeave
  })

  it('holds the browser leave warning only while the comment is unsaved', async () => {
    const ctx = owner('Saved')
    expect(syncWorkPdfAnnotationPopup(ctx)).toBe(true)
    await nextTick()
    expect(pageLeaveGuard().held()).toEqual([])
    await type('Draft')
    expect(pageLeaveGuard().held()).toEqual(['pdf-annotation-comment:tab-a'])
    await type('Saved')
    expect(pageLeaveGuard().held()).toEqual([])
    await type('Draft again')
    ctx.popup.open = false
    syncWorkPdfAnnotationPopup(ctx)
    await nextTick()
    expect(pageLeaveGuard().held()).toEqual([])
  })

  it('a saved comment is the new baseline and keeps a newer draft', async () => {
    const ctx = owner('Old')
    syncWorkPdfAnnotationPopup(ctx)
    await nextTick()
    await type('New note  ')
    ctx.popup.comment = 'New note'
    syncWorkPdfAnnotationPopup(ctx)
    await nextTick()
    expect(pageLeaveGuard().held()).toEqual([])

    await type('Newer note')
    ctx.popup.comment = 'New note'
    syncWorkPdfAnnotationPopup(ctx)
    await nextTick()
    const area = document.querySelector('[data-prks-role="pdf-annotation-popup-text"]') as HTMLTextAreaElement
    expect(area.value).toBe('Newer note')
    expect(pageLeaveGuard().held()).toEqual(['pdf-annotation-comment:tab-a'])
  })

  it('asks before in-app leave drops an unsaved comment', async () => {
    const ctx = owner('')
    syncWorkPdfAnnotationPopup(ctx)
    await nextTick()
    const confirm = vi.fn(async () => false)
    ;(window as { prksConfirmUnsavedRouteLeave?: unknown }).prksConfirmUnsavedRouteLeave = confirm
    expect(await assessAnnotationCommentLeave(ctx)).toBeNull()
    expect(confirm).not.toHaveBeenCalled()

    await type('Long note')
    expect(await assessAnnotationCommentLeave(ctx)).toEqual({
      status: 'rejected-unsaved-edit',
      feature: 'pdf-annotation-comment',
    })
    expect(confirm).toHaveBeenCalledWith({
      title: 'Discard comment?',
      message: 'Your unsaved annotation comment will be discarded.',
    })
    confirm.mockResolvedValue(true)
    expect(await assessAnnotationCommentLeave(ctx)).toBeNull()
    dismissWorkPdfAnnotationPopup(ctx)
    expect(pageLeaveGuard().held()).toEqual([])
  })

  it('a comment whose save is still running is not discarded by a leave', async () => {
    const ctx = owner('')
    let finish: () => void = () => {}
    let succeed = true
    ;(window as { savePdfAnnotationComment?: unknown }).savePdfAnnotationComment = () =>
      new Promise<void>((done) => {
        finish = () => {
          if (succeed) ctx.popup.comment = 'Long note'
          syncWorkPdfAnnotationPopup(ctx)
          done()
        }
      })
    ;(ctx as { getResource: (name: string) => unknown }).getResource = (name: string) => name === 'pdf'
      ? {
          readAnnotationPopup: () => ({ ...ctx.popup, annId: 'A', epoch: 1, meta: 'Page 1', pageIndex: 0 }),
          captureAnnotationPopupTicket: () => ({ annId: 'A', generation: 1, epoch: 1, pageIndex: 0 }),
          annotationPopupStill: () => true,
        }
      : null
    syncWorkPdfAnnotationPopup(ctx)
    await nextTick()
    const confirm = vi.fn(async () => false)
    ;(window as { prksConfirmUnsavedRouteLeave?: unknown }).prksConfirmUnsavedRouteLeave = confirm
    await type('Long note')
    const save = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('Save comment'))
    save!.click()
    await nextTick()
    expect(await assessAnnotationCommentLeave(ctx)).toBeNull()
    expect(confirm).not.toHaveBeenCalled()
    expect(pageLeaveGuard().held()).toEqual([])

    succeed = false
    finish()
    await new Promise((done) => setTimeout(done, 0))
    expect(await assessAnnotationCommentLeave(ctx)).toEqual({
      status: 'rejected-unsaved-edit',
      feature: 'pdf-annotation-comment',
    })
    delete (window as { savePdfAnnotationComment?: unknown }).savePdfAnnotationComment
  })
})
