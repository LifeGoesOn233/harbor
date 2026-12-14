import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonProfile } from "../api/client";
import type { HealthResponse } from "../generated";
import { DaemonSwitcherPopover } from "./DaemonSwitcherPopover";

const mocks = vi.hoisted(() => ({
  canStartLocal: true,
  startLocalResult: { ok: true, kind: "ok" } as {
    ok: boolean;
    kind?: string;
    message?: string;
  } | null,
  startLocal: vi.fn(async () => mocks.startLocalResult),
  defaultProfile: { id: "default", name: "Default Hub", url: "http://127.0.0.1:4747" } as DaemonProfile,
  customProfile: { id: "custom-1", name: "Linux Hub", url: "http://100.115.16.112:4747" } as DaemonProfile,
  setActiveDaemonProfile: vi.fn((id: string) =>
    id === "default" ? mocks.defaultProfile : mocks.customProfile,
  ),
}));

vi.mock("../api/client", () => ({
  addDaemonProfile: vi.fn(),
  canStartLocalDesktopDaemon: () => mocks.canStartLocal,
  listDaemonProfiles: () => [mocks.defaultProfile, mocks.customProfile],
  probeDaemonHealth: vi.fn(),
  removeDaemonProfile: vi.fn(),
  setActiveDaemonProfile: mocks.setActiveDaemonProfile,
  startLocalDesktopDaemon: mocks.startLocal,
}));

function makeHealth(): HealthResponse {
  return {
    status: "ok",
    mode: "hub",
    protocol_version: 5,
    version: "0.2.1",
    pid: 123,
    uptime_secs: 5,
    data_dir: "/tmp/harbor",
  };
}

describe("DaemonSwitcherPopover", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.canStartLocal = true;
    mocks.startLocalResult = { ok: true, kind: "ok" };
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("shows Start Local Daemon when offline in Electron and switches to Default Hub on success", async () => {
    const onSelectProfile = vi.fn();
    const onReconnect = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <DaemonSwitcherPopover
          open
          activeProfile={mocks.customProfile}
          health={null}
          errorMessage="Unable to reach Harbor Hub"
          wsConnected={false}
          onSelectProfile={onSelectProfile}
          onReconnect={onReconnect}
          onClose={onClose}
        />,
      );
    });

    const startBtn = container.querySelector('[data-testid="start-local-daemon-btn"]') as HTMLButtonElement | null;
    expect(startBtn).not.toBeNull();

    await act(async () => {
      startBtn!.click();
    });

    expect(mocks.startLocal).toHaveBeenCalledTimes(1);
    expect(mocks.setActiveDaemonProfile).toHaveBeenCalledWith("default");
    expect(onSelectProfile).toHaveBeenCalledWith(mocks.defaultProfile);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("displays inline error when Start Local Daemon fails and hides button in browser or when connected locally", async () => {
    const onSelectProfile = vi.fn();
    const onReconnect = vi.fn();
    const onClose = vi.fn();

    mocks.startLocalResult = {
      ok: false,
      kind: "spawn_failed",
      message: "Failed to launch harbor-daemon: ENOENT",
    };

    await act(async () => {
      root.render(
        <DaemonSwitcherPopover
          open
          activeProfile={mocks.defaultProfile}
          health={null}
          errorMessage="Unable to reach Harbor Hub"
          wsConnected={false}
          onSelectProfile={onSelectProfile}
          onReconnect={onReconnect}
          onClose={onClose}
        />,
      );
    });

    const startBtn = container.querySelector('[data-testid="start-local-daemon-btn"]') as HTMLButtonElement | null;
    await act(async () => {
      startBtn!.click();
    });

    const errBox = container.querySelector('[data-testid="start-local-daemon-error"]');
    expect(errBox?.textContent).toContain("ENOENT");
    expect(onClose).not.toHaveBeenCalled();

    // Connected to local default Hub -> button hidden.
    await act(async () => {
      root.render(
        <DaemonSwitcherPopover
          open
          activeProfile={mocks.defaultProfile}
          health={makeHealth()}
          errorMessage={null}
          wsConnected
          onSelectProfile={onSelectProfile}
          onReconnect={onReconnect}
          onClose={onClose}
        />,
      );
    });
    expect(container.querySelector('[data-testid="start-local-daemon-btn"]')).toBeNull();

    // Browser / HARBOR_REMOTE_HUB mode -> button hidden even when offline.
    mocks.canStartLocal = false;
    await act(async () => {
      root.render(
        <DaemonSwitcherPopover
          open
          activeProfile={mocks.defaultProfile}
          health={null}
          errorMessage="Offline"
          wsConnected={false}
          onSelectProfile={onSelectProfile}
          onReconnect={onReconnect}
          onClose={onClose}
        />,
      );
    });
    expect(container.querySelector('[data-testid="start-local-daemon-btn"]')).toBeNull();
  });
});
