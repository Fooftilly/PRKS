/* Globals the classic durable runtime reads but does not define. Each read is
 * guarded with `typeof`, so each is declared as possibly absent.
 * Checked by tsconfig.classic-sync.json. */

/* Coherence markers from frontend/js/api.js. */
declare const prksMarkResearchGraphCoreChanged: (() => void) | undefined
declare const prksMarkFoldersDomainChanged: (() => void) | undefined
declare const prksMarkWorkBrowseDisplayChanged: (() => void) | undefined
declare const prksMarkWorksBrowseChanged: (() => void) | undefined
declare const prksMarkRecentlyAddedChanged: (() => void) | undefined

/* Node, where the self-tests load these files as CommonJS modules. */
declare const Buffer: { byteLength(text: string, encoding: 'utf8'): number } | undefined
declare const require: ((id: string) => unknown) | undefined
