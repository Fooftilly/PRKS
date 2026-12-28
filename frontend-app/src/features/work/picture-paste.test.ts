import { expect, it, vi } from 'vitest'
import { pastePictures, type PictureEditor } from './picture-paste'

const picture = vi.hoisted(() => ({ save: vi.fn(async () => ({ url: 'https://pasted.prks.invalid/a', smaller: null })) }))
vi.mock('./pasted-picture', async (load) => ({ ...await load<typeof import('./pasted-picture')>(), savePicture: picture.save }))

const at = { line: 1, ch: 0 }

function editor(place: () => typeof at | undefined) {
  const replaceRange = vi.fn()
  const cm = {
    getCursor: () => ({ line: 9, ch: 9 }), getSelection: () => '', getLine: () => '', getTokenAt: () => ({ type: null }), isReadOnly: () => false,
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
