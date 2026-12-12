import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { repoRoot, resolveBinary } from "./harborEnv";

export interface FakeNodeInstance {
  endpoint: string;
  authToken: string;
  remotePath: string;
  containerName: string;
  networkName: string;
  mappedPort: number;
  cleanup: () => void;
}

function resolveOptionalHostBinary(name: string): string | null {
  try {
    const found = execFileSync("which", [name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!found) return null;
    return fs.realpathSync(found);
  } catch {
    return null;
  }
}

function resolveDockerBaseImage(): string {
  const override = process.env.HARBOR_TEST_BASE_IMAGE?.trim();
  if (override) return override;
  try {
    execFileSync("docker", ["image", "inspect", "ubuntu:24.04"], { stdio: "ignore" });
    return "ubuntu:24.04";
  } catch {
    try {
      const osRelease = fs.readFileSync("/etc/os-release", "utf8");
      if (/\bVERSION_ID="22\.04"/.test(osRelease)) {
        return "ubuntu:22.04";
      }
    } catch {
      // Fall through to default CI base image.
    }
    return "ubuntu:24.04";
  }
}

export async function startFakeNode(): Promise<FakeNodeInstance> {
  const fixtureDir = path.join(repoRoot, "tests", "fixtures", "fake-node");
  execFileSync(
    "docker",
    ["build", "--build-arg", `BASE_IMAGE=${resolveDockerBaseImage()}`, "-t", "harbor-fake-node:test", fixtureDir],
    { stdio: "pipe" },
  );

  const daemonBin = resolveBinary("harbor-daemon");
  const cliBin = resolveBinary("harbor");
  const suffix = crypto.randomBytes(4).toString("hex");
  const containerName = `harbor-fake-node-${suffix}`;
  const networkName = `harbor-e2e-net-${suffix}`;
  const authToken = crypto.randomBytes(16).toString("hex");
  const remotePath = "/workspace/remote-proj";

  const extraMounts: string[] = [];
  for (const tool of ["claude", "codex"]) {
    const real = resolveOptionalHostBinary(tool);
    if (real) {
      extraMounts.push("-v", `${real}:/usr/local/bin/${tool}:ro`);
    }
  }

  const cleanup = () => {
    try {
      execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    } catch {
      // Container already stopped or removed.
    }
    try {
      execFileSync("docker", ["network", "rm", networkName], { stdio: "ignore" });
    } catch {
      // Network already removed.
    }
  };

  try {
    execFileSync("docker", ["network", "create", "--driver", "bridge", networkName], {
      stdio: "pipe",
    });

    execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        containerName,
        "--network",
        networkName,
        "-p",
        "127.0.0.1:0:4748",
        "-e",
        `HARBOR_NODE_AUTH_TOKEN=${authToken}`,
        "-v",
        `${daemonBin}:/usr/local/bin/harbor-daemon:ro`,
        "-v",
        `${cliBin}:/usr/local/bin/harbor:ro`,
        ...extraMounts,
        "harbor-fake-node:test",
      ],
      { stdio: "pipe" },
    );

    const portOut = execFileSync("docker", ["port", containerName, "4748"], {
      encoding: "utf8",
    }).trim();
    const match = /:(\d+)\s*$/.exec(portOut);
    if (!match) {
      throw new Error(`Unable to parse mapped node port from docker port output: ${portOut}`);
    }
    const mappedPort = Number(match[1]);
    const endpoint = `http://127.0.0.1:${mappedPort}`;

    const deadline = Date.now() + 20_000;
    let ready = false;
    let lastError = "";
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${endpoint}/api/health`);
        if (res.ok) {
          const data = (await res.json()) as { status?: string; mode?: string };
          if (data.status === "ok" && data.mode === "node") {
            ready = true;
            break;
          }
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    if (!ready) {
      let logs = "";
      try {
        logs = execFileSync("docker", ["logs", containerName], { encoding: "utf8" });
      } catch {
        // ignore
      }
      throw new Error(
        `Fake Harbor node failed readiness on ${endpoint}: ${lastError}\nContainer logs:\n${logs}`,
      );
    }

    return {
      endpoint,
      authToken,
      remotePath,
      containerName,
      networkName,
      mappedPort,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
