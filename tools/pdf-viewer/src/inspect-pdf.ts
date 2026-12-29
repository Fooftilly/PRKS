import { EngineError, EngineErrorCode } from '@embedpdf/engine-core/runtime';
import { createEngine, srcToOpenInput } from './plugins';
import type { ViewerSrc } from './types';

/** What a PDF file needs before it can be read. */
export type PdfCondition = 'readable' | 'locked' | 'damaged';

/** Why a viewer did not open. `failed` is everything that is not the fault of the file. */
export class PdfOpenError extends Error {
    readonly condition: 'locked' | 'damaged' | 'failed';

    constructor(condition: PdfOpenError['condition'], cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause));
        this.name = 'PdfOpenError';
        this.condition = condition;
    }
}

export function assetBase(url: string | undefined) {
    return new URL((url || '/vendor/prks-pdf-viewer/').replace(/\/?$/, '/'), window.location.origin).href;
}

/** Opens the file without showing it. Rejects when the file or the engine did not load. */
export async function inspectPdf(source: ViewerSrc, assetBaseUrl?: string): Promise<PdfCondition> {
    const input = await srcToOpenInput(source);
    const engine = createEngine(assetBase(assetBaseUrl));
    try {
        const document = await engine.open(input);
        return document.security.passwordPrompt.state === 'required' ? 'locked' : 'readable';
    } catch (error) {
        if (EngineError.is(error, EngineErrorCode.DocOpenFailed)) return 'damaged';
        throw error;
    } finally {
        await engine.destroy();
    }
}
