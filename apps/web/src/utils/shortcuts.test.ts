import { describe, expect, it } from "vitest";
import {
  formatCombo,
  formatShortcut,
  matchCombo,
  matchGlobalShortcut,
  shouldBypassTerminalKeyEvent,
} from "./shortcuts";

function makeKeyEvent(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  return new KeyboardEvent("keydown", init);
}

describe("shortcuts", () => {
  it("never intercepts bare Ctrl+A..Z on Linux/Windows so shell, tmux, and TUIs receive them", () => {
    for (const key of ["a", "b", "c", "e", "f", "j", "k", "n", "p", "r", "w"]) {
      const ev = makeKeyEvent({ key, ctrlKey: true });
      expect(matchGlobalShortcut(ev, false)).toBeNull();
      expect(shouldBypassTerminalKeyEvent(ev, false)).toBe(false);
    }
  });

  it("matches Linux/Windows workbench shortcuts", () => {
    expect(matchGlobalShortcut(makeKeyEvent({ key: "K", ctrlKey: true, shiftKey: true }), false)).toBe(
      "commandPalette",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "O", ctrlKey: true, shiftKey: true }), false)).toBe(
      "quickOpen",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "P", ctrlKey: true, shiftKey: true }), false)).toBe(
      "workspaceSearch",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "F", ctrlKey: true, shiftKey: true }), false)).toBe(
      "terminalSearch",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "M", ctrlKey: true, shiftKey: true }), false)).toBe(
      "maximizeStage",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "a", altKey: true }), false)).toBe("nextApproval");
    expect(matchGlobalShortcut(makeKeyEvent({ key: ",", ctrlKey: true }), false)).toBe("settings");
    expect(matchGlobalShortcut(makeKeyEvent({ key: "=", ctrlKey: true }), false)).toBe("zoomIn");
    expect(
      matchGlobalShortcut(makeKeyEvent({ key: "+", ctrlKey: true, shiftKey: true }), false),
    ).toBe("zoomIn");
    expect(matchGlobalShortcut(makeKeyEvent({ key: "-", ctrlKey: true }), false)).toBe("zoomOut");
    expect(matchGlobalShortcut(makeKeyEvent({ key: "0", ctrlKey: true }), false)).toBe("zoomReset");
    expect(shouldBypassTerminalKeyEvent(makeKeyEvent({ key: "K", ctrlKey: true, shiftKey: true }), false)).toBe(
      true,
    );
  });

  it("matches macOS Cmd shortcuts and keeps Ctrl keys for terminal", () => {
    expect(matchGlobalShortcut(makeKeyEvent({ key: "k", metaKey: true }), true)).toBe("commandPalette");
    expect(matchGlobalShortcut(makeKeyEvent({ key: "p", metaKey: true }), true)).toBe("quickOpen");
    expect(matchGlobalShortcut(makeKeyEvent({ key: "b", metaKey: true }), true)).toBe(
      "toggleLeftSidebar",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "j", metaKey: true }), true)).toBe(
      "toggleRightSidebar",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "e", metaKey: true }), true)).toBe(
      "togglePreviewStage",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "P", metaKey: true, shiftKey: true }), true)).toBe(
      "workspaceSearch",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "+", metaKey: true, shiftKey: true }), true)).toBe(
      "zoomIn",
    );
    expect(matchGlobalShortcut(makeKeyEvent({ key: "c", ctrlKey: true }), true)).toBeNull();
  });

  it("formats macOS and non-macOS shortcuts deterministically", () => {
    expect(formatShortcut("commandPalette", false)).toBe("Ctrl+Shift+K");
    expect(formatShortcut("commandPalette", true)).toBe("⌘K");
    expect(formatShortcut("toggleLeftSidebar", false)).toBe("");
    expect(formatShortcut("toggleLeftSidebar", true)).toBe("⌘B");
    expect(formatCombo({ key: " ", ctrl: true, alt: true }, false)).toBe("Ctrl+Alt+Space");
    expect(matchCombo(makeKeyEvent({ key: "x" }), null)).toBe(false);
  });
});
