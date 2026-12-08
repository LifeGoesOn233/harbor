import path from "node:path";
import { pathToFileURL } from "node:url";

export const ALLOWED_MAIN_FRAME_PERMISSIONS = new Set([
  "local-fonts",
  "notifications",
  "clipboard-read",
  "clipboard-sanitized-write",
  "clipboard-write",
]);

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
