export const MAX_HIDDEN_OPEN_TERMINALS = 12;
export const MAX_HIDDEN_CLOSED_TERMINALS = 8;

export interface ComputeMountedTerminalIdsInput {
  /** Prior mounted session IDs in most-recently-used order (head = most recent). */
  prevOrder: readonly string[];
  /** Session IDs currently visible in active panes. */
  visibleIds: ReadonlySet<string>;
  /** Session IDs that still have an open terminal tab in any project layout. */
  openTabSessionIds: ReadonlySet<string>;
  /** Non-archived existing session IDs. */
  aliveActiveIds: ReadonlySet<string>;
  /** Optional filter of hidden sessions worth keeping warm (e.g., live sessions). */
  warmableHiddenIds?: ReadonlySet<string>;
  maxHiddenOpen?: number;
  maxHiddenClosed?: number;
}

/**
 * Keeps mounted xterm portal instances bounded via two-tier MRU eviction:
 * - Visible terminals are always kept and promoted to the front.
 * - Hidden open-tab terminals stay warm up to `maxHiddenOpen` (default 12).
 * - Closed-tab terminals stay warm up to `maxHiddenClosed` (default 8) so single-click
 *   ephemeral previews reopen instantaneously while long-closed sessions free DOM and WS subscriptions cleanly.
 * - When `warmableHiddenIds` is provided, non-warmable (e.g., stopped) hidden sessions are
 *   evicted immediately instead of consuming warm cache slots.
 * - Deleted or archived sessions are evicted immediately.
 */
export function computeMountedTerminalIds({
  prevOrder,
  visibleIds,
  openTabSessionIds,
  aliveActiveIds,
  warmableHiddenIds,
  maxHiddenOpen = MAX_HIDDEN_OPEN_TERMINALS,
  maxHiddenClosed = MAX_HIDDEN_CLOSED_TERMINALS,
}: ComputeMountedTerminalIdsInput): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const id of visibleIds) {
    if (aliveActiveIds.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }

  let hiddenOpenCount = 0;
  let hiddenClosedCount = 0;

  for (const id of prevOrder) {
    if (seen.has(id) || !aliveActiveIds.has(id)) continue;
    if (warmableHiddenIds && !warmableHiddenIds.has(id)) continue;
    if (openTabSessionIds.has(id)) {
      if (hiddenOpenCount < maxHiddenOpen) {
        seen.add(id);
        result.push(id);
        hiddenOpenCount += 1;
      }
    } else if (hiddenClosedCount < maxHiddenClosed) {
      seen.add(id);
      result.push(id);
      hiddenClosedCount += 1;
    }
  }

  return result;
}
