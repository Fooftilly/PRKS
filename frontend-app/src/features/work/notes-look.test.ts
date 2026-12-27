import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const KEY = 'prks.ui.notesLook'

async function load() {
  vi.resetModules()
  const look = await import('./notes-look')
  const { default: NotesLookMenu } = await import('./NotesLookMenu.vue')
  return { ...look, NotesLookMenu }
}

describe('the look of the notes preview', () => {
  beforeEach(() => localStorage.clear())

  it('starts with the look of the app and keeps each choice on the device', async () => {
    const { notesLook, NotesLookMenu } = await load()
    expect(notesLook.value).toEqual({ font: 'inter', size: 'normal', width: 'full' })
    const menu = mount(NotesLookMenu)
    await menu.get('input[value="serif"]').setValue()
    await menu.get('input[value="large"]').setValue()
    await menu.get('input[value="text"]').setValue()
    const chosen = { font: 'serif', size: 'large', width: 'text' }
    expect(notesLook.value).toEqual(chosen)
    expect((await load()).notesLook.value).toEqual(chosen)
  })

  it.each(['{', 'null', '7', '{"font":"wingdings","size":"small"}'])('reads %s without failing', async (saved) => {
    localStorage.setItem(KEY, saved)
    const { notesLook } = await load()
    expect(notesLook.value).toEqual({ font: 'inter', size: saved.includes('small') ? 'small' : 'normal', width: 'full' })
  })

  it('follows a choice made in another tab', async () => {
    const { notesLook } = await load()
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: '{"font":"mono"}' }))
    expect(notesLook.value.font).toBe('mono')
  })
})
