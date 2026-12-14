import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  isAllowedMainWindowUrl,
  isAllowedPermissionCheck,
  isAllowedPermissionRequest,
  isAllowedSubframeNavigation,
  shouldOpenExternalWindow,
} from "./permissions.mjs";

const prodHtmlPath = path.resolve("/workspace/harbor/apps/web/dist/index.html");
const prodFileUrl = pathToFileURL(prodHtmlPath).href;

test("allows trusted packaged file:// main frame permissions including local-fonts and clipboard", () => {
  for (const permission of [
    "local-fonts",
    "notifications",
    "clipboard-read",
    "clipboard-sanitized-write",
    "clipboard-write",
  ]) {
    for (const requestingOrigin of ["file://", "file:///", "null", ""]) {
      assert.equal(
        isAllowedPermissionCheck({
          permission,
          isMainWindow: true,
          mainFrameUrl: prodFileUrl,
          requestingOrigin,
          details: { isMainFrame: true, requestingUrl: prodFileUrl },
          devUrl: undefined,
          prodHtmlPath,
        }),
        true,
        `expected permission check to allow ${permission} for origin=${requestingOrigin}`,
      );
    }

    assert.equal(
      isAllowedPermissionRequest({
        permission,
        isMainWindow: true,
        mainFrameUrl: prodFileUrl,
        details: { isMainFrame: true, requestingUrl: prodFileUrl },
        devUrl: undefined,
        prodHtmlPath,
      }),
      true,
      `expected permission request to allow ${permission}`,
    );
  }
});

test("enforces dev origin matching in dev mode", () => {
  const devUrl = "http://127.0.0.1:5173";
  assert.equal(isAllowedMainWindowUrl(`${devUrl}/?foo=bar`, { devUrl, prodHtmlPath }), true);
  assert.equal(
    isAllowedPermissionCheck({
      permission: "local-fonts",
      isMainWindow: true,
      mainFrameUrl: `${devUrl}/`,
      requestingOrigin: devUrl,
      details: { isMainFrame: true, requestingUrl: `${devUrl}/` },
      devUrl,
      prodHtmlPath,
    }),
    true,
  );
  assert.equal(
    isAllowedPermissionCheck({
      permission: "local-fonts",
      isMainWindow: true,
      mainFrameUrl: `${devUrl}/`,
      requestingOrigin: "http://127.0.0.1:9999",
      details: { isMainFrame: true, requestingUrl: `${devUrl}/` },
      devUrl,
      prodHtmlPath,
    }),
    false,
  );
});

test("denies child frames, non-main windows, untrusted URLs, and disallowed permissions", () => {
  // Child frame inside main window must be denied even if URL looks right.
  assert.equal(
    isAllowedPermissionCheck({
      permission: "local-fonts",
      isMainWindow: true,
      mainFrameUrl: prodFileUrl,
      requestingOrigin: "file://",
      details: { isMainFrame: false, requestingUrl: prodFileUrl },
      devUrl: undefined,
      prodHtmlPath,
    }),
    false,
  );
  assert.equal(
    isAllowedPermissionRequest({
      permission: "clipboard-read",
      isMainWindow: true,
      mainFrameUrl: prodFileUrl,
      details: { isMainFrame: false, requestingUrl: "harbor-renderer://sequence/index.html" },
      devUrl: undefined,
      prodHtmlPath,
    }),
    false,
  );

  // Missing isMainFrame flag must be denied.
  assert.equal(
    isAllowedPermissionCheck({
      permission: "clipboard-read",
      isMainWindow: true,
      mainFrameUrl: prodFileUrl,
      requestingOrigin: "file://",
      details: {},
      devUrl: undefined,
      prodHtmlPath,
    }),
    false,
  );

  // Wrong file path or non-main window must be denied.
  assert.equal(
    isAllowedPermissionRequest({
      permission: "local-fonts",
      isMainWindow: true,
      mainFrameUrl: "file:///etc/passwd",
      details: { isMainFrame: true, requestingUrl: "file:///etc/passwd" },
      devUrl: undefined,
      prodHtmlPath,
    }),
    false,
  );
  assert.equal(
    isAllowedPermissionCheck({
      permission: "local-fonts",
      isMainWindow: false,
      mainFrameUrl: prodFileUrl,
      requestingOrigin: "file://",
      details: { isMainFrame: true, requestingUrl: prodFileUrl },
      devUrl: undefined,
      prodHtmlPath,
    }),
    false,
  );

  // Unlisted permissions stay denied.
  for (const denied of ["media", "geolocation", "notifications-nonexistent", "camera"]) {
    assert.equal(
      isAllowedPermissionCheck({
        permission: denied,
        isMainWindow: true,
        mainFrameUrl: prodFileUrl,
        requestingOrigin: "file://",
        details: { isMainFrame: true, requestingUrl: prodFileUrl },
        devUrl: undefined,
        prodHtmlPath,
      }),
      false,
    );
  }
});

test("restricts subframe navigation to sandboxed renderers and main-frame PDF raw previews", () => {
  const rawPdfUrl = "http://127.0.0.1:4747/api/sessions/11111111-1111-4111-8111-111111111111/fs/raw?path=doc.pdf";

  assert.equal(
    isAllowedSubframeNavigation({
      url: "harbor-renderer://sequence/index.html",
      isMainFrame: false,
      initiatorUrl: prodFileUrl,
      devUrl: undefined,
      prodHtmlPath,
    }),
    true,
  );
  assert.equal(
    isAllowedSubframeNavigation({
      url: "about:srcdoc",
      isMainFrame: false,
      initiatorUrl: prodFileUrl,
      devUrl: undefined,
      prodHtmlPath,
    }),
    true,
  );
  assert.equal(
    isAllowedSubframeNavigation({
      url: rawPdfUrl,
      isMainFrame: false,
      initiatorUrl: prodFileUrl,
      devUrl: undefined,
      prodHtmlPath,
    }),
    true,
  );
  assert.equal(
    isAllowedSubframeNavigation({
      url: "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
      isMainFrame: false,
      initiatorUrl: rawPdfUrl,
      devUrl: undefined,
      prodHtmlPath,
    }),
    true,
  );

  // Untrusted subframe destinations and subframe-initiated redirects must be blocked.
  for (const [url, initiatorUrl] of [
    ["https://evil.example/", prodFileUrl],
    ["file:///etc/passwd", prodFileUrl],
    ["javascript:alert(1)", prodFileUrl],
    ["http://127.0.0.1:4747/api/projects", prodFileUrl],
    [rawPdfUrl, "https://evil.example/"],
    [rawPdfUrl, rawPdfUrl],
  ]) {
    assert.equal(
      isAllowedSubframeNavigation({
        url,
        isMainFrame: false,
        initiatorUrl,
        devUrl: undefined,
        prodHtmlPath,
      }),
      false,
      `expected subframe navigation to deny url=${url} initiator=${initiatorUrl}`,
    );
  }
});

test("gates window.open external opening by protocol, disposition, referrer, and POST body", () => {
  assert.equal(
    shouldOpenExternalWindow({
      url: "https://example.com/docs",
      disposition: "new-window",
      referrerUrl: prodFileUrl,
      hasPostBody: false,
      devUrl: undefined,
      prodHtmlPath,
    }),
    true,
  );
  assert.equal(
    shouldOpenExternalWindow({
      url: "http://127.0.0.1:8080/",
      disposition: "foreground-tab",
      referrerUrl: "",
      hasPostBody: false,
      devUrl: undefined,
      prodHtmlPath,
    }),
    true,
  );
  assert.equal(
    shouldOpenExternalWindow({
      url: "http://example.com/mr/45",
      disposition: "background-tab",
      referrerUrl: prodFileUrl,
      hasPostBody: false,
      devUrl: undefined,
      prodHtmlPath,
    }),
    true,
  );
  assert.equal(
    shouldOpenExternalWindow({
      url: "https://example.com/noopener-ctrl-click",
      disposition: "background-tab",
      referrerUrl: "",
      hasPostBody: false,
      devUrl: undefined,
      prodHtmlPath,
    }),
    true,
  );

  for (const opts of [
    { url: "https://example.com/", disposition: "other", referrerUrl: prodFileUrl, hasPostBody: false },
    { url: "https://example.com/", disposition: "save-to-disk", referrerUrl: prodFileUrl, hasPostBody: false },
    { url: "https://example.com/", disposition: "new-window", referrerUrl: "https://evil.example/", hasPostBody: false },
    { url: "https://example.com/", disposition: "new-window", referrerUrl: prodFileUrl, hasPostBody: true },
    { url: "file:///etc/passwd", disposition: "new-window", referrerUrl: prodFileUrl, hasPostBody: false },
  ]) {
    assert.equal(
      shouldOpenExternalWindow({ ...opts, devUrl: undefined, prodHtmlPath }),
      false,
    );
  }
});
