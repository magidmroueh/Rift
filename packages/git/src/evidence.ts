const git = Bun.which("git");
const maxOutput = 8 * 1024 * 1024;
export async function readGit(
  cwd: string,
  args: string[],
  emptyExitCode?: number,
  limit = maxOutput,
) {
  if (!git) throw new Error("git_unavailable");
  const proc = Bun.spawn(
    [
      git,
      "--no-pager",
      "--no-optional-locks",
      "--no-replace-objects",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "diff.renameLimit=500",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      ...args,
    ],
    {
      cwd,
      env: {
        LC_ALL: "C",
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 10000,
    },
  );
  let length = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of proc.stdout) {
    length += chunk.length;
    if (length > limit) {
      proc.kill();
      await proc.exited;
      throw new Error("diff_limit");
    }
    chunks.push(chunk);
  }
  const status = await proc.exited;
  if (status !== 0 && status !== emptyExitCode) throw new Error("git_read_failed");
  return Buffer.concat(chunks);
}

export const sensitivePath =
  /(?:^|\/)(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|\.git-credentials$|id_(?:rsa|ed25519)(?:$|\.)|[^/]*\.(?:key|pem|p12|pfx)$)/i;
export const sensitiveText =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-|AIza|AKIA)[A-Za-z0-9_-]{14,}|(?:password|secret|api[_-]?key|token)\s*[:=]\s*\S+|https?:\/\/[^/\s]+:[^/\s]+@/i;
export const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export function pathInfo(bytes: Buffer) {
  let display: string;
  try {
    display = utf8
      .decode(bytes)
      .replace(
        /[\x00-\x1f\x7f-\x9f]/g,
        (char) => "\\x" + char.charCodeAt(0).toString(16).padStart(2, "0"),
      );
  } catch {
    display = Array.from(bytes, (b) =>
      b < 32 || b >= 127 || b === 92
        ? `\\x${b.toString(16).padStart(2, "0")}`
        : String.fromCharCode(b),
    ).join("");
  }
  return { display, key: bytes.toString("base64") };
}

export function patchHunks(text: string) {
  const matches = [...text.matchAll(/(?<=\n)@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[^\n]*/g)];
  return matches.map((match, i) => ({
    oldStart: Number(match[1]),
    oldCount: Number(match[2] ?? 1),
    newStart: Number(match[3]),
    newCount: Number(match[4] ?? 1),
    text: text.slice(match.index, matches[i + 1]?.index),
  }));
}
