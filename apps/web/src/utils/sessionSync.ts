import type { SessionFacts, SessionSummary } from "../generated";

/** Keeps monotonic `facts` within the same PTY generation and accepts newer generations. */
export function mergeMonotonicFacts(
  existing: SessionFacts,
  incoming: SessionFacts,
): SessionFacts {
  if (existing.generation === incoming.generation && existing.seq > incoming.seq) {
    return existing;
  }
  return incoming;
}

export interface MergeSessionSnapshotInput {
  current: SessionSummary[];
  snapshot: SessionSummary[];
  scope?: string;
  request: number;
  initialGenerations: ReadonlyMap<string, string>;
  scopedWatermarks: Readonly<Record<string, number>>;
}

function reconcileSnapshotRow(
  row: SessionSummary,
  live: ReadonlyMap<string, SessionSummary>,
  initialGenerations: ReadonlyMap<string, string>,
): SessionSummary {
  const previous = live.get(row.id);
  if (!previous) return row;
  const facts = previous.facts;
  const advanced =
    row.facts.generation === facts.generation
      ? row.facts.seq < facts.seq
      : initialGenerations.get(row.id) !== facts.generation;
  return advanced ? { ...row, facts } : row;
}

/**
 * Merges a full or scoped HTTP session snapshot into the current list without
 * letting an older full snapshot clobber projects that already applied a newer scoped snapshot.
 */
export function mergeSessionSnapshot({
  current,
  snapshot,
  scope,
  request,
  initialGenerations,
  scopedWatermarks,
}: MergeSessionSnapshotInput): SessionSummary[] {
  const live = new Map(current.map((s) => [s.id, s]));
  const reconcile = (row: SessionSummary) => reconcileSnapshotRow(row, live, initialGenerations);

  if (scope) {
    const others = current.filter((s) => s.project_id !== scope);
    const mergedScope = snapshot.map(reconcile);
    return [...others, ...mergedScope].sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  const fresherProjects = new Set(
    Object.entries(scopedWatermarks)
      .filter(([, appliedReq]) => appliedReq > request)
      .map(([projectId]) => projectId),
  );
  if (fresherProjects.size === 0) {
    return snapshot.map(reconcile);
  }

  const keptFresher = current.filter((s) => fresherProjects.has(s.project_id));
  const mergedNonFresher = snapshot
    .filter((s) => !fresherProjects.has(s.project_id))
    .map(reconcile);
  return [...keptFresher, ...mergedNonFresher].sort((a, b) =>
    a.created_at.localeCompare(b.created_at),
  );
}
