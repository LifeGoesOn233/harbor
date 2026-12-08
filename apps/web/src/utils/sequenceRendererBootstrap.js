mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  suppressErrorRendering: true,
  theme: "neutral",
  sequence: { useMaxWidth: false },
});

window.addEventListener(
  "message",
  async ({ data, ports }) => {
    const port = ports[0];
    if (!port || !Array.isArray(data)) return;
    for (const [index, source] of data.entries()) {
      try {
        const { svg } = await mermaid.render("sequence" + index, source);
        if (svg.length < 2000000) port.postMessage({ index, svg });
      } catch {
        /* A failed block stays as code; continue with its siblings. */
      }
    }
    port.postMessage("done");
  },
  { once: true },
);
