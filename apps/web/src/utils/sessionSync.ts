import type { SessionFacts, SessionSummary } from "../generated";

const DEFAULT_MAX_SUPERSEDED = 512;

/**
 * Bounded per-workspace memory of PTY generations that have already been replaced.
 * Prevents delayed WS events or slow snapshots from an older generation from reverting
 * a restarted session back to `stopped`/`exited`.
 */
export class SupersededGenerationTracker {
  private readonly keys = new Set<string>();

  constructor(private readonly maxEntries = DEFAULT_MAX_SUPERSEDED) {}

  private static makeKey(sessionId: string, generation: string): string {
    return `${sessionId}\0${generation}`;
  }

  markSuperseded(sessionId: string, generation: string): void {
    if (!sessionId || !generation) return;
    const key = SupersededGenerationTracker.makeKey(sessionId, generation);
    if (this.keys.has(key)) {
      this.keys.delete(key);
    }
    this.keys.add(key);
    while (this.keys.size > this.maxEntries) {
      const oldest = this.keys.values().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
  }

  isSuperseded(sessionId: string, generation: string): boolean {
    if (!sessionId || !generation) return false;
    return this.keys.has(SupersededGenerationTracker.makeKey(sessionId, generation));
  }

  clear(): void {
    this.keys.clear();
  }
}

export interface MergeFactsOptions {
  sessionId?: string;
  superseded?: SupersededGenerationTracker;
}

/** Keeps monotonic `facts` within the same PTY generation and accepts non-superseded newer generations. */
export function mergeMonotonicFacts(
  existing: SessionFacts,
  incoming: SessionFacts,
  opts?: MergeFactsOptions,
): SessionFacts {
  if (existing.generation === incoming.generation) {
    return existing.seq > incoming.seq ? existing : incoming;
  }
  if (opts?.sessionId && opts.superseded?.isSuperseded(opts.sessionId, incoming.generation)) {
    return existing;
  }
  if (opts?.sessionId && opts.superseded) {
    opts.superseded.markSuperseded(opts.sessionId, existing.generation);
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
  deletedSessionWatermarks?: ReadonlyMap<string, number>;
  superseded?: SupersededGenerationTracker;
}

function reconcileSnapshotRow(
  row: SessionSummary,
  live: ReadonlyMap<string, SessionSummary>,
  initialGenerations: ReadonlyMap<string, string>,
  superseded?: SupersededGenerationTracker,
): SessionSummary {
  const previous = live.get(row.id);
  if (!previous) return row;
  const facts = previous.facts;
  if (row.facts.generation === facts.generation) {
    return row.facts.seq < facts.seq ? { ...row, facts } : row;
  }
  if (superseded?.isSuperseded(row.id, row.facts.generation)) {
    return { ...row, facts };
  }
  const advanced = initialGenerations.get(row.id) !== facts.generation;
  if (advanced) {
    superseded?.markSuperseded(row.id, row.facts.generation);
    return { ...row, facts };
  }
  superseded?.markSuperseded(row.id, facts.generation);
  return row;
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
  deletedSessionWatermarks,
  superseded,
}: MergeSessionSnapshotInput): SessionSummary[] {
  const live = new Map(current.map((s) => [s.id, s]));
  const isDeletedAfterRequest = (sessionId: string) =>
    (deletedSessionWatermarks?.get(sessionId) ?? 0) > request;
  const reconcile = (row: SessionSummary) =>
    reconcileSnapshotRow(row, live, initialGenerations, superseded);

  if (scope) {
    const others = current.filter((s) => s.project_id !== scope);
    const mergedScope = snapshot
      .filter((s) => !isDeletedAfterRequest(s.id))
      .map(reconcile);
    return [...others, ...mergedScope].sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  const fresherProjects = new Set(
    Object.entries(scopedWatermarks)
      .filter(([, appliedReq]) => appliedReq > request)
      .map(([projectId]) => projectId),
  );
  const keptFresher = fresherProjects.size > 0
    ? current.filter((s) => fresherProjects.has(s.project_id))
    : [];
  const mergedNonFresher = snapshot
    .filter((s) => !fresherProjects.has(s.project_id) && !isDeletedAfterRequest(s.id))
    .map(reconcile);
  if (fresherProjects.size === 0) {
    return mergedNonFresher;
  }
  return [...keptFresher, ...mergedNonFresher].sort((a, b) =>
    a.created_at.localeCompare(b.created_at),
  );
}
