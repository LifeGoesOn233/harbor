import { ChevronDown, ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";

interface JsonNodeProps {
  name?: string;
  value: unknown;
  depth: number;
}

function JsonNode({ name, value, depth }: JsonNodeProps) {
  const isArray = Array.isArray(value);
  const isObject = value !== null && typeof value === "object" && !isArray;
  const isBranch = isArray || isObject;
  const [open, setOpen] = useState(depth < 2);

  if (!isBranch) {
    let cls = "json-val-str";
    let rendered = "";
    if (typeof value === "string") {
      rendered = JSON.stringify(value);
      cls = "json-val-str";
    } else if (typeof value === "number") {
      rendered = String(value);
      cls = "json-val-num";
    } else if (typeof value === "boolean") {
      rendered = String(value);
      cls = "json-val-bool";
    } else {
      rendered = "null";
      cls = "json-val-null";
    }
    return (
      <div className="json-leaf" style={{ paddingLeft: 8 + depth * 14 }}>
        {name !== undefined && <span className="json-key">{JSON.stringify(name)}: </span>}
        <span className={cls}>{rendered}</span>
      </div>
    );
  }

  const entries = isArray
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);
  const bracketOpen = isArray ? "[" : "{";
  const bracketClose = isArray ? "]" : "}";

  return (
    <div className="json-branch">
      <button
        type="button"
        className="json-toggle-row"
        style={{ paddingLeft: 4 + depth * 14 }}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {name !== undefined && <span className="json-key">{JSON.stringify(name)}: </span>}
        <span className="json-punct">
          {open
            ? bracketOpen
            : `${bracketOpen} ${entries.length} ${entries.length === 1 ? "item" : "items"} ${bracketClose}`}
        </span>
      </button>
      {open && (
        <>
          {entries.map(([k, v]) => (
            <JsonNode key={k} name={isArray ? undefined : k} value={v} depth={depth + 1} />
          ))}
          <div className="json-leaf" style={{ paddingLeft: 20 + depth * 14 }}>
            <span className="json-punct">{bracketClose}</span>
          </div>
        </>
      )}
    </div>
  );
}

export function JsonTreeView({ content }: { content: string }) {
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, value: JSON.parse(content) as unknown };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [content]);

  if (!parsed.ok) {
    return (
      <div className="empty-state">
        <div className="error-banner">Invalid JSON: {parsed.error}</div>
        <div style={{ fontSize: "var(--ui-text-12)", color: "var(--text-muted)" }}>
          Switch to Source mode to inspect or fix syntax errors.
        </div>
      </div>
    );
  }

  return (
    <div className="json-tree-viewer" data-testid="json-tree-viewer">
      <JsonNode value={parsed.value} depth={0} />
    </div>
  );
}
