import { describe, expect, it } from "vitest";
import { parseSshTargetInput } from "./sshTarget";

describe("parseSshTargetInput", () => {
  it("returns null for empty or flag-only input", () => {
    expect(parseSshTargetInput("")).toBeNull();
    expect(parseSshTargetInput("   ")).toBeNull();
    expect(parseSshTargetInput("ssh -t")).toBeNull();
  });

  it("parses simple SSH host aliases as non-direct targets", () => {
    expect(parseSshTargetInput("dev-box")).toEqual({
      host: "dev-box",
      user: undefined,
      port: undefined,
      identityFile: undefined,
      suggestedAlias: "dev-box",
      isCommandOrDirect: false,
    });
  });

  it("parses user@host and user@host:port targets", () => {
    expect(parseSshTargetInput("alice@gpu.example.com")).toEqual({
      host: "gpu.example.com",
      user: "alice",
      port: undefined,
      identityFile: undefined,
      suggestedAlias: "gpu",
      isCommandOrDirect: true,
    });

    expect(parseSshTargetInput("alice@10.0.0.5:2222")).toEqual({
      host: "10.0.0.5",
      user: "alice",
      port: 2222,
      identityFile: undefined,
      suggestedAlias: "10",
      isCommandOrDirect: true,
    });
  });

  it("parses IPv6 bracketed hosts with and without ports", () => {
    expect(parseSshTargetInput("root@[::1]:2222")).toEqual({
      host: "::1",
      user: "root",
      port: 2222,
      identityFile: undefined,
      suggestedAlias: "-1",
      isCommandOrDirect: true,
    });

    expect(parseSshTargetInput("[fd00::1]")).toEqual({
      host: "fd00::1",
      user: undefined,
      port: undefined,
      identityFile: undefined,
      suggestedAlias: "fd00--1",
      isCommandOrDirect: true,
    });
  });

  it("parses full ssh CLI strings with -p, -i, -l, and quotes", () => {
    expect(
      parseSshTargetInput('ssh -t -p 2222 -i "~/.ssh/id_ed25519" -l deploy "staging.internal"'),
    ).toEqual({
      host: "staging.internal",
      user: "deploy",
      port: 2222,
      identityFile: "~/.ssh/id_ed25519",
      suggestedAlias: "staging",
      isCommandOrDirect: true,
    });
  });

  it("ignores out-of-range -p ports and accepts user@host overrides cleanly", () => {
    const parsed = parseSshTargetInput("ssh -p 99999 -p 4422 ops@db_01.prod");
    expect(parsed?.port).toBe(4422);
    expect(parsed?.user).toBe("ops");
    expect(parsed?.suggestedAlias).toBe("db_01");
  });
});
