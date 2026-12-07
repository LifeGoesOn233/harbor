import mermaidBundle from "@mermaid-js/tiny/dist/mermaid.tiny.js?raw";

// Only trusted code enters srcdoc. Project text travels separately over a private port.
// The renderer gets neither Harbor's origin nor network access. Its SVG is displayed
// in image mode (never inserted as markup, navigated to, or bound to event handlers).
const bootstrap = `
mermaid.initialize({startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
  theme: 'neutral', sequence: {useMaxWidth: false}});
window.addEventListener('message', async ({data, ports}) => {
  const port = ports[0];
  for (const [index, source] of data.entries()) {
    try {
      const {svg} = await mermaid.render('sequence' + index, source);
      if (svg.length < 2000000) port.postMessage({index, svg});
    } catch { /* A failed block stays as code; continue with its siblings. */ }
  }
  port.postMessage('done');
}, {once: true});`;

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
  const nonce = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("");
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><body><script nonce="${nonce}">${mermaidBundle.replace(/<\/script/gi, "<\\/script")}\n${bootstrap}</script>`;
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
