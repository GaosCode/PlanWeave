import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";
import { useCallback, type MutableRefObject } from "react";

import { checkProjectReadAttempt } from "./projectActiveCanvas";

export const retryProjectCatalog = Symbol("retryProjectCatalog");

export function useProjectCatalogReader(catalogPublication: MutableRefObject<number>) {
  return useCallback(
    async <T>(
      api: DesktopBridgeApi,
      isOwnerCurrent: () => boolean,
      publish: (
        projects: DesktopProjectSummary[],
        isCatalogCurrent: () => boolean
      ) => T | typeof retryProjectCatalog | Promise<T | typeof retryProjectCatalog>
    ) => {
      for (let attempt = 0; isOwnerCurrent(); attempt++) {
        checkProjectReadAttempt(attempt);
        const publication = catalogPublication.current;
        const projects = await api.listProjects();
        if (!isOwnerCurrent()) return;
        const isCatalogCurrent = () => catalogPublication.current === publication;
        if (!isCatalogCurrent()) continue;
        const result = await publish(projects, isCatalogCurrent);
        if (result !== retryProjectCatalog) return result;
      }
    },
    [catalogPublication]
  );
}
