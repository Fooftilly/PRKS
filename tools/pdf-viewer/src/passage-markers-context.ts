import { createContext, useContext, useEffect, useState } from 'react';
import type { ViewerController } from './controller';
import type { PrksPassageMarker } from './passage-selection';

export const PassageMarkersContext = createContext<readonly PrksPassageMarker[]>([]);

export function usePassageMarkers(): readonly PrksPassageMarker[] {
    return useContext(PassageMarkersContext);
}

export function useControllerPassageMarkers(controller: ViewerController): readonly PrksPassageMarker[] {
    const [markers, setMarkers] = useState<readonly PrksPassageMarker[]>([]);
    useEffect(() => controller.bindPassageMarkerChrome(setMarkers), [controller]);
    return markers;
}
