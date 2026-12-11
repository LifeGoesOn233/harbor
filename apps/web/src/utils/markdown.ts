import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { Marked, type Tokens } from "marked";
export { isImagePath, isMarkdownPath } from "./fileTypes";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("plaintext", plaintext);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("shell", shell);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function createMarkdownInstance({ resolveImageSrc, registerSequence }: MarkdownRenderOptions = {}): Marked {
  return new Marked({
    gfm: true,
    breaks: false,
    renderer: {
      code({ text, lang }: Tokens.Code): string {
        const cleanLang = (lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        // Leave unsupported syntax, per-diagram configuration and large inputs as code.
        if (
          cleanLang === "mermaid" && text.length <= 12_000 && text.split(/[;\n]/).length <= 160 &&
          /^\s*(?:%%[^\n]*\n\s*)*sequenceDiagram[\t ]*(?:[;\n]|$)/.test(text) &&
          !(text.includes("%%{") && text.includes("}%%"))
        ) {
          const marker = registerSequence?.();
          if (marker) return `<pre class="md-code-block" data-sequence="${marker}"><code>${escapeHtml(text)}</code></pre>\n`;
        }
        let highlighted: string;
        let langClass = "";
        if (cleanLang && hljs.getLanguage(cleanLang)) {
          highlighted = hljs.highlight(text, { language: cleanLang, ignoreIllegals: true }).value;
          langClass = ` language-${escapeHtml(cleanLang)}`;
        } else {
          highlighted = escapeHtml(text);
        }
        return `<pre class="md-code-block"><code class="hljs${langClass}">${highlighted}</code></pre>\n`;
      },
      image({ href, title, text }: Tokens.Image): string {
        const raw = (href ?? "").trim();
        const resolved = resolveImageSrc ? resolveImageSrc(raw) : raw;
        const alt = text ?? "";
        if (!resolved) {
          return `<span class="md-img-missing" title="${escapeHtml(raw)}">[Image unavailable: ${escapeHtml(alt || raw || "image")}]</span>`;
        }
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
        return `<img src="${escapeHtml(resolved)}" alt="${escapeHtml(alt)}"${titleAttr} data-raw-src="${escapeHtml(raw)}" loading="lazy" />`;
      },
    },
  });
}

export interface MarkdownRenderOptions {
  registerSequence?: () => string | undefined;
  resolveImageSrc?: (rawSrc: string) => string | null;
}

/** Renders Markdown (with GFM tables, highlighted code blocks, and safe image rewriting) into sanitized HTML. */
export function renderMarkdownToSafeHtml(
  markdown: string,
  opts?: MarkdownRenderOptions,
): string {
  try {
    const parser = createMarkdownInstance(opts);
    const rawHtml = parser.parse(markdown, { async: false }) as string;
    return DOMPurify.sanitize(rawHtml, {
      ALLOWED_URI_REGEXP:
        /^(?:(?:https?|mailto|file):|data:image\/(?:png|jpe?g|gif|webp|avif);base64,|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
      ADD_ATTR: ["data-raw-src", "loading"],
    });
  } catch {
    return `<pre class="md-code-block">${escapeHtml(markdown)}</pre>`;
  }
}
