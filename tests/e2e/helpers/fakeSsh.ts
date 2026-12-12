import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "./harborEnv";

export interface FakeSshInstance {
  hostAlias: string;
  remotePath: string;
  sshConfigPath: string;
  controlDir: string;
  containerName: string;
  mappedPort: number;
  cleanup: () => void;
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

export async function startFakeSsh(): Promise<FakeSshInstance> {
  const fixtureDir = path.join(repoRoot, "tests", "fixtures", "fake-ssh");
  execFileSync(
    "docker",
    ["build", "--build-arg", `BASE_IMAGE=${resolveDockerBaseImage()}`, "-t", "harbor-fake-ssh:test", fixtureDir],
    { stdio: "pipe" },
  );

  const tempDir = fs.mkdtempSync("/tmp/hb-ssh-");
  const controlDir = path.join(tempDir, "cm");
  fs.mkdirSync(controlDir, { mode: 0o700, recursive: true });

  const keyPath = path.join(tempDir, "id_ed25519");
  execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", keyPath], {
    stdio: "pipe",
  });
  const pubKey = fs.readFileSync(`${keyPath}.pub`, "utf8").trim();

  const suffix = crypto.randomBytes(4).toString("hex");
  const containerName = `harbor-fake-ssh-${suffix}`;
  const sshConfigPath = path.join(tempDir, "ssh_config");
  const hostAlias = "fake-gpu";
  const remotePath = "/home/harbor/workspace";

  try {
    execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "-p",
        "127.0.0.1:0:22",
        "-e",
        `HARBOR_TEST_PUBKEY=${pubKey}`,
        "--name",
        containerName,
        "harbor-fake-ssh:test",
      ],
      { stdio: "pipe" },
    );

    const portOut = execFileSync("docker", ["port", containerName, "22"], {
      encoding: "utf8",
    }).trim();
    const match = /:(\d+)\s*$/.exec(portOut);
    if (!match) {
      throw new Error(`Unable to parse mapped SSH port from docker port output: ${portOut}`);
    }
    const mappedPort = Number(match[1]);

    const sshConfig = [
      `Host ${hostAlias}`,
      "  HostName 127.0.0.1",
      `  Port ${mappedPort}`,
      "  User harbor",
      `  IdentityFile ${keyPath}`,
      "  IdentitiesOnly yes",
      "  StrictHostKeyChecking no",
      "  UserKnownHostsFile /dev/null",
      "  LogLevel ERROR",
      "",
    ].join("\n");
    fs.writeFileSync(sshConfigPath, sshConfig, { mode: 0o600 });

    const deadline = Date.now() + 20_000;
    let ready = false;
    let lastError = "";
    while (Date.now() < deadline) {
      try {
        const out = execFileSync(
          "ssh",
          ["-F", sshConfigPath, "-o", "BatchMode=yes", "-o", "ConnectTimeout=2", hostAlias, "echo READY"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
        if (out.includes("READY")) {
          ready = true;
          break;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!ready) {
      let logs = "";
      try {
        logs = execFileSync("docker", ["logs", containerName], { encoding: "utf8" });
      } catch {
        // ignore
      }
      throw new Error(`Fake SSH container did not become ready in time (${lastError}). Logs:\n${logs}`);
    }

    return {
      hostAlias,
      remotePath,
      sshConfigPath,
      controlDir,
      containerName,
      mappedPort,
      cleanup: () => {
        try {
          execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
        } catch {
          // ignore
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    try {
      execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    } catch {
      // ignore
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw err;
  }
}
