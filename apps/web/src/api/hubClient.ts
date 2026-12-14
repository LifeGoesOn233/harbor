import type {
  AgentPreset,
  ApiError,
  CreateSessionRequest,
  FsListResponse,
  FsPasteImageResponse,
  FsQuickOpenResponse,
  FsReadResponse,
  FsSearchResponse,
  FsWriteRequest,
  FsWriteResponse,
  GitActionResponse,
  GitBranchesResponse,
  GitCheckoutRequest,
  GitCommitRequest,
  GitDiffResponse,
  GitDiscardRequest,
  GitFileLineChangesResponse,
  GitLogResponse,
  GitStageRequest,
  GitStructuredDiffResponse,
  GitSyncRequest,
  HealthResponse,
  PasteSessionRequest,
  PortForwardStatus,
  Project,
  ProjectGitStatusResponse,
  RegisterProjectRequest,
  RuntimeStatusResponse,
  SaveSshHostRequest,
  SessionHistoryResponse,
  SessionSummary,
  SessionTailResponse,
  SshHostEntry,
  UpdateProjectRequest,
  UpdateSessionRequest,
} from "../generated";
import { getActiveDaemonBase } from "./hubProfiles";

export type ApiRequestInit = RequestInit & {
  timeoutMs?: number;
};

async function parseResponseError(res: Response): Promise<Error & { status?: number }> {
  let message = `Request failed (${res.status})`;
  try {
    const err = (await res.json()) as ApiError;
    if (err?.message) message = err.message;
  } catch {
    // ignore non-JSON errors
  }
  const errObj = new Error(message) as Error & { status?: number };
  errObj.status = res.status;
  return errObj;
}

function hasContentTypeHeader(headers?: HeadersInit): boolean {
  if (!headers) return false;
  if (headers instanceof Headers) return headers.has("content-type");
  if (Array.isArray(headers)) {
    return headers.some(([key]) => key.toLowerCase() === "content-type");
  }
  return Object.keys(headers).some((key) => key.toLowerCase() === "content-type");
}

function mergeRequestSignal(
  callerSignal?: AbortSignal | null,
  timeoutMs?: number,
): { signal?: AbortSignal; cleanup: () => void } {
  if (!callerSignal && (!timeoutMs || timeoutMs <= 0)) {
    return { signal: undefined, cleanup: () => {} };
  }
  if (callerSignal && (!timeoutMs || timeoutMs <= 0)) {
    return { signal: callerSignal, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  const timer =
    typeof timeoutMs === "number" && timeoutMs > 0
      ? window.setTimeout(
          () => controller.abort(new DOMException("Request timed out", "TimeoutError")),
          timeoutMs,
        )
      : null;

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== null) window.clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

/** Instantiable HTTP API client for Harbor Hub endpoints with universal AbortSignal & timeout support. */
export class HubApiClient {
  constructor(private readonly getBaseUrl: () => string = getActiveDaemonBase) {}

  get baseUrl(): string {
    return this.getBaseUrl();
  }

  private async requestJson<T>(path: string, init?: ApiRequestInit): Promise<T> {
    const { timeoutMs, signal: callerSignal, headers: callerHeaders, ...rest } = init ?? {};
    const { signal, cleanup } = mergeRequestSignal(callerSignal, timeoutMs);
    const headers: HeadersInit | undefined =
      rest.body !== undefined && !hasContentTypeHeader(callerHeaders)
        ? callerHeaders
          ? callerHeaders instanceof Headers || Array.isArray(callerHeaders)
            ? (() => {
                const merged = new Headers(callerHeaders);
                merged.set("Content-Type", "application/json");
                return merged;
              })()
            : { "Content-Type": "application/json", ...callerHeaders }
          : { "Content-Type": "application/json" }
        : callerHeaders;
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        ...rest,
        ...(headers ? { headers } : {}),
        signal,
      });

      if (!res.ok) {
        throw await parseResponseError(res);
      }

      if (res.status === 204) {
        return undefined as T;
      }
      return (await res.json()) as T;
    } finally {
      cleanup();
    }
  }

  health(timeoutMs = 2500, signal?: AbortSignal): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>("/api/health", { timeoutMs, signal });
  }

  runtimeStatus(signal?: AbortSignal): Promise<RuntimeStatusResponse> {
    return this.requestJson<RuntimeStatusResponse>("/api/runtime/status", { signal });
  }

  listPresets(signal?: AbortSignal): Promise<AgentPreset[]> {
    return this.requestJson<AgentPreset[]>("/api/presets", { signal });
  }

  listProjects(signal?: AbortSignal): Promise<Project[]> {
    return this.requestJson<Project[]>("/api/projects", { signal });
  }

  projectIconUrl(id: string, revision: string): string {
    return `${this.baseUrl}/api/projects/${encodeURIComponent(id)}/icon?rev=${encodeURIComponent(revision)}`;
  }

  setProjectIcon(id: string, png: Blob | null, signal?: AbortSignal): Promise<Project> {
    return this.requestJson<Project>(
      `/api/projects/${encodeURIComponent(id)}/icon`,
      png
        ? { method: "PUT", headers: { "Content-Type": "image/png" }, body: png, signal }
        : { method: "DELETE", signal },
    );
  }

  registerProject(payload: RegisterProjectRequest, signal?: AbortSignal): Promise<Project> {
    return this.requestJson<Project>("/api/projects", {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    });
  }

  updateProject(
    id: string,
    payload: Partial<UpdateProjectRequest>,
    signal?: AbortSignal,
  ): Promise<Project> {
    return this.requestJson<Project>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
      signal,
    });
  }

  reorderProjects(projectIds: string[], signal?: AbortSignal): Promise<void> {
    return this.requestJson<void>("/api/projects/reorder", {
      method: "POST",
      body: JSON.stringify({ project_ids: projectIds }),
      signal,
    });
  }

  deleteProject(id: string, signal?: AbortSignal): Promise<void> {
    return this.requestJson<void>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "DELETE",
      signal,
    });
  }

  listSshHosts(signal?: AbortSignal): Promise<SshHostEntry[]> {
    return this.requestJson<SshHostEntry[]>("/api/ssh/hosts", { signal });
  }

  saveSshHost(payload: SaveSshHostRequest, signal?: AbortSignal): Promise<SshHostEntry> {
    return this.requestJson<SshHostEntry>("/api/ssh/hosts", {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    });
  }

  listSessions(projectId?: string, signal?: AbortSignal): Promise<SessionSummary[]> {
    const qs = projectId ? `?${new URLSearchParams({ project_id: projectId }).toString()}` : "";
    return this.requestJson<SessionSummary[]>(`/api/sessions${qs}`, { signal });
  }

  createSession(payload: CreateSessionRequest, signal?: AbortSignal): Promise<SessionSummary> {
    return this.requestJson<SessionSummary>("/api/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    });
  }

  updateSession(
    id: string,
    payload: Partial<UpdateSessionRequest>,
    signal?: AbortSignal,
  ): Promise<SessionSummary> {
    return this.requestJson<SessionSummary>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
      signal,
    });
  }

  stopSession(id: string, signal?: AbortSignal): Promise<SessionSummary> {
    return this.requestJson<SessionSummary>(`/api/sessions/${encodeURIComponent(id)}/stop`, {
      method: "POST",
      signal,
    });
  }

  restartSession(id: string, resume = false, signal?: AbortSignal): Promise<SessionSummary> {
    return this.requestJson<SessionSummary>(`/api/sessions/${encodeURIComponent(id)}/restart`, {
      method: "POST",
      body: JSON.stringify({ resume }),
      signal,
    });
  }

  deleteSession(id: string, signal?: AbortSignal): Promise<void> {
    return this.requestJson<void>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
      signal,
    });
  }

  pasteSession(id: string, payload: PasteSessionRequest, signal?: AbortSignal): Promise<void> {
    return this.requestJson<void>(`/api/sessions/${encodeURIComponent(id)}/paste`, {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    });
  }

  tailSession(
    id: string,
    opts?: { maxBytes?: number; raw?: boolean; signal?: AbortSignal },
  ): Promise<SessionTailResponse> {
    const params = new URLSearchParams();
    if (opts?.maxBytes !== undefined) params.set("max_bytes", String(opts.maxBytes));
    if (opts?.raw) params.set("strip_ansi", "false");
    const qs = params.toString();
    return this.requestJson<SessionTailResponse>(
      `/api/sessions/${encodeURIComponent(id)}/tail${qs ? `?${qs}` : ""}`,
      { signal: opts?.signal },
    );
  }

  getSessionHistory(id: string, signal?: AbortSignal): Promise<SessionHistoryResponse> {
    return this.requestJson<SessionHistoryResponse>(
      `/api/sessions/${encodeURIComponent(id)}/history`,
      { signal },
    );
  }

  listSessionFiles(
    sessionId: string,
    relPath = "",
    signal?: AbortSignal,
  ): Promise<FsListResponse> {
    const params = new URLSearchParams({ path: relPath });
    return this.requestJson<FsListResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/list?${params.toString()}`,
      { signal },
    );
  }

  readSessionFile(
    sessionId: string,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<FsReadResponse> {
    const params = new URLSearchParams({ path: relPath });
    return this.requestJson<FsReadResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/read?${params.toString()}`,
      { signal },
    );
  }

  quickOpenSessionFiles(
    sessionId: string,
    q = "",
    limit = 80,
    signal?: AbortSignal,
  ): Promise<FsQuickOpenResponse> {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return this.requestJson<FsQuickOpenResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/files?${params.toString()}`,
      { signal },
    );
  }

  searchSessionText(
    sessionId: string,
    q: string,
    opts?: { caseSensitive?: boolean; regex?: boolean; limit?: number; signal?: AbortSignal },
  ): Promise<FsSearchResponse> {
    const params = new URLSearchParams({
      q,
      case_sensitive: String(Boolean(opts?.caseSensitive)),
      regex: String(Boolean(opts?.regex)),
      limit: String(opts?.limit ?? 100),
    });
    return this.requestJson<FsSearchResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/search?${params.toString()}`,
      { signal: opts?.signal },
    );
  }

  writeSessionFile(
    sessionId: string,
    payload: FsWriteRequest,
    signal?: AbortSignal,
  ): Promise<FsWriteResponse> {
    return this.requestJson<FsWriteResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fs/write`,
      {
        method: "POST",
        body: JSON.stringify(payload),
        signal,
      },
    );
  }

  sessionGalleryAssetUrl(sessionId: string, relPath: string): string {
    const params = new URLSearchParams({ path: relPath });
    return `${this.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/fs/gallery-asset?${params}`;
  }

  sessionRawFileUrl(sessionId: string, relPath: string): string {
    const params = new URLSearchParams({ path: relPath });
    return `${this.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/fs/raw?${params.toString()}`;
  }

  async pasteSessionImage(
    sessionId: string,
    blob: Blob,
    signal?: AbortSignal,
  ): Promise<FsPasteImageResponse> {
    const res = await fetch(
      `${this.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/fs/paste-image`,
      {
        method: "POST",
        headers: { "Content-Type": blob.type || "image/png" },
        body: blob,
        signal,
      },
    );
    if (!res.ok) {
      throw await parseResponseError(res);
    }
    return (await res.json()) as FsPasteImageResponse;
  }

  getSessionGitStatus(sessionId: string, signal?: AbortSignal): Promise<ProjectGitStatusResponse> {
    return this.requestJson<ProjectGitStatusResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/status`,
      { signal },
    );
  }

  getSessionGitDiff(
    sessionId: string,
    repo: string,
    file?: string,
    staged = false,
    signal?: AbortSignal,
  ): Promise<GitDiffResponse> {
    const params = new URLSearchParams({ repo, staged: String(staged) });
    if (file) params.set("file", file);
    return this.requestJson<GitDiffResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/diff?${params.toString()}`,
      { signal },
    );
  }

  getSessionGitStructuredDiff(
    sessionId: string,
    repo: string,
    opts?: { file?: string; staged?: boolean; commit?: string; signal?: AbortSignal },
  ): Promise<GitStructuredDiffResponse> {
    const params = new URLSearchParams({
      repo,
      staged: String(Boolean(opts?.staged)),
    });
    if (opts?.file) params.set("file", opts.file);
    if (opts?.commit) params.set("commit", opts.commit);
    return this.requestJson<GitStructuredDiffResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/structured-diff?${params.toString()}`,
      { signal: opts?.signal },
    );
  }

  getSessionFileLineChanges(
    sessionId: string,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<GitFileLineChangesResponse> {
    const params = new URLSearchParams({ path: relPath });
    return this.requestJson<GitFileLineChangesResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/file-changes?${params.toString()}`,
      { signal },
    );
  }

  getSessionGitLog(
    sessionId: string,
    repo: string,
    limit = 12,
    signal?: AbortSignal,
  ): Promise<GitLogResponse> {
    const params = new URLSearchParams({ repo, limit: String(limit) });
    return this.requestJson<GitLogResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/log?${params.toString()}`,
      { signal },
    );
  }

  getSessionGitCommitDiff(
    sessionId: string,
    repo: string,
    commit: string,
    signal?: AbortSignal,
  ): Promise<GitDiffResponse> {
    const params = new URLSearchParams({ repo, commit });
    return this.requestJson<GitDiffResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/commit-diff?${params.toString()}`,
      { signal },
    );
  }

  getSessionGitBranches(
    sessionId: string,
    repo: string,
    signal?: AbortSignal,
  ): Promise<GitBranchesResponse> {
    const params = new URLSearchParams({ repo });
    return this.requestJson<GitBranchesResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/branches?${params.toString()}`,
      { signal },
    );
  }

  stageSessionGit(
    sessionId: string,
    payload: GitStageRequest,
    signal?: AbortSignal,
  ): Promise<GitActionResponse> {
    return this.requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/stage`,
      { method: "POST", body: JSON.stringify(payload), signal },
    );
  }

  unstageSessionGit(
    sessionId: string,
    payload: GitStageRequest,
    signal?: AbortSignal,
  ): Promise<GitActionResponse> {
    return this.requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/unstage`,
      { method: "POST", body: JSON.stringify(payload), signal },
    );
  }

  discardSessionGit(
    sessionId: string,
    payload: GitDiscardRequest,
    signal?: AbortSignal,
  ): Promise<GitActionResponse> {
    return this.requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/discard`,
      { method: "POST", body: JSON.stringify(payload), signal },
    );
  }

  commitSessionGit(
    sessionId: string,
    payload: GitCommitRequest,
    signal?: AbortSignal,
  ): Promise<GitActionResponse> {
    return this.requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/commit`,
      { method: "POST", body: JSON.stringify(payload), signal },
    );
  }

  checkoutSessionGit(
    sessionId: string,
    payload: GitCheckoutRequest,
    signal?: AbortSignal,
  ): Promise<GitActionResponse> {
    return this.requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/checkout`,
      { method: "POST", body: JSON.stringify(payload), signal },
    );
  }

  syncSessionGit(
    sessionId: string,
    payload: GitSyncRequest,
    signal?: AbortSignal,
  ): Promise<GitActionResponse> {
    return this.requestJson<GitActionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git/sync`,
      { method: "POST", body: JSON.stringify(payload), signal },
    );
  }

  listSessionForwards(sessionId: string, signal?: AbortSignal): Promise<PortForwardStatus[]> {
    return this.requestJson<PortForwardStatus[]>(
      `/api/sessions/${encodeURIComponent(sessionId)}/forwards`,
      { signal },
    );
  }

  startSessionForward(
    sessionId: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<PortForwardStatus> {
    return this.requestJson<PortForwardStatus>(
      `/api/sessions/${encodeURIComponent(sessionId)}/forwards/${encodeURIComponent(name)}/start`,
      { method: "POST", signal },
    );
  }

  stopSessionForward(
    sessionId: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<PortForwardStatus> {
    return this.requestJson<PortForwardStatus>(
      `/api/sessions/${encodeURIComponent(sessionId)}/forwards/${encodeURIComponent(name)}/stop`,
      { method: "POST", signal },
    );
  }
}

export const harborApi = new HubApiClient(getActiveDaemonBase);
