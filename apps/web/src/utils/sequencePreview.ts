// The renderer loads from a sandboxed standalone document (`sandbox="allow-scripts"`)
// with an opaque origin and strict CSP blocking network access. Only the parsed SVG is
// displayed in image mode (never inserted as DOM markup or bound to event handlers).
export function renderSequences(root: HTMLElement, markers: string[], signal: AbortSignal, restoreTop: number) {
  const blocks = markers.flatMap(marker => {
    const pre = root.querySelector<HTMLPreElement>(`pre[data-sequence="${marker}"]`);
    return pre ? [pre] : [];
  });
  let clampedTop = root.scrollTop < restoreTop ? root.scrollTop : null;
  if (!blocks.length) return;
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = "position:fixed;top:0;left:-10000px;visibility:hidden;pointer-events:none";
  const isElectronFile =
    typeof window !== "undefined" &&
    window.location.protocol === "file:" &&
    (window as Window & { __HARBOR_DESKTOP__?: { runtime?: string } }).__HARBOR_DESKTOP__
      ?.runtime === "electron";
  frame.src = isElectronFile
    ? "harbor-renderer://sequence/index.html"
    : new URL("./sequence-renderer/index.html", window.location.href).href;
  const { port1, port2 } = new MessageChannel();
  const timeout = window.setTimeout(stop, 15_000);
  function stop() {
    window.clearTimeout(timeout);
    port1.close();
    port2.close();
    signal.removeEventListener("abort", stop);
    frame.onload = null;
    frame.remove();
  }
  signal.addEventListener("abort", stop, { once: true });
  frame.onload = () => frame.contentWindow?.postMessage(blocks.map(block => block.textContent), "*", [port2]);
  port1.onmessage = async ({ data }) => {
    if (data === "done") return stop();
    const block = blocks[data?.index];
    if (!block || typeof data.svg !== "string" || data.svg.length >= 2_000_000) return;
    const image = new Image();
    image.alt = `Mermaid sequence diagram: ${block.textContent}`;
    try {
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data.svg)}`;
      await image.decode();
      if (signal.aborted || !root.contains(block)) return;
      if (clampedTop !== root.scrollTop) clampedTop = null; // The reader has scrolled.
      block.replaceWith(image);
      if (clampedTop !== null) {
        root.scrollTop = restoreTop;
        clampedTop = root.scrollTop < restoreTop ? root.scrollTop : null;
      }
    } catch { /* The escaped code remains visible if decoding fails. */ }
  };
  document.body.append(frame);
}
