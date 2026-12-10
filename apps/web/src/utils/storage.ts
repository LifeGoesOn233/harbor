export function workbenchLayoutsKey(scope = ""): string {
  return `harbor.workbenchLayouts.v3${scope}`;
}

export function sessionPreviewsKey(scope = ""): string {
  return `harbor.sessionPreviews.v1${scope}`;
}

export function collapsedProjectPrefix(scope = ""): string {
  return `harbor.collapsedProject.v1:${scope ? encodeURIComponent(scope) : "default"}:`;
}

export function readResultsKey(scope = ""): string {
  return `harbor.readResults:${scope || "default"}`;
}

/**
 * Loads collapsed project IDs for `scope`. When `scope === ""` (Default Hub), migrates any
 * legacy `harbor.collapsedProject.v1:${encodeURIComponent(legacyOrigin)}:` entries on first read.
 */
export function loadCollapsedProjects(scope = "", legacyOrigin?: string): Record<string, boolean> {
  if (typeof window === "undefined") return {};
  const result: Record<string, boolean> = {};
  const prefix = collapsedProjectPrefix(scope);
  const legacyPrefix =
    !scope && legacyOrigin ? `harbor.collapsedProject.v1:${encodeURIComponent(legacyOrigin)}:` : null;
  try {
    const toMigrate: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key) continue;
      if (key.startsWith(prefix)) {
        const id = key.slice(prefix.length);
        if (id) result[id] = true;
      } else if (legacyPrefix && legacyPrefix !== prefix && key.startsWith(legacyPrefix)) {
        const id = key.slice(legacyPrefix.length);
        if (id) toMigrate.push(id);
      }
    }
    for (const id of toMigrate) {
      result[id] = true;
      try {
        window.localStorage.setItem(`${prefix}${id}`, "1");
        window.localStorage.removeItem(`${legacyPrefix}${id}`);
      } catch {
        // ignore storage quota errors during migration
      }
    }
  } catch {
    // Browser storage is optional.
  }
  return result;
}

export function setCollapsedProject(scope: string, projectId: string, collapsed: boolean): void {
  if (typeof window === "undefined") return;
  const key = `${collapsedProjectPrefix(scope)}${projectId}`;
  try {
    if (collapsed) {
      window.localStorage.setItem(key, "1");
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Keep folding usable when browser storage is unavailable.
  }
}

export function loadReadResults(scope = ""): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(readResultsKey(scope)) ?? "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored)
      ? (stored as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

export function saveReadResults(scope: string, read: Record<string, string>): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(readResultsKey(scope), JSON.stringify(read));
  } catch {
    // Storage is optional.
  }
}

/** Removes all persisted layout, preview, and collapse keys tied to a deleted project. */
export function cleanupProjectStorage(
  scope: string,
  projectId: string,
  orphanedSessionIds: readonly string[],
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(`${collapsedProjectPrefix(scope)}${projectId}`);
  } catch {
    // ignore
  }
  try {
    const layoutKey = workbenchLayoutsKey(scope);
    const rawLayouts = window.localStorage.getItem(layoutKey);
    if (rawLayouts) {
      const parsed = JSON.parse(rawLayouts) as Record<string, unknown> | null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && projectId in parsed) {
        delete parsed[projectId];
        window.localStorage.setItem(layoutKey, JSON.stringify(parsed));
      }
    }
  } catch {
    // ignore
  }
  if (orphanedSessionIds.length > 0) {
    try {
      const prevKey = sessionPreviewsKey(scope);
      const rawPrevs = window.localStorage.getItem(prevKey);
      if (rawPrevs) {
        const parsed = JSON.parse(rawPrevs) as Record<string, unknown> | null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          let changed = false;
          for (const sid of orphanedSessionIds) {
            if (sid in parsed) {
              delete parsed[sid];
              changed = true;
            }
          }
          if (changed) {
            window.localStorage.setItem(prevKey, JSON.stringify(parsed));
          }
        }
      }
    } catch {
      // ignore
    }
  }
}
