import { createContext, useContext, useEffect, useState } from 'react';
import type { ViewerController } from './controller';
import { usablePageLabels, type PageLabels } from './page-labels';

export const PageLabelsContext = createContext<PageLabels>(null);

export function usePageLabels(): PageLabels {
    return useContext(PageLabelsContext);
}

export function useControllerPageLabels(controller: ViewerController): PageLabels {
    const [labels, setLabels] = useState<PageLabels>(null);
    useEffect(() => controller.bindPageLabelChrome((raw) => setLabels(usablePageLabels(raw))), [controller]);
    return labels;
}
