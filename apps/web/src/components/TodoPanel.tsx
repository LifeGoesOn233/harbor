import { CheckSquare, ExternalLink, ListTodo, RefreshCw, Send, Square } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { harborApi } from "../api/client";
import type { SessionSummary } from "../generated";

interface TodoItem {
  lineNumber: number;
  rawLine: string;
  prefix: string;
  checked: boolean;
  text: string;
  section: string;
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
  const [todoFiles, setTodoFiles] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [savingLine, setSavingLine] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);

  const canWrite = session.capabilities.fs_write;
  const isStopped = session.facts.process !== "running";

  const discoverAndLoad = useCallback(async () => {
    if (!session.capabilities.fs_list) {
      setTodoFiles([]);
      setSelectedFile("");
      setContent("");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      let candidates: string[] = [];
      if (!session.capabilities.fs_search) {
        const root = await harborApi.listSessionFiles(session.id);
        candidates = root.entries.filter(entry => !entry.is_dir && entry.name === "TODO.md")
          .map(entry => entry.rel_path);
      } else {
        const res = await harborApi.quickOpenSessionFiles(session.id, "todo", 60);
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
      setTodoFiles(candidates);
      if (candidates.length === 0) {
        setSelectedFile("");
        setContent("");
        return;
      }
      const nextTarget =
        selectedFile && candidates.includes(selectedFile) ? selectedFile : candidates[0];
      setSelectedFile(nextTarget);
      const readRes = await harborApi.readSessionFile(session.id, nextTarget);
      setContent(readRes.is_binary ? "" : readRes.content);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setContent("");
    } finally {
      setLoading(false);
    }
  }, [session.id, session.capabilities.fs_list, session.capabilities.fs_search, selectedFile]);

  useEffect(() => {
    void discoverAndLoad();
  }, [session.id, refreshSeq]);

  const loadSpecificFile = async (relPath: string) => {
    setSelectedFile(relPath);
    setLoading(true);
    setError(null);
    try {
      setContent("");
      const res = await harborApi.readSessionFile(session.id, relPath);
      setContent(res.is_binary ? "" : res.content);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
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
    if (!canWrite || !selectedFile || savingLine !== null) return;
    const lines = content.split("\n");
    const idx = item.lineNumber - 1;
    if (idx < 0 || idx >= lines.length) return;
    const nextMark = item.checked ? " " : "x";
    lines[idx] = `${item.prefix}[${nextMark}] ${item.text}`;
    const nextContent = lines.join("\n");
    setSavingLine(item.lineNumber);
    setError(null);
    try {
      await harborApi.writeSessionFile(session.id, {
        path: selectedFile,
        content: nextContent,
      });
      setContent(nextContent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLine(null);
    }
  };

  if (loading && !content) {
    return (
      <div style={{ padding: 12, color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}>
        Scanning for TODO.md…
      </div>
    );
  }

  if (error && !content) {
    return <div className="empty-state">
      <div role="alert" className="error-banner">{error}</div>
      <button type="button" className="mini-toggle-btn" onClick={() => void discoverAndLoad()}>Retry</button>
    </div>;
  }

  if (todoFiles.length === 0) {
    return (
      <div className="empty-state" style={{ padding: "24px 12px" }}>
        <ListTodo size={22} />
        <div>TODO.md not found</div>
        <div style={{ fontSize: "var(--ui-text-11-5)", color: "var(--text-muted)", textAlign: "center" }}>
          Add a <code>TODO.md</code> file in your workspace to track tasks here.
        </div>
        <button type="button" className="mini-toggle-btn" onClick={() => void discoverAndLoad()}>Reload TODO</button>
      </div>
    );
  }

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

      {visibleItems.length === 0 ? (
        <div style={{ padding: "14px 8px", color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}>
          {items.length ? `All ${doneItems.length} checklist items in ${selectedFile} are complete.` : `No checklist items in ${selectedFile}.`}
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
                      disabled={!canWrite || saving}
                      onClick={() => void handleToggleItem(item)}
                      aria-label={
                        item.checked ? `Mark "${label}" incomplete` : `Mark "${label}" complete`
                      }
                      title={canWrite ? "Toggle checkbox in file" : "Read-only over SSH"}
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
