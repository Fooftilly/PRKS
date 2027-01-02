import { expect, it, vi } from 'vitest'
import { pastePictures, type PictureEditor } from './picture-paste'

const picture = vi.hoisted(() => ({ save: vi.fn(async () => ({ url: 'https://pasted.prks.invalid/a', smaller: null })) }))
vi.mock('./pasted-picture', async (load) => ({ ...await load<typeof import('./pasted-picture')>(), savePicture: picture.save }))

const at = { line: 1, ch: 0 }

const selection = { from: { line: 1, ch: 2 }, to: { line: 1, ch: 6 } }

function editor(place: () => typeof at | undefined, selected = '', now = selected) {
  const replaceRange = vi.fn()
  const cm = {
    getCursor: () => ({ line: 9, ch: 9 }), getSelection: () => selected, getRange: () => now, getLine: () => '', inCodeSpan: () => false, formatsAt: () => new Set(), isReadOnly: () => false,
    markText: () => ({ find: () => selection, clear: () => undefined }),
    setBookmark: () => ({ find: place, clear: () => undefined }), replaceRange,
  } as unknown as PictureEditor
  return { cm, replaceRange }
}

const file = new File(['x'], 'image.png', { type: 'image/png' })

it('puts the picture where it was pasted, not at the cursor', async () => {
  const { cm, replaceRange } = editor(() => at)
  expect(await pastePictures(cm, [file], () => true)).toBeNull()
  expect(replaceRange).toHaveBeenCalledExactlyOnceWith('![](https://pasted.prks.invalid/a)', at, at, 'paste')
})

it('writes nothing when other text took the place of the note while the picture was saved', async () => {
  const { cm, replaceRange } = editor(() => undefined)
  expect(await pastePictures(cm, [file], () => true)).toMatchObject({ tone: 'error' })
  expect(replaceRange).not.toHaveBeenCalled()
})

it('takes the place of the selected text, but keeps text that was changed while the picture was saved', async () => {
  const same = editor(() => at, 'word')
  await pastePictures(same.cm, [file], () => true)
  expect(same.replaceRange).toHaveBeenCalledExactlyOnceWith(expect.any(String), selection.from, selection.to, 'paste')
  const changed = editor(() => at, 'word', 'words')
  await pastePictures(changed.cm, [file], () => true)
  expect(changed.replaceRange).toHaveBeenCalledExactlyOnceWith(expect.any(String), at, at, 'paste')
})

it('writes no picture when one of them cannot be saved', async () => {
  picture.save.mockResolvedValueOnce({ url: 'https://pasted.prks.invalid/a', smaller: null }).mockRejectedValueOnce(new TypeError('offline'))
  const { cm, replaceRange } = editor(() => at)
  expect(await pastePictures(cm, [file, file], () => true)).toMatchObject({ tone: 'error' })
  expect(replaceRange).not.toHaveBeenCalled()
})
