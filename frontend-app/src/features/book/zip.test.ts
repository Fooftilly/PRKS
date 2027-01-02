import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { zipOf } from './test-files'
import { Zip } from './zip'

describe('Zip', () => {
  const text = new TextEncoder().encode('harbour '.repeat(400))
  let packed: Uint8Array<ArrayBuffer>
  beforeAll(async () => {
    // jsdom has no streams. The page is no Node program, so no types name its modules.
    const node = (name: string) => import(/* @vite-ignore */ name)
    vi.stubGlobal('Blob', (await node('node:buffer')).Blob)
    vi.stubGlobal('DecompressionStream', (await node('node:stream/web')).DecompressionStream)
    packed = new Uint8Array((await node('node:zlib')).deflateRawSync(text))
  })
  afterAll(() => vi.unstubAllGlobals())

  it('reads stored and packed entries', async () => {
    const zip = await Zip.open(zipOf([{ name: 'a', data: text }, { name: 'b', data: packed, method: 8, size: text.length, whole: text }]))
    expect(await zip.bytes('a', 5000)).toEqual(text)
    expect(await zip.bytes('b', 5000)).toEqual(text)
    expect(zip.has('c')).toBe(false)
  })

  it('refuses an entry whose bytes changed, or that has another size than the archive names', async () => {
    const changed = new Uint8Array(text)
    changed[3] = 120
    const zip = await Zip.open(zipOf([
      { name: 'a', data: changed, whole: text }, { name: 'b', data: packed, method: 8, size: text.length, whole: changed },
      { name: 'c', data: packed, method: 8, size: text.length + 1, whole: text },
    ]))
    for (const name of ['a', 'b', 'c']) await expect(zip.bytes(name, 5000)).rejects.toMatchObject({ fault: 'damaged' })
  })

  it('refuses a list of entries that is too long to read, before it reads it', async () => {
    const archive = new Uint8Array(await zipOf([{ name: 'a', data: text }]).arrayBuffer())
    const list = new Uint8Array(17 * 1024 * 1024)
    const last = new Uint8Array(archive.slice(-22))
    new DataView(last.buffer).setUint32(12, list.length, true)
    new DataView(last.buffer).setUint32(16, 0, true)
    const file = new Blob([list, last])
    const slice = vi.spyOn(file, 'slice')
    await expect(Zip.open(file)).rejects.toMatchObject({ fault: 'damaged' })
    expect(slice).toHaveBeenCalledOnce()
  })

  it('stops at an entry that inflates past the limit, whatever size the archive names', async () => {
    const zip = await Zip.open(zipOf([{ name: 'b', data: packed, method: 8, size: 10 }]))
    await expect(zip.bytes('b', 1000)).rejects.toMatchObject({ fault: 'damaged' })
  })

  it('refuses a file that is no archive, a cut one, and an unknown packing', async () => {
    await expect(Zip.open(new Blob(['no archive']))).rejects.toMatchObject({ fault: 'damaged' })
    const whole = zipOf([{ name: 'a', data: text }])
    await expect(Zip.open(whole.slice(100))).rejects.toMatchObject({ fault: 'damaged' })
    const odd = await Zip.open(zipOf([{ name: 'a', data: text, method: 12 }]))
    await expect(odd.bytes('a', 5000)).rejects.toMatchObject({ fault: 'damaged' })
  })
})
