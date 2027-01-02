/** The further files of a source (`/api/works/{id}/files`, #2376). */
import type { AnnotationsSnapshot, MoreFile, MoreFiles } from './generated/openapi'
import { PrksApiError, prksApiRequest } from './http'

export type { MoreFile, MoreFiles }

/** Another tab or member changed the files first; `now` is what they are. */
export class FilesChanged extends Error {
  constructor(readonly now: MoreFiles) {
    super('The files changed.')
  }
}

const path = (workId: string, tail: string) => `/api/works/${encodeURIComponent(workId)}/${tail}`

/** Every write answers all files, and the same request can be sent again. */
async function change(url: string, init: { method: string; body?: string; query?: Record<string, string> }): Promise<MoreFiles> {
  try {
    return await prksApiRequest(url, { ...init, readError: (payload) => payload }) as MoreFiles
  } catch (error) {
    const now = error instanceof PrksApiError ? (error.detail as { more_files?: MoreFiles } | null)?.more_files : null
    throw now ? new FilesChanged(now) : error
  }
}

/** `changed` is of the files that the user saw. */
export function renameFile(workId: string, assetId: string, name: string, changed: number): Promise<MoreFiles> {
  return change(path(workId, `files/${assetId}`), { method: 'PUT', body: JSON.stringify({ name, changed }) })
}

/** `changed` is of the files that the user saw, and `file` tells what they were told goes with it. */
export function deleteFile(workId: string, file: MoreFile, changed: number): Promise<MoreFiles> {
  const query = { changed: String(changed), made: file.made }
  return change(path(workId, `files/${file.asset_id}`), { method: 'DELETE', query })
}

/** `insteadOf` is the main file that the user saw, or null. It becomes a further file. `changed` is of the files then. */
export function useAsMainFile(workId: string, assetId: string, insteadOf: string | null, changed: number): Promise<MoreFiles> {
  return change(path(workId, 'main-file'), { method: 'PUT', body: JSON.stringify({ asset_id: assetId, instead_of: insteadOf, changed }) })
}

export interface FilesOfWork {
  readonly files: MoreFiles
  readonly mainAssetId: string | null
}

export async function readFiles(workId: string): Promise<FilesOfWork> {
  const work = await prksApiRequest(path(workId, '').slice(0, -1)) as { more_files: MoreFiles; primary_asset_id: string | null }
  return { files: work.more_files, mainAssetId: work.primary_asset_id }
}

/** The saved highlights of a further PDF. `lag`: its bytes do not hold all of them, or hold deleted ones. */
export async function readHighlights(workId: string, assetId: string) {
  const saved = await prksApiRequest(path(workId, 'annotations-snapshot'), { query: { asset_id: assetId } }) as AnnotationsSnapshot
  return {
    items: saved.items,
    deleted: saved.known_absent,
    lag: saved.canonical_annotation_set_revision !== saved.materialized_pdf_annotation_revision || saved.pdf_missing_annotation_ids.length > 0,
  }
}
