import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  isAllowedMainWindowUrl,
  isAllowedPermissionCheck,
  isAllowedPermissionRequest,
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
