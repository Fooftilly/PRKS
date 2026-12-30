/** The facts of a file with nothing in it. */
export function factsPayload(id: string, more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, created_at: '2026-12-26 19:59:00', folder: null, pages: null, note_words: 0, highlights: 0, other_marks: 0, tags: 0,
    ...more,
  }
}

/** A merge preview as the server answers it. */
export function previewPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: { ...factsPayload('W-AAAAAAAA'), title: 'Draft copy' },
    target: { ...factsPayload('W-BBBBBBBB'), title: 'Ethics' },
    plan_token: 'a'.repeat(64),
    choices: ['folder', 'note:research'],
    blocked: [],
    versions: {
      moved: 1, files: 2, version_credits: 0,
      frozen: [{
        manifestation_id: 'MF-11111111', field: 'title', value: 'Draft copy', target_value: 'Ethics',
        choice: 'version:MF-11111111:title',
      }],
      shows_target: [],
    },
    tags: { added: [{ id: 'T-1', name: 'ethics' }], collapsed: [] },
    roles: { moved: [], collapsed: [], collisions: [] },
    citations: { arguments: [], collapsed: [] },
    folder: { source: { id: 'F-1', title: 'Inbox' }, target: { id: 'F-2', title: 'Thesis' } },
    playlist: { source: null, target: null },
    notes: {
      research: {
        source: { chars: 4, excerpt: 'mine', text: 'mine' },
        target: { chars: 6, excerpt: 'theirs', text: 'theirs' },
      },
      private: { source: { chars: 0, excerpt: '', text: '' }, target: { chars: 0, excerpt: '', text: '' } },
    },
    status: { source: 'Not Started', target: 'Not Started' },
    author_text: { source: '', target: '' },
    quote_permission: { source: '', target: '' },
    paper: { source: null, target: null },
    declined_duplicates: 0,
    imported_items: 0,
    ...overrides,
  }
}
