import { CheckSquare, ExternalLink, ListTodo, RefreshCw, Send, Square } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { harborApi } from "../api/client";
import type { SessionSummary } from "../generated";
import { useHubStore } from "../stores/hubStore";

interface TodoItem {
  lineNumber: number;
  rawLine: string;
  prefix: string;
  checked: boolean;
  text: string;
  section: string;
}

interface LoadedTodoDoc {
  workspaceEpoch: number;
  sessionId: string;
  path: string;
  content: string;
  truncated: boolean;
}

interface DocWriteQueueEntry {
  chain: Promise<void>;
  pendingCount: number;
  latestContent: string;
}

interface TodoPanelProps {
  session: SessionSummary;
  refreshSeq?: number;
  onOpenFile: (
    relPath: string,
    opts?: { startLine?: number; endLine?: number; pin?: boolean },
  ) => void;
  onSendToTui: (text: string) => void;
}

const EMPTY_DOC: LoadedTodoDoc = {
  workspaceEpoch: -1,
  sessionId: "",
  path: "",
  content: "",
  truncated: false,
};

function docKey(epoch: number, sessionId: string, relPath: string): string {
  return `${epoch}::${sessionId}::${relPath}`;
}

function parseTodoMarkdown(content: string): TodoItem[] {
  const items: TodoItem[] = [];
  let section = "Tasks";
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const headingMatch = /^\s{0,3}(#{1,4})\s+(.+?)\s*$/.exec(raw);
    if (headingMatch) {
      section = headingMatch[2].replaceAll("`", "").trim() || "Tasks";
      continue;
    }
    const taskMatch = /^(\s*[-*]\s+)\[([ xX])\]\s+(.+?)\s*$/.exec(raw);
    if (taskMatch) {
      items.push({
        lineNumber: i + 1,
        rawLine: raw,
        prefix: taskMatch[1],
        checked: taskMatch[2].toLowerCase() === "x",
        text: taskMatch[3],
        section,
      });
    }
  }
  return items;
}

function cleanTodoLabel(rawText: string): string {
  return rawText
    .replaceAll("**", "")
    .replaceAll("`", "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

export function TodoPanel({ session, refreshSeq = 0, onOpenFile, onSendToTui }: TodoPanelProps) {
  const workspaceEpoch = useHubStore((s) => s.workspaceEpoch);
  const [todoFiles, setTodoFiles] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string>("");
  const [doc, setDoc] = useState<LoadedTodoDoc>(EMPTY_DOC);
  const [loading, setLoading] = useState(false);
  const [savingLineByDoc, setSavingLineByDoc] = useState<Record<string, number | null>>({});
  const [error, setError] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);

  const canWrite = session.capabilities.fs_write;
  const isStopped = session.facts.process !== "running";
  const currentDocKey = selectedFile ? docKey(workspaceEpoch, session.id, selectedFile) : "";
  const docMatchesTarget =
    Boolean(selectedFile) &&
    doc.workspaceEpoch === workspaceEpoch &&
    doc.sessionId === session.id &&
    doc.path === selectedFile;
  const content = docMatchesTarget ? doc.content : "";
  const isTruncated = docMatchesTarget && doc.truncated;
  const savingLine = currentDocKey ? (savingLineByDoc[currentDocKey] ?? null) : null;

  const loadControllerRef = useRef<AbortController | null>(null);
  const writeStateByDocRef = useRef<Map<string, DocWriteQueueEntry>>(new Map());
  const activeDocRef = useRef<{
    workspaceEpoch: number;
    sessionId: string;
    path: string;
    loadRev: number;
    docRev: number;
  }>({
    workspaceEpoch,
    sessionId: session.id,
    path: "",
    loadRev: 0,
    docRev: 0,
  });

  const beginLoadScope = useCallback((nextEpoch: number, nextSessionId: string, nextPath: string) => {
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    const prev = activeDocRef.current;
    const identityChanged =
      prev.workspaceEpoch !== nextEpoch ||
      prev.sessionId !== nextSessionId ||
      prev.path !== nextPath;
    const loadRev = prev.loadRev + 1;
    const docRev = identityChanged ? prev.docRev + 1 : prev.docRev;
    activeDocRef.current = {
      workspaceEpoch: nextEpoch,
      sessionId: nextSessionId,
      path: nextPath,
      loadRev,
      docRev,
    };
    return { loadRev, docRev };
  }, []);

  const waitForPendingWrites = useCallback(
    async (targetKey: string, signal: AbortSignal, loadRev: number): Promise<boolean> => {
      while (true) {
        const pending = writeStateByDocRef.current.get(targetKey);
        if (!pending) return true;
        await pending.chain;
        if (signal.aborted || activeDocRef.current.loadRev !== loadRev) {
          return false;
        }
      }
    },
    [],
  );

  const discoverAndLoad = useCallback(async () => {
    const reqSessionId = session.id;
    const reqEpoch = useHubStore.getState().workspaceEpoch;
    const prev = activeDocRef.current;
    const switchingSessionOrHub =
      prev.sessionId !== reqSessionId || prev.workspaceEpoch !== reqEpoch;
    const initialPath = switchingSessionOrHub ? "" : prev.path;
    const scanScope = beginLoadScope(reqEpoch, reqSessionId, initialPath);
    const controller = new AbortController();
    loadControllerRef.current = controller;

    if (switchingSessionOrHub) {
      setTodoFiles([]);
      setSelectedFile("");
      setDoc(EMPTY_DOC);
    }

    if (!session.capabilities.fs_list) {
      setTodoFiles([]);
      setSelectedFile("");
      setDoc(EMPTY_DOC);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      let candidates: string[] = [];
      if (!session.capabilities.fs_search) {
        const root = await harborApi.listSessionFiles(reqSessionId, "", controller.signal);
        candidates = root.entries
          .filter((entry) => !entry.is_dir && entry.name === "TODO.md")
          .map((entry) => entry.rel_path);
      } else {
        const res = await harborApi.quickOpenSessionFiles(
          reqSessionId,
          "todo",
          60,
          controller.signal,
        );
        candidates = res.files
          .filter((f) => /(^|\/)todo([^/]*)\.md$/i.test(f))
          .sort((a, b) => {
            if (a === "TODO.md") return -1;
            if (b === "TODO.md") return 1;
            const depthA = a.split("/").length;
            const depthB = b.split("/").length;
            return depthA !== depthB ? depthA - depthB : a.localeCompare(b);
          });
      }
      if (controller.signal.aborted || activeDocRef.current.loadRev !== scanScope.loadRev) return;
      setTodoFiles(candidates);
      if (candidates.length === 0) {
        activeDocRef.current.path = "";
        setSelectedFile("");
        setDoc(EMPTY_DOC);
        return;
      }
      const prevSelected = activeDocRef.current.path;
      const nextTarget =
        prevSelected && candidates.includes(prevSelected) ? prevSelected : candidates[0];
      if (nextTarget !== activeDocRef.current.path) {
        activeDocRef.current.path = nextTarget;
        activeDocRef.current.docRev += 1;
      }
      setSelectedFile(nextTarget);

      const targetKey = docKey(reqEpoch, reqSessionId, nextTarget);
      if (!(await waitForPendingWrites(targetKey, controller.signal, scanScope.loadRev))) {
        return;
      }

      const readRes = await harborApi.readSessionFile(reqSessionId, nextTarget, controller.signal);
      if (controller.signal.aborted || activeDocRef.current.loadRev !== scanScope.loadRev) return;
      if (writeStateByDocRef.current.has(targetKey)) return;

      setDoc({
        workspaceEpoch: reqEpoch,
        sessionId: reqSessionId,
        path: nextTarget,
        content: readRes.is_binary ? "" : readRes.content,
        truncated: Boolean(readRes.truncated),
      });
    } catch (err) {
      if (controller.signal.aborted || activeDocRef.current.loadRev !== scanScope.loadRev) return;
      setError(err instanceof Error ? err.message : String(err));
      setDoc(EMPTY_DOC);
    } finally {
      if (!controller.signal.aborted && activeDocRef.current.loadRev === scanScope.loadRev) {
        setLoading(false);
      }
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
    }
  }, [
    session.id,
    session.capabilities.fs_list,
    session.capabilities.fs_search,
    beginLoadScope,
    waitForPendingWrites,
  ]);

  useEffect(() => {
    void discoverAndLoad();
    return () => {
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
      activeDocRef.current.loadRev += 1;
    };
  }, [session.id, refreshSeq, discoverAndLoad]);

  const loadSpecificFile = async (relPath: string) => {
    const reqSessionId = session.id;
    const reqEpoch = useHubStore.getState().workspaceEpoch;
    const { loadRev } = beginLoadScope(reqEpoch, reqSessionId, relPath);
    const controller = new AbortController();
    loadControllerRef.current = controller;

    setSelectedFile(relPath);
    setDoc(EMPTY_DOC);
    setLoading(true);
    setError(null);
    try {
      const targetKey = docKey(reqEpoch, reqSessionId, relPath);
      if (!(await waitForPendingWrites(targetKey, controller.signal, loadRev))) {
        return;
      }
      const res = await harborApi.readSessionFile(reqSessionId, relPath, controller.signal);
      if (
        controller.signal.aborted ||
        activeDocRef.current.loadRev !== loadRev ||
        activeDocRef.current.workspaceEpoch !== reqEpoch ||
        activeDocRef.current.sessionId !== reqSessionId ||
        activeDocRef.current.path !== relPath
      ) {
        return;
      }
      if (writeStateByDocRef.current.has(targetKey)) return;
      setDoc({
        workspaceEpoch: reqEpoch,
        sessionId: reqSessionId,
        path: relPath,
        content: res.is_binary ? "" : res.content,
        truncated: Boolean(res.truncated),
      });
    } catch (err) {
      if (
        controller.signal.aborted ||
        activeDocRef.current.loadRev !== loadRev ||
        activeDocRef.current.workspaceEpoch !== reqEpoch ||
        activeDocRef.current.sessionId !== reqSessionId ||
        activeDocRef.current.path !== relPath
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (
        !controller.signal.aborted &&
        activeDocRef.current.loadRev === loadRev &&
        activeDocRef.current.workspaceEpoch === reqEpoch &&
        activeDocRef.current.sessionId === reqSessionId &&
        activeDocRef.current.path === relPath
      ) {
        setLoading(false);
      }
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
    }
  };

  const items = useMemo(() => parseTodoMarkdown(content), [content]);
  const openItems = useMemo(() => items.filter((it) => !it.checked), [items]);
  const doneItems = useMemo(() => items.filter((it) => it.checked), [items]);
  const visibleItems = showDone ? items : openItems;

  const sections = useMemo(() => {
    const grouped = new Map<string, TodoItem[]>();
    for (const item of visibleItems) {
      const list = grouped.get(item.section) ?? [];
      list.push(item);
      grouped.set(item.section, list);
    }
    return Array.from(grouped.entries());
  }, [visibleItems]);

  const handleToggleItem = async (item: TodoItem) => {
    if (!canWrite || isTruncated || !docMatchesTarget) return;
    const targetSessionId = session.id;
    const targetPath = selectedFile;
    const targetEpoch = workspaceEpoch;
    const targetKey = docKey(targetEpoch, targetSessionId, targetPath);
    const targetDocRev = activeDocRef.current.docRev;

    let queueEntry = writeStateByDocRef.current.get(targetKey);
    if (!queueEntry) {
      queueEntry = {
        chain: Promise.resolve(),
        pendingCount: 0,
        latestContent: doc.content,
      };
      writeStateByDocRef.current.set(targetKey, queueEntry);
    }
    queueEntry.pendingCount += 1;
    setSavingLineByDoc((prev) => ({ ...prev, [targetKey]: item.lineNumber }));
    setError(null);

    const runToggle = queueEntry.chain.then(async () => {
      if (useHubStore.getState().workspaceEpoch !== targetEpoch) return;
      const lines = queueEntry.latestContent.split("\n");
      const idx = item.lineNumber - 1;
      if (idx < 0 || idx >= lines.length) return;
      const nextMark = lines[idx] && /^(\s*[-*]\s+)\[([ xX])\]/.exec(lines[idx])?.[2].toLowerCase() === "x"
        ? " "
        : "x";
      lines[idx] = `${item.prefix}[${nextMark}] ${item.text}`;
      const nextContent = lines.join("\n");

      try {
        if (useHubStore.getState().workspaceEpoch !== targetEpoch) return;
        await harborApi.writeSessionFile(targetSessionId, {
          path: targetPath,
          content: nextContent,
        });
        queueEntry.latestContent = nextContent;
        const stillSameDoc =
          activeDocRef.current.workspaceEpoch === targetEpoch &&
          activeDocRef.current.sessionId === targetSessionId &&
          activeDocRef.current.path === targetPath &&
          activeDocRef.current.docRev === targetDocRev &&
          useHubStore.getState().workspaceEpoch === targetEpoch;
        if (stillSameDoc) {
          setDoc({
            workspaceEpoch: targetEpoch,
            sessionId: targetSessionId,
            path: targetPath,
            content: nextContent,
            truncated: false,
          });
        }
      } catch (err) {
        const stillSameDoc =
          activeDocRef.current.workspaceEpoch === targetEpoch &&
          activeDocRef.current.sessionId === targetSessionId &&
          activeDocRef.current.path === targetPath &&
          activeDocRef.current.docRev === targetDocRev &&
          useHubStore.getState().workspaceEpoch === targetEpoch;
        if (stillSameDoc) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        queueEntry.pendingCount -= 1;
        if (queueEntry.pendingCount <= 0) {
          if (writeStateByDocRef.current.get(targetKey) === queueEntry) {
            writeStateByDocRef.current.delete(targetKey);
          }
          setSavingLineByDoc((prev) => {
            if (!(targetKey in prev)) return prev;
            const next = { ...prev };
            delete next[targetKey];
            return next;
          });
        }
      }
    });

    queueEntry.chain = runToggle;
    await runToggle;
  };

  if (loading && !content) {
    return (
      <div style={{ padding: 12, color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}>
        Scanning for TODO.md…
      </div>
    );
  }

  if (error && !content) {
    return (
      <div className="empty-state">
        <div role="alert" className="error-banner">{error}</div>
        <button type="button" className="mini-toggle-btn" onClick={() => void discoverAndLoad()}>
          Retry
        </button>
      </div>
    );
  }

  if (todoFiles.length === 0) {
    return (
      <div className="empty-state" style={{ padding: "24px 12px" }}>
        <ListTodo size={22} />
        <div>TODO.md not found</div>
        <div style={{ fontSize: "var(--ui-text-11-5)", color: "var(--text-muted)", textAlign: "center" }}>
          Add a <code>TODO.md</code> file in your workspace to track tasks here.
        </div>
        <button type="button" className="mini-toggle-btn" onClick={() => void discoverAndLoad()}>
          Reload TODO
        </button>
      </div>
    );
  }

  const canToggle = canWrite && !isTruncated && docMatchesTarget;

  return (
    <div className="todo-panel" data-testid="todo-panel">
      <div className="todo-panel-head">
        {todoFiles.length > 1 ? (
          <select
            className="select todo-file-select"
            value={selectedFile}
            onChange={(e) => void loadSpecificFile(e.target.value)}
            aria-label="Select TODO markdown file"
          >
            {todoFiles.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        ) : (
          <button
            type="button"
            className="todo-file-link"
            onClick={() => onOpenFile(selectedFile)}
            title={`Open ${selectedFile}`}
          >
            <ListTodo size={12} color="var(--accent)" />
            <span className="tree-name">{selectedFile}</span>
            <ExternalLink size={10} />
          </button>
        )}
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          <span className="tag" title={`${openItems.length} open · ${doneItems.length} completed`}>
            {openItems.length} open
          </span>
          {doneItems.length > 0 && (
            <button
              type="button"
              className={`mini-toggle-btn ${showDone ? "active" : ""}`}
              style={{ fontSize: "var(--ui-text-10-5)", padding: "2px 6px" }}
              onClick={() => setShowDone((v) => !v)}
              title="Show or hide completed tasks"
            >
              {showDone ? "All" : `+${doneItems.length} done`}
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            style={{ padding: 3 }}
            onClick={() => void discoverAndLoad()}
            title="Reload TODO.md"
            aria-label="Reload TODO"
          >
            <RefreshCw size={11} className={loading ? "spin-icon" : ""} />
          </button>
        </div>
      </div>

      {error && (
        <div className="error-banner" style={{ marginBottom: 6 }}>
          {error}
        </div>
      )}

      {isTruncated && (
        <div
          className="error-banner"
          data-testid="todo-truncated-notice"
          style={{ marginBottom: 6, fontSize: "var(--ui-text-11-5)" }}
        >
          This file exceeds the preview size limit and is shown read-only to prevent truncating later lines. Open it in the editor to modify tasks.
        </div>
      )}

      {visibleItems.length === 0 ? (
        <div style={{ padding: "14px 8px", color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}>
          {items.length
            ? `All ${doneItems.length} checklist items in ${selectedFile} are complete.`
            : `No checklist items in ${selectedFile}.`}
        </div>
      ) : (
        <div className="todo-sections">
          {sections.map(([sectionName, sectionItems]) => (
            <div key={sectionName} className="todo-section">
              <div className="todo-section-title">{sectionName}</div>
              {sectionItems.map((item) => {
                const label = cleanTodoLabel(item.text);
                const saving = savingLine === item.lineNumber;
                return (
                  <div
                    key={item.lineNumber}
                    className={`todo-item-row ${item.checked ? "checked" : ""}`}
                  >
                    <button
                      type="button"
                      className="icon-btn todo-check-btn"
                      disabled={!canToggle || saving}
                      onClick={() => void handleToggleItem(item)}
                      aria-label={
                        item.checked ? `Mark "${label}" incomplete` : `Mark "${label}" complete`
                      }
                      title={
                        isTruncated
                          ? "Read-only: file was truncated at preview limit"
                          : canWrite
                            ? "Toggle checkbox in file"
                            : "Read-only workspace"
                      }
                    >
                      {item.checked ? (
                        <CheckSquare size={13} color="var(--status-ok)" />
                      ) : (
                        <Square size={13} />
                      )}
                    </button>
                    <button
                      type="button"
                      className="todo-item-text"
                      onClick={() =>
                        onOpenFile(selectedFile, {
                          startLine: item.lineNumber,
                          endLine: item.lineNumber,
                        })
                      }
                      onDoubleClick={() =>
                        onOpenFile(selectedFile, {
                          startLine: item.lineNumber,
                          endLine: item.lineNumber,
                          pin: true,
                        })
                      }
                      title={`${selectedFile}#L${item.lineNumber}`}
                    >
                      {label}
                    </button>
                    {!isStopped && (
                      <button
                        type="button"
                        className="icon-btn todo-send-btn"
                        onClick={() =>
                          onSendToTui(
                            `请处理 TODO (@${selectedFile}#L${item.lineNumber}): ${label} `,
                          )
                        }
                        title={`Send task to active TUI (@${selectedFile}#L${item.lineNumber})`}
                        aria-label={`Send TODO line ${item.lineNumber} to TUI`}
                      >
                        <Send size={10} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
