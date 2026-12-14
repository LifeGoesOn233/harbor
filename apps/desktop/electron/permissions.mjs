import path from "node:path";
import { pathToFileURL } from "node:url";

export const ALLOWED_MAIN_FRAME_PERMISSIONS = new Set([
  "local-fonts",
  "notifications",
  "clipboard-read",
  "clipboard-sanitized-write",
  "clipboard-write",
]);

// Chromium reports `disposition: "background-tab"` when window.open() is invoked from
// Ctrl+Click (Linux/Windows) or Cmd+Click (macOS) on terminal/Markdown external links.
const ALLOWED_WINDOW_OPEN_DISPOSITIONS = new Set([
  "foreground-tab",
  "background-tab",
  "new-window",
  "default",
]);
const PDF_VIEWER_EXTENSION_ID = "mhjfbmdgcfjbbpaeojofohoefgiehjai";
const SESSION_RAW_FILE_PATH_RE = /^\/api\/sessions\/[0-9a-f-]{36}\/fs\/raw$/i;

export function isAllowedSubframeNavigation({
  url,
  isMainFrame,
  initiatorUrl,
  devUrl,
  prodHtmlPath,
}) {
  if (isMainFrame) {
    return isAllowedMainWindowUrl(url, { devUrl, prodHtmlPath });
  }
  if (!url || typeof url !== "string") return false;
  if (url === "about:blank" || url === "about:srcdoc") return true;
  try {
    const target = new URL(url);
    if (target.protocol === "harbor-renderer:") {
      return target.hostname === "sequence" && target.pathname === "/index.html";
    }
    if (devUrl && target.origin === new URL(devUrl).origin) {
      return target.pathname === "/sequence-renderer/index.html";
    }
    if (target.protocol === "chrome-extension:" && target.hostname === PDF_VIEWER_EXTENSION_ID) {
      return true;
    }
    if (
      (target.protocol === "http:" || target.protocol === "https:") &&
      SESSION_RAW_FILE_PATH_RE.test(target.pathname)
    ) {
      return !initiatorUrl || isAllowedMainWindowUrl(initiatorUrl, { devUrl, prodHtmlPath });
    }
    return false;
  } catch {
    return false;
  }
}

export function shouldOpenExternalWindow({
  url,
  disposition,
  referrerUrl,
  hasPostBody,
  devUrl,
  prodHtmlPath,
}) {
  if (hasPostBody) return false;
  if (!ALLOWED_WINDOW_OPEN_DISPOSITIONS.has(disposition)) return false;
  if (!url || typeof url !== "string") return false;
  try {
    const target = new URL(url);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return false;
    }
  } catch {
    return false;
  }
  if (typeof referrerUrl === "string" && referrerUrl.length > 0) {
    return isAllowedMainWindowUrl(referrerUrl, { devUrl, prodHtmlPath });
  }
  return true;
}

export function isAllowedMainWindowUrl(rawUrl, { devUrl, prodHtmlPath }) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const target = new URL(rawUrl);
    if (devUrl) {
      return target.origin === new URL(devUrl).origin;
    }
    if (!prodHtmlPath) return false;
    const prodHtmlUrl = pathToFileURL(path.resolve(prodHtmlPath));
    return target.protocol === "file:" && target.pathname === prodHtmlUrl.pathname;
  } catch {
    return false;
  }
}

export function isAllowedPermissionCheck({
  permission,
  isMainWindow,
  mainFrameUrl,
  requestingOrigin,
  details,
  devUrl,
  prodHtmlPath,
}) {
  if (!ALLOWED_MAIN_FRAME_PERMISSIONS.has(permission)) return false;
  if (!isMainWindow) return false;
  // Strictly deny child iframes (including about:blank / srcdoc / harbor-renderer://) and non-document checks.
  if (details?.isMainFrame !== true) return false;
  if (!isAllowedMainWindowUrl(mainFrameUrl, { devUrl, prodHtmlPath })) return false;

  if (details?.requestingUrl && !isAllowedMainWindowUrl(details.requestingUrl, { devUrl, prodHtmlPath })) {
    return false;
  }

  if (typeof requestingOrigin === "string" && requestingOrigin.length > 0) {
    if (devUrl) {
      try {
        if (requestingOrigin !== new URL(devUrl).origin) {
          return false;
        }
      } catch {
        return false;
      }
    } else if (
      requestingOrigin !== "file://" &&
      requestingOrigin !== "file:///" &&
      requestingOrigin !== "null"
    ) {
      return false;
    }
  }

  return true;
}

export function isAllowedPermissionRequest({
  permission,
  isMainWindow,
  mainFrameUrl,
  details,
  devUrl,
  prodHtmlPath,
}) {
  if (!ALLOWED_MAIN_FRAME_PERMISSIONS.has(permission)) return false;
  if (!isMainWindow) return false;
  if (details?.isMainFrame !== true) return false;
  if (!isAllowedMainWindowUrl(mainFrameUrl, { devUrl, prodHtmlPath })) return false;
  if (!details?.requestingUrl) return false;
  return isAllowedMainWindowUrl(details.requestingUrl, { devUrl, prodHtmlPath });
}
