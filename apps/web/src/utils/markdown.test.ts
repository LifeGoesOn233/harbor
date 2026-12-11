import { describe, expect, it } from "vitest";
import { renderMarkdownToSafeHtml } from "./markdown";

describe("markdown rendering with highlight.js core", () => {
  it("highlights registered languages and escapes unknown languages", () => {
    const html = renderMarkdownToSafeHtml(
      [
        "```ts",
        "const count: number = 42;",
        "```",
        "",
        "```rust",
        "pub fn answer() -> u32 { 42 }",
        "```",
        "",
        "```toml",
        'version = "0.2.1"',
        "```",
        "",
        "```unknownlang",
        "<script>alert(1)</script>",
        "```",
      ].join("\n"),
    );

    expect(html).toContain('<code class="hljs language-ts">');
    expect(html).toContain("hljs-keyword");
    expect(html).toContain('<code class="hljs language-rust">');
    expect(html).toContain('<code class="hljs language-toml">');
    expect(html).toContain('<code class="hljs">&lt;script&gt;alert(1)&lt;/script&gt;</code>');
    expect(html).not.toContain("<script>");
  });

  it("marks valid mermaid sequenceDiagram blocks and keeps invalid/directive blocks as code", () => {
    let seq = 0;
    const html = renderMarkdownToSafeHtml(
      [
        "```mermaid",
        "sequenceDiagram",
        "  Alice->>Bob: Hello",
        "```",
        "",
        "```mermaid",
        "flowchart TD",
        "  A --> B",
        "```",
        "",
        "```mermaid",
        "%%{init: {'theme': 'dark'}}%%",
        "sequenceDiagram",
        "  A->>B: Skip",
        "```",
      ].join("\n"),
      { registerSequence: () => `seq-${++seq}` },
    );

    expect(seq).toBe(1);
    expect(html).toContain('data-sequence="seq-1"');
    expect(html).toContain("flowchart TD");
    expect(html).not.toContain('data-sequence="seq-2"');
  });
});
