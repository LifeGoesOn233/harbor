export interface CapturedShot {
  file: string;
  title: string;
  viewport: string;
  notes: string;
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function buildGalleryHtml(shots: CapturedShot[]): string {
  const cards = shots
    .map(
      (s) => `
      <article class="card">
        <header class="card-head">
          <div>
            <h2>${escapeHtml(s.title)}</h2>
            <p class="notes">${escapeHtml(s.notes)}</p>
          </div>
          <span class="badge">${escapeHtml(s.viewport)}</span>
        </header>
        <a href="${escapeHtml(s.file)}" target="_blank" rel="noreferrer">
          <img src="${escapeHtml(s.file)}" alt="${escapeHtml(s.title)}" loading="lazy" />
        </a>
        <footer class="card-foot"><code>${escapeHtml(s.file)}</code></footer>
      </article>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Harbor UI Snapshot Gallery</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #0d1117;
        --surface: #151b23;
        --border: #26303d;
        --text: #dce4ee;
        --muted: #8b98a8;
        --accent: #38bdd4;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        padding: 28px;
        background: var(--bg);
        color: var(--text);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      header.page-head {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        margin-bottom: 24px;
        border-bottom: 1px solid var(--border);
        padding-bottom: 14px;
      }
      header.page-head h1 { margin: 0; font-size: 20px; font-weight: 600; }
      header.page-head span { color: var(--muted); font-size: 13px; }
      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(600px, 1fr));
        gap: 20px;
      }
      .card {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 10px;
        overflow: hidden;
        display: flex;
        flex-direction: column;
      }
      .card-head {
        padding: 12px 14px;
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 12px;
        border-bottom: 1px solid var(--border);
      }
      .card-head h2 { margin: 0 0 4px; font-size: 14.5px; color: var(--text); }
      .notes { margin: 0; font-size: 12px; color: var(--muted); }
      .badge {
        font-size: 11px;
        padding: 2px 7px;
        border-radius: 999px;
        border: 1px solid var(--border);
        color: var(--accent);
        white-space: nowrap;
      }
      .card img {
        display: block;
        width: 100%;
        height: auto;
        background: #0a0d12;
      }
      .card-foot {
        padding: 8px 14px;
        border-top: 1px solid var(--border);
        font-size: 11.5px;
        color: var(--muted);
      }
    </style>
  </head>
  <body>
    <header class="page-head">
      <h1>Harbor UI Visual Gallery</h1>
      <span>${shots.length} rendered views · ${escapeHtml(new Date().toISOString())}</span>
    </header>
    <main class="grid">
      ${cards}
    </main>
  </body>
</html>
`;
}
