import DOMPurify from "dompurify";
import hljs from "highlight.js";
import { Marked, type Tokens } from "marked";

const MARKDOWN_EXT_RE = /\.(?:md|mdx|markdown)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

export function isMarkdownPath(relPath: string): boolean {
  return MARKDOWN_EXT_RE.test(relPath.trim());
}

export function isImagePath(relPath: string): boolean {
  return IMAGE_EXT_RE.test(relPath.trim());
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function createMarkdownInstance(resolveImageSrc?: (rawSrc: string) => string | null): Marked {
  return new Marked({
    gfm: true,
    breaks: false,
    renderer: {
      code({ text, lang }: Tokens.Code): string {
        const cleanLang = (lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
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
  resolveImageSrc?: (rawSrc: string) => string | null;
}

/** Renders Markdown (with GFM tables, highlighted code blocks, and safe image rewriting) into sanitized HTML. */
export function renderMarkdownToSafeHtml(
  markdown: string,
  opts?: MarkdownRenderOptions,
): string {
  try {
    const parser = createMarkdownInstance(opts?.resolveImageSrc);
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
