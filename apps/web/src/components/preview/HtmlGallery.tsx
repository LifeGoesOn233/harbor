import type { DefaultTreeAdapterMap } from "parse5";
import { useEffect, useState } from "react";
import { harborApi } from "../../api/client";

const tags = new Set(("html head body a abbr article aside b blockquote br caption code col colgroup dd del details div dl dt em " +
  "figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img kbd li main mark nav ol p picture pre s section small span " +
  "strong sub summary sup table tbody td th thead time tr ul").split(" "));
const attributes = new Set("alt class colspan dir height id lang open rowspan style title width".split(" "));
const imagePath = /\.(?:avif|bmp|gif|ico|jpe?g|png|webp)$/i;
const policy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

function relativePath(reference: string, from: string) {
  let path: string;
  try {
    path = decodeURIComponent(reference.trim().split(/[?#]/, 1)[0]);
  } catch {
    return null;
  }
  if (!path || /^\/|[:\\\x00-\x1f]/.test(path)) return null;
  const parts = from.replaceAll("\\", "/").split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

interface GalleryProps { sessionId: string; path: string; content: string }

async function galleryDocument({ sessionId, path, content }: GalleryProps, signal: AbortSignal, show: (html: string) => void) {
  // Parse as data. No project node is ever created in the workbench document.
  const { parse, serialize, defaultTreeAdapter: tree } = await import("parse5");
  signal.throwIfAborted();
  const doc = parse(content);
  const jobs: Array<() => Promise<void>> = [];
  const cache = new Map<string, Blob>();
  let remainingBytes = 32 * 1024 * 1024;
  let remainingRequests = 128;
  const resourceSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);

  async function load(asset: string, css: boolean) {
    if (remainingRequests-- <= 0 || resourceSignal.aborted) return null;
    const response = await fetch(harborApi.sessionGalleryAssetUrl(sessionId, asset), {
      signal: AbortSignal.any([resourceSignal, AbortSignal.timeout(8000)]), redirect: "error", referrerPolicy: "no-referrer",
    });
    const type = response.headers.get("Content-Type")?.split(";")[0] ?? "";
    const limit = Math.min(remainingBytes, css ? 512 * 1024 : 10 * 1024 * 1024);
    if (!response.ok || !response.body || Number(response.headers.get("Content-Length")) > limit ||
        !(css ? type === "text/plain" : /^image\/(avif|bmp|gif|jpeg|png|webp|x-icon)$/.test(type))) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    const chunks: ArrayBuffer[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value.slice().buffer);
    }
    return new Blob(chunks, { type });
  }

  async function asset(resolved: string | null, css = false) {
    if (!resolved || !(css ? /\.css$/i : imagePath).test(resolved) || remainingBytes <= 0) return "";
    try {
      const blob = cache.get(resolved) ?? await load(resolved, css);
      if (!blob || blob.size > remainingBytes) return "";
      cache.set(resolved, blob);
      // Every use occupies space in the serialized frame, even if fetched only once.
      remainingBytes -= blob.size;
      return css ? blob.text() : dataUrl(blob);
    } catch {
      signal.throwIfAborted();
      return "";
    }
  }

  let importsLeft = 64;
  async function rewriteStyle(css: string, from: string, ancestors: string[] = [from]): Promise<string> {
    // Inline simple project imports and image URLs. CSP independently blocks network URLs,
    // including escaped CSS and functions this substitution doesn't recognize.
    const refs = /@import\s+(?:url\(\s*([^)]+?)\s*\)|("[^"]*"|'[^']*'))\s*;|url\(\s*(?:"([^"]*)"|'([^']*)'|([^()'"\s]*))\s*\)/gi;
    const pieces: string[] = [];
    let end = 0;
    for (const match of css.matchAll(refs)) {
      pieces.push(css.slice(end, match.index));
      const imported = match[1] ?? match[2];
      if (imported !== undefined) {
        const path = relativePath(imported.replace(/^(['"])(.*)\1$/, "$2"), from);
        if (path && !ancestors.includes(path) && ancestors.length < 8 && importsLeft-- > 0) {
          pieces.push(await rewriteStyle(await asset(path, true), path, [...ancestors, path]));
        }
      } else {
        const path = relativePath(match[3] ?? match[4] ?? match[5], from);
        pieces.push(`url("${await asset(path)}")`);
      }
      end = match.index + match[0].length;
    }
    return pieces.join("") + css.slice(end);
  }

  function sanitize(parent: DefaultTreeAdapterMap["parentNode"], depth: number) {
    parent.childNodes = parent.childNodes.filter(el => {
      if (!tree.isElementNode(el)) return tree.isTextNode(el);
      if (depth > 128 || el.namespaceURI !== "http://www.w3.org/1999/xhtml") return false;
      const attr = (name: string) => el.attrs.find(a => a.name === name)?.value;
      const tag = el.tagName;
      if (tag === "style" || (tag === "link" && attr("rel")?.toLowerCase() === "stylesheet")) {
        const base = tag === "link" ? relativePath(attr("href") ?? "", path) : path;
        const text = el.childNodes.filter(tree.isTextNode).map(n => n.value).join("");
        el.nodeName = el.tagName = "style";
        el.attrs = el.attrs.filter(a => a.name === "media");
        el.childNodes = [];
        const setCss = (css: string) => {
          el.childNodes = [];
          tree.insertText(el, css.replaceAll("<", "\\3c "));
        };
        setCss(text);
        if (base) jobs.push(async () => setCss(await rewriteStyle(tag === "link" ? await asset(base, true) : text, base)));
        return true;
      }
      if (!tags.has(tag)) return false;
      const src = attr("src");
      // The html start tag precedes the frame's CSP meta. Keep its attributes passive.
      el.attrs = tag === "head" ? [] : el.attrs.filter(a => attributes.has(a.name) && !(tag === "html" && a.name === "style"));
      const inline = el.attrs.find(a => a.name === "style");
      if (inline) jobs.push(async () => { inline.value = await rewriteStyle(inline.value, path); });
      if (tag === "img" && src) jobs.push(async () => {
        const value = await asset(relativePath(src, path));
        if (value) el.attrs.push({ name: "src", value });
      });
      sanitize(el, depth + 1);
      return true;
    });
  }

  sanitize(doc, 0);
  const html = doc.childNodes.find(tree.isElementNode);
  const head = html?.childNodes.find(el => tree.isElementNode(el) && el.tagName === "head");
  if (!head || !tree.isElementNode(head)) throw new Error("Missing HTML head");
  const meta = tree.createElement("meta", head.namespaceURI, [
    { name: "http-equiv", value: "Content-Security-Policy" }, { name: "content", value: policy },
  ]);
  head.childNodes.unshift(meta);
  meta.parentNode = head;
  const publish = () => {
    signal.throwIfAborted();
    show("<!doctype html>" + serialize(doc));
  };
  publish(); // Captions and inline layout are readable while node resources are in flight.
  for (const job of jobs) {
    signal.throwIfAborted();
    await job();
  }
  if (jobs.length) publish();
}

export function HtmlGallery({ sessionId, path, content }: GalleryProps) {
  const [page, setPage] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setPage("");
    setFailed(false);
    void galleryDocument({ sessionId, path, content }, controller.signal, setPage).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [sessionId, path, content]);
  if (!page) return <div className="empty-state" role="status">{failed ? "Unable to render HTML preview" : "Loading HTML preview…"}</div>;
  return <iframe className="html-gallery-frame" title="Static HTML preview" sandbox="" referrerPolicy="no-referrer" srcDoc={page} />;
}
