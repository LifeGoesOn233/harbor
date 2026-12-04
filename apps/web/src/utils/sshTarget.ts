export interface ParsedSshTargetInput {
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  suggestedAlias: string;
  isCommandOrDirect: boolean;
}

/**
 * Parses an SSH host alias, `user@host[:port]`, or `ssh -p 2222 user@host -i key`
 * command string in the UI for instant preview and optional `~/.ssh/config` saving.
 */
export function parseSshTargetInput(raw: string): ParsedSshTargetInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const isCommandOrDirect = /\s/.test(trimmed) || trimmed.includes("@") || trimmed.includes(":");
  let tokens = trimmed
    .split(/\s+/)
    .map((s) => s.replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
  if (tokens[0] === "ssh") {
    tokens = tokens.slice(1);
  }

  let port: number | undefined;
  let user: string | undefined;
  let identityFile: string | undefined;
  let dest: string | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "-p" && tokens[i + 1]) {
      const p = Number.parseInt(tokens[++i], 10);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
    } else if (tok === "-i" && tokens[i + 1]) {
      identityFile = tokens[++i];
    } else if (tok === "-l" && tokens[i + 1]) {
      user = tokens[++i];
    } else if (tok === "-t" || tok === "-tt" || tok === "-A" || tok === "-4" || tok === "-6") {
      continue;
    } else if (tok.startsWith("-")) {
      continue;
    } else if (!dest) {
      dest = tok;
    }
  }

  if (!dest) return null;
  let hostPart = dest;
  const atIdx = dest.indexOf("@");
  if (atIdx !== -1) {
    const u = dest.slice(0, atIdx).trim();
    if (u && !user) user = u;
    hostPart = dest.slice(atIdx + 1).trim();
  }

  let host = hostPart;
  const bracketMatch = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostPart);
  if (bracketMatch) {
    host = bracketMatch[1];
    if (bracketMatch[2] && !port) {
      port = Number.parseInt(bracketMatch[2], 10);
    }
  } else {
    const colonParts = hostPart.split(":");
    if (colonParts.length === 2 && /^\d+$/.test(colonParts[1])) {
      host = colonParts[0];
      if (!port) {
        port = Number.parseInt(colonParts[1], 10);
      }
    }
  }

  if (!host) return null;
  const cleanAlias =
    host
      .split(".")[0]
      ?.replace(/[^A-Za-z0-9_-]/g, "-")
      .replace(/^-|-$/g, "") || "remote-host";

  return {
    host,
    user,
    port,
    identityFile,
    suggestedAlias: cleanAlias,
    isCommandOrDirect,
  };
}
