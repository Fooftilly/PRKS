import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
  HOME_HASH,
  ROUTE_META,
  ROUTE_NAMES,
  defaultRouteLabelKind,
  graphFocusHash,
  isRecognizedRoute,
  parseGraphFocus,
  parseRoute,
  type PrksParsedRoute,
  type PrksRouteName,
} from './route-model'
import { PEOPLE_ROLES } from '../domain/people-roles'
import { WORK_STATUSES } from '../domain/work-status'
import type { PrksRouteInstance } from '../route-surface/routes'

describe('route model', () => {
  it('parses the home and section hashes', () => {
    expect(parseRoute('')).toMatchObject({ name: 'folders', hash: HOME_HASH, canonicalize: false })
    expect(parseRoute('#/')).toMatchObject({ name: 'folders', canonicalHash: HOME_HASH, canonicalize: true })
    expect(parseRoute('#/folders')).toMatchObject({ name: 'folders', canonicalHash: '#/folders', canonicalize: false })
    expect(parseRoute('#/recent').name).toBe('recent')
    expect(parseRoute('#/views').name).toBe('saved-views')
    expect(parseRoute('#/projects').name).toBe('projects')
    expect(parseRoute('#/people/groups').name).toBe('people-groups')
    expect(parseRoute('#/processing-files').name).toBe('processing-files')
  })

  it('decodes ids and re-encodes the canonical hash', () => {
    const route = parseRoute('#/works/a%20b')
    expect(route.name).toBe('work')
    if (route.name !== 'work') return
    expect(route.params.workId).toBe('a b')
    expect(route.canonicalHash).toBe('#/works/a%20b')
    expect(route.detail).toBe(true)
    expect(route.parentSection).toBe(ROUTE_META.work.sectionHash)
  })

  it('keeps one project destination and drops ambiguous or invalid targets', () => {
    for (const kind of ['link', 'question']) {
      const hash = '#/projects/RP%201?' + kind + '=item-1'
      const route = parseRoute(hash)
      expect(route.params).toEqual({ projectId: 'RP 1', destination: { kind, id: 'item-1' } })
      expect(route.canonicalHash).toBe(hash)
    }
    for (const query of ['link=', 'question=%23x', 'link=one&link=two', 'question=a&link=b']) {
      const route = parseRoute('#/projects/RP-1?' + query)
      expect(route.params).toEqual({ projectId: 'RP-1' })
      expect(route.canonicalHash).toBe('#/projects/RP-1')
    }
  })

  it('parses a Research Project detail', () => {
    const route = parseRoute('#/projects/RP%201')
    expect(route.name).toBe('project-detail')
    if (route.name !== 'project-detail') return
    expect(route.params.projectId).toBe('RP 1')
    expect(route.canonicalHash).toBe('#/projects/RP%201')
    expect(route.parentSection).toBe('#/projects')
    expect(parseRoute('#/projects/a/b').name).toBe('unknown')
  })

  it('rejects malformed and unregistered hashes as unknown', () => {
    for (const hash of ['#/works/%E0%A4', '#/works', '#/nope', '#/folders/a/b', '#/people/a/b']) {
      const route = parseRoute(hash)
      expect(route.name, hash).toBe('unknown')
      expect(isRecognizedRoute(route), hash).toBe(false)
    }
    expect(isRecognizedRoute(parseRoute('#/tags'))).toBe(true)
    expect(isRecognizedRoute(null)).toBe(false)
  })

  it('canonicalizes progress status and keeps the shared list', () => {
    expect(WORK_STATUSES).toEqual(['Not Started', 'Planned', 'In Progress', 'Completed', 'Paused'])
    for (const status of WORK_STATUSES) {
      const route = parseRoute('#/progress?status=' + encodeURIComponent(status))
      expect(route).toMatchObject({ name: 'progress', params: { status }, canonicalize: false })
    }
    for (const hash of ['#/progress', '#/progress?status=', '#/progress?status=Finished']) {
      expect(parseRoute(hash), hash).toMatchObject({
        name: 'progress',
        params: { status: 'Not Started' },
        canonicalHash: '#/progress?status=Not%20Started',
        canonicalize: true,
      })
    }
  })

  it('marks known People roles', () => {
    expect(PEOPLE_ROLES).not.toContain('Mentioned')
    expect(parseRoute('#/people/role/Author').params).toEqual({ role: 'Author', knownRole: true })
    expect(parseRoute('#/people/role/Mentioned').params).toEqual({ role: 'Mentioned', knownRole: false })
  })

  it('validates graph focus', () => {
    for (const type of ['concept', 'position', 'argument', 'work', 'person', 'project']) {
      expect(parseGraphFocus(`focus=${type}:a1`)).toBe(`${type}:a1`)
    }
    expect(parseGraphFocus('focus=bad:1')).toBe('')
    expect(graphFocusHash('concept', 'a1')).toBe('#/graph?focus=concept%3Aa1')
    expect(graphFocusHash('project', 'RP-1')).toBe('#/graph?focus=project%3ARP-1')
    expect(graphFocusHash('bad', 'a1')).toBe('#/graph')
    expect(parseRoute('#/graph?focus=work:1.2-x').params).toEqual({ focus: 'work:1.2-x' })
  })

  it('carries search params', () => {
    expect(parseRoute('#/search?q=a&author=b').params).toEqual({ q: 'a', tag: '', author: 'b', publisher: '', copy_kind: '', copy_place: '', any: '', view: '', rev: '' })
    expect(parseRoute('#/search?q=a&view=SV%201&rev=3').params).toMatchObject({ q: 'a', view: 'SV 1', rev: '3' })
  })

  it('lists every registry name and nothing else', () => {
    expect([...ROUTE_NAMES].sort()).toEqual(Object.keys(ROUTE_META).sort())
    expect(ROUTE_NAMES).toContain('unknown')
  })

  it('types parsed routes and mounted instances by registry name', () => {
    expectTypeOf<PrksParsedRoute['name']>().toEqualTypeOf<PrksRouteName>()
    expectTypeOf<PrksRouteInstance['name']>().toExtend<PrksRouteName>()
    const route = parseRoute('#/concepts/c1')
    if (route.name === 'concept-detail') expectTypeOf(route.params).toEqualTypeOf<{ readonly conceptId: string }>()
  })
})

describe('defaultRouteLabelKind', () => {
  it('recognizes the built-in titles of a static route in English and the active language', () => {
    expect(defaultRouteLabelKind('#/tags', 'Tags')).toBe('route')
    expect(defaultRouteLabelKind('#/people/groups', 'People Groups')).toBe('loading')
    window.prksI18n!.setPreference('en-XA')
    try {
      expect(defaultRouteLabelKind('#/tags', 'Tags')).toBe('route')
      expect(defaultRouteLabelKind('#/tags', ROUTE_META.tags.title)).toBe('route')
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })

  it('keeps a format apart from a document type', () => {
    expect(parseRoute('#/types/format/video')).toMatchObject({ name: 'type-detail', canonicalHash: '#/types/format/video', params: { format: 'video' } })
    expect(parseRoute('#/types/format/scroll').params).toEqual({ docType: 'format/scroll' })
    expect(parseRoute('#/types/film').params).toEqual({ docType: 'film' })
  })

  it('recognizes the File Type detail title, which never shows a record name', () => {
    expect(defaultRouteLabelKind('#/types/article', 'File Type')).toBe('route')
  })

  it('recognizes a message key that a cached runtime stored as the title', () => {
    expect(defaultRouteLabelKind('#/positions', 'routes.positions.title')).toBe('route')
    expect(defaultRouteLabelKind('#/people/groups', 'routes.peopleGroups.loading')).toBe('loading')
    expect(defaultRouteLabelKind('#/works/W-1', 'routes.work.loading')).toBeNull()
  })

  it('labels a route in English when a cached runtime lacks its message', () => {
    const runtime = window.prksI18n!
    const real = runtime.t.bind(runtime)
    const spy = vi.spyOn(runtime, 't').mockImplementation((key, params) => (key.startsWith('routes.') ? key : real(key, params)))
    try {
      expect(ROUTE_META.work.loadingTitle).toBe('Work')
      expect(ROUTE_META.positions.title).toBe('Positions')
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps record titles and other labels', () => {
    expect(defaultRouteLabelKind('#/works/W-1', 'Work')).toBeNull()
    expect(defaultRouteLabelKind('#/people/P-1', 'File Type')).toBeNull()
    expect(defaultRouteLabelKind('#/tags', 'Not found')).toBeNull()
    expect(defaultRouteLabelKind('#/tags', '')).toBeNull()
  })
})
