import { describe, expect, it } from 'vitest'
import {
  annotationAckSuperseded,
  annotationItemId,
  annotationSetAfterAck,
  applyAnnotationAck,
  heldAnnotation,
} from './reconcile'

const body = (id: string, text: string) => ({ id, type: 'highlight', contents: text })
const set = () => ({
  items: [body('A', 'kept'), body('B', 'old')],
  annotations: [{ annotation_id: 'A', revision: 2 }, { annotation_id: 'B', revision: 4 }],
  known_absent: { C: 7 },
})

describe('PDF annotation ACKs', () => {
  it('reads what a set holds for one annotation', () => {
    expect(heldAnnotation(set(), 'B')).toEqual({ revision: 4, present: true })
    expect(heldAnnotation(set(), 'C')).toEqual({ revision: 7, present: false })
    expect(heldAnnotation(set(), 'D')).toBeNull()
    expect(heldAnnotation({ annotations: [{ annotation_id: 'B', revision: -1 }], known_absent: [] }, 'B')).toBeNull()
  })

  it('refuses an older ACK and a same-revision deletion of a live row', () => {
    const held = { revision: 4, present: true }
    expect(annotationAckSuperseded(held, { annotation_id: 'B', server_revision: 3, annotation: body('B', 'x') })).toBe(true)
    expect(annotationAckSuperseded(held, { annotation_id: 'B', server_revision: 4, present: false })).toBe(true)
    expect(annotationAckSuperseded(held, { annotation_id: 'B', server_revision: 4, annotation: body('B', 'x') })).toBe(false)
    expect(annotationAckSuperseded(held, { annotation_id: 'B', server_revision: 5, present: false })).toBe(false)
    // A convergent delete of a never-created id, then its creation at the same revision.
    expect(annotationAckSuperseded({ revision: 0, present: false },
      { annotation_id: 'B', server_revision: 0, annotation: body('B', 'x') })).toBe(false)
    expect(annotationAckSuperseded(null, { annotation_id: 'B', server_revision: 0, present: false })).toBe(false)
  })

  it('replaces the body, the revision row and the tombstone together', () => {
    const edited = applyAnnotationAck(set(), { annotation_id: 'B', server_revision: 5, annotation: body('B', 'new') })
    expect(edited.items).toEqual([body('A', 'kept'), body('B', 'new')])
    expect(edited.annotations).toEqual([{ annotation_id: 'A', revision: 2 }, { annotation_id: 'B', revision: 5 }])
    const deleted = applyAnnotationAck(set(), { annotation_id: 'A', server_revision: 3, present: false })
    expect(deleted.items.map(annotationItemId)).toEqual(['B'])
    expect(deleted.known_absent).toEqual({ C: 7, A: 3 })
    const revived = applyAnnotationAck(set(), { annotation_id: 'C', server_revision: 7, annotation: body('C', 'c') })
    expect(revived.known_absent).toEqual({})
    expect(revived.annotations.map((row) => row.annotation_id)).toEqual(['A', 'B', 'C'])
  })

  it('keeps the tombstone of an annotation id that names an Object.prototype member', () => {
    const named = { items: [body('__proto__', 'x')], annotations: [{ annotation_id: '__proto__', revision: 2 }], known_absent: {} }
    const deleted = applyAnnotationAck(named, { annotation_id: '__proto__', server_revision: 3, present: false })
    expect(Object.keys(deleted.known_absent)).toEqual(['__proto__'])
    expect(heldAnnotation(deleted, '__proto__')).toEqual({ revision: 3, present: false })
    expect(heldAnnotation(set(), 'constructor')).toBeNull()
    const stored = JSON.parse('{"__proto__": 3, "C": 7}') as Record<string, unknown>
    const revived = applyAnnotationAck({ items: [], annotations: [], known_absent: stored },
      { annotation_id: '__proto__', server_revision: 4, annotation: body('__proto__', 'y') })
    expect(Object.keys(revived.known_absent)).toEqual(['C'])
  })

  it('moves the set revision only over the next change it holds', () => {
    expect(annotationSetAfterAck(null, { annotation_id: 'A', server_revision: 1, canonical_annotation_set_revision: 9 })).toBe(9)
    expect(annotationSetAfterAck(4, { annotation_id: 'A', server_revision: 1, changed: true, canonical_annotation_set_revision: 5 })).toBe(5)
    expect(annotationSetAfterAck(4, { annotation_id: 'A', server_revision: 1, changed: false, canonical_annotation_set_revision: 5 })).toBe(4)
    // A gap: another device changed an annotation this holder does not have.
    expect(annotationSetAfterAck(4, { annotation_id: 'A', server_revision: 1, changed: true, canonical_annotation_set_revision: 6 })).toBe(4)
    expect(annotationSetAfterAck(4, { annotation_id: 'A', server_revision: 1, canonical_annotation_set_revision: 4 })).toBe(4)
    expect(annotationSetAfterAck(4, { annotation_id: 'A', server_revision: 1 })).toBe(4)
  })
})
