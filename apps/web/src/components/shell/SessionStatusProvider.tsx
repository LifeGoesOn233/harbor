import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { useHubStore } from "../../stores/hubStore";
import {
  computeSessionStatus,
  isSessionOffline,
  offlineNodesSetFromKey,
  selectOfflineNodesKey,
} from "../../stores/workbenchSelectors";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import { SessionStatusContext } from "../../utils/sessionStatus";

function sessionResultKey(session: {
  facts: { generation: string; last_turn_outcome?: { id: string } | null };
}): string | undefined {
  const outcome = session.facts.last_turn_outcome;
  return outcome ? `${session.facts.generation}/${outcome.id}` : undefined;
}

function ReadResultsWatcher() {
  const focusedTerminalId = useHubStore((s) => s.focusedTerminalId);
  const wsConnected = useHubStore((s) => s.wsConnected);
  const offlineKey = useHubStore(selectOfflineNodesKey);
  const watched = useHubStore(
    useCallback(
      (s) => (focusedTerminalId ? s.sessions.find((sess) => sess.id === focusedTerminalId) ?? null : null),
      [focusedTerminalId],
    ),
  );

  const resultId = watched?.facts.last_turn_outcome?.id ?? null;
  const generation = watched?.facts.generation ?? null;
  const watchedNode = watched?.node ?? null;
  const key = watched && generation && resultId ? sessionResultKey(watched) : undefined;

  useEffect(() => {
    if (!focusedTerminalId || !key || !watchedNode) return;
    const offlineNodes = offlineNodesSetFromKey(offlineKey);
    if (
      isSessionOffline(
        { node: watchedNode } as Parameters<typeof isSessionOffline>[0],
        wsConnected,
        offlineNodes,
      )
    ) {
      return;
    }

    const acknowledge = () => {
      if (!document.hasFocus() || document.hidden) return;
      useWorkbenchStore.getState().markSessionResultRead(focusedTerminalId, key);
    };
    acknowledge();
    window.addEventListener("focus", acknowledge);
    document.addEventListener("visibilitychange", acknowledge);
    return () => {
      window.removeEventListener("focus", acknowledge);
      document.removeEventListener("visibilitychange", acknowledge);
    };
  }, [focusedTerminalId, key, wsConnected, offlineKey, watchedNode]);

  return null;
}

/**
 * Provides a stable `statusFor(session)` lookup to the workbench without subscribing
 * `App.tsx` to `runtimeStatus` polling or `readResults`.
 */
export function SessionStatusProvider({ children }: { children: ReactNode }) {
  const wsConnected = useHubStore((s) => s.wsConnected);
  const offlineKey = useHubStore(selectOfflineNodesKey);
  const readResults = useWorkbenchStore((s) => s.readResults);

  const offlineNodes = useMemo(() => offlineNodesSetFromKey(offlineKey), [offlineKey]);
  const statusFor = useCallback(
    (session: Parameters<typeof computeSessionStatus>[0]) =>
      computeSessionStatus(session, wsConnected, offlineNodes, readResults),
    [wsConnected, offlineNodes, readResults],
  );

  return (
    <SessionStatusContext.Provider value={statusFor}>
      <ReadResultsWatcher />
      {children}
    </SessionStatusContext.Provider>
  );
}
