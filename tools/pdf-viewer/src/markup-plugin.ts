import type { AnnotationDraft, AnnotationRef, ChangeOp } from '@embedpdf/engine-core';
import { AnnotationToken } from '@embedpdf/react/annotation';
import { InteractionToken, type Tool } from '@embedpdf/react/interaction';
import { SelectionToken } from '@embedpdf/react/selection';
import { createCapabilityToken, definePlugin } from '@embedpdf/react/runtime';
import { heldFields, type EngineRecord } from './annotation-model';
import { PRKS_TOOL_DEFAULTS, type HighlightMeanings } from './markup';
import { planJoin, type JoinPlan, type Marked, type Quad } from './markup-join';

type MarkupTool = keyof typeof PRKS_TOOL_DEFAULTS;

export interface PrksMarkupCapability {
    /** Marks the selected text. Unless `quiet`, it selects the annotation that then holds the text. */
    markSelection(tool: MarkupTool, quiet?: boolean): Promise<void>;
}

export const PrksMarkupToken = createCapabilityToken<PrksMarkupCapability>('prks-markup', {
    promises: { markSelection: true },
});

type PageRecord = EngineRecord & { page: { objectNumber: number } };
const records = (list: unknown) => list as readonly PageRecord[];

const isMarkupTool = (tool: string): tool is MarkupTool => Object.hasOwn(PRKS_TOOL_DEFAULTS, tool);

/**
 * The author and the look tell PRKS's markup from that of another person or
 * program, which stays as it is. Markup with another meaning stays too.
 */
function isOwn(record: EngineRecord, tool: MarkupTool, author: string | null, meanings: HighlightMeanings): boolean {
    const held = heldFields(record);
    const look = meanings.look(tool);
    if (tool === 'highlight' && meanings.meaningOf(record) !== (meanings.chosen()?.id ?? null)) return false;
    return (record.author || null) === author && held.subtype === tool && held.color === look.color && held.opacity === look.opacity && held.blendMode === look.blendMode
        && !held.locked && !held.readOnly && !held.lockedContents;
}

/**
 * Markup over text that is marked in the same look joins the markup there, in
 * one step of the undo history. Text without such markup is left to the
 * annotation plugin. MUST stand before that plugin in the list: both hear the
 * end of a selection, and this one clears a selection it has used. `author`
 * is the one that new markup gets.
 */
export const prksMarkupPlugin = (author: string | null, meanings: HighlightMeanings) => definePlugin({
    id: 'prks-markup',
    token: PrksMarkupToken,
    scope: 'document',
    requires: [InteractionToken, SelectionToken],
    // To require the annotation plugin would put this one after it.
    resolvesAnyCapability: true,
    create: (ctx) => {
        const selection = ctx.get(SelectionToken);
        const interaction = ctx.get(InteractionToken);

        /** The annotation that holds the text of the last page, or null when nothing here meets the selection. */
        const join = (tool: MarkupTool): Promise<AnnotationRef | null> | null => {
            const annotation = ctx.get(AnnotationToken);
            const marked = (page: { objectNumber: number }): Marked<AnnotationRef>[] =>
                records(annotation.list())
                    .filter((record) => record.page.objectNumber === page.objectNumber && !!record.quadPoints?.length
                        && isOwn(record, tool, author, meanings) && annotation.canUpdate(record.ref as AnnotationRef))
                    .map((record) => ({ ref: record.ref as AnnotationRef, quads: record.quadPoints as readonly Quad[], commented: !!record.contents?.trim() }));
            const pages = selection.getSnapshot().pages.filter((entry) => entry.segments.length).map((entry) => {
                const quads = entry.segments.map((segment) => segment.quad as Quad);
                return { page: entry.page, quads, plan: planJoin(quads, marked(entry.page)) as JoinPlan<AnnotationRef> };
            });
            if (!annotation.canCreate() || pages.every(({ plan }) => plan.kind === 'new')) {
                annotation.tools.updateDefaults(tool, meanings.look(tool));
                return null;
            }
            const ops: ChangeOp[] = [];
            let last: () => AnnotationRef | null = () => null;
            for (const { page, quads, plan } of pages) {
                if (plan.kind === 'new') {
                    const nm = crypto.randomUUID();
                    ops.push({ type: 'annotations.create', page, data: { subtype: tool, nm, quadPoints: quads, print: true, ...meanings.look(tool) } as AnnotationDraft });
                    last = () => (records(annotation.list()).find((record) => record.nm === nm)?.ref as AnnotationRef | undefined) ?? null;
                    continue;
                }
                last = () => plan.ref;
                if (plan.kind === 'inside') continue;
                ops.push({ type: 'annotations.update', ref: plan.ref, patch: { quadPoints: plan.quads } as never });
                for (const ref of plan.absorbed) ops.push({ type: 'annotations.delete', ref });
            }
            selection.clear();
            const written = ops.length ? ctx.changes.stage({ label: { key: 'annotation.change', count: ops.length }, ops }).result : Promise.resolve();
            return written.then(() => last());
        };

        const select = (ref: AnnotationRef | null) => {
            if (ref) ctx.get(AnnotationToken).selection.select([ref]);
        };

        return {
            api: {
                async markSelection(tool, quiet = false) {
                    const joined = join(tool);
                    if (joined) {
                        const held = await joined;
                        if (!quiet) select(held);
                        return;
                    }
                    const annotation = ctx.get(AnnotationToken);
                    const { annotations } = await annotation.createFromSelection(tool, { clear: true });
                    const last = annotations[annotations.length - 1];
                    if (last && !quiet) annotation.selection.select([last.ref]);
                },
            },
            connect: () => {
                // The annotation plugin keeps a tool that exists. Its own marking tools give a press on
                // markup to that markup, and then no selection can start there.
                for (const id of Object.keys(PRKS_TOOL_DEFAULTS) as MarkupTool[]) {
                    ctx.cleanup(interaction.registerTool({
                        id,
                        cursor: 'default',
                        touch: 'draw',
                        enables: new Set(['text-select']),
                        canUse: () => ctx.get(AnnotationToken).canCreate(),
                    } as Tool));
                }
                interaction.onGestureStarted(({ toolId }) => {
                    if (isMarkupTool(toolId)) ctx.get(AnnotationToken).selection.clear();
                });
                const withActiveTool = () => {
                    const tool = interaction.getActiveToolId();
                    if (!isMarkupTool(tool) || !selection.hasSelection()) return;
                    const joined = join(tool);
                    if (!joined) return;
                    interaction.activateDefaultTool();
                    // After a refused write the page shows the engine's record again.
                    joined.then(select, () => undefined);
                };
                selection.onCommitted(withActiveTool);
                interaction.onToolChanged(() => {
                    if (!selection.isSelecting()) withActiveTool();
                });
            },
        };
    },
});
