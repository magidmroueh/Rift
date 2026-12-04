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
/**
 * Credential detection, applied per hunk.
 *
 * A hunk is omitted only when it plausibly carries a credential *value*. Naming a credential is
 * not enough: `password: string`, `token: z.string()` and `const { token = null } = options` are
 * ordinary code and stay readable. A quoted literal, or a bare literal that is not an identifier
 * or dotted path, assigned to a credential-named field is treated as a leak, as are private key
 * blocks, known provider prefixes, JWTs and URLs carrying inline credentials.
 */
const strongSecret = new RegExp(
  [
    String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----`,
    String.raw`\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}`,
    String.raw`\bsk-[A-Za-z0-9_-]{16,}`,
    String.raw`\bAIza[A-Za-z0-9_-]{30,}`,
    String.raw`\bAKIA[A-Z0-9]{12,}`,
    String.raw`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`,
    String.raw`\bhttps?://[^\s/:@]+:[^\s/:@]+@`,
  ].join("|"),
);
const assignment = /(?:^|[^\w$])([\w$.-]{1,64})["'`]?\s*[:=]+\s*(\S.*)$/;
const credentialName = /pass(?:word|wd|phrase)|secret|credential|authoriz|[\w$.-]key\b|token/i;
const placeholder =
  /^(?:x+|\*+|\.+|-+|<.*>|\$\{.*\}|%[A-Za-z_]+%|changeme|your[_-].*|example|redacted|none|null|undefined|true|false)$/i;
const identifierPath = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const bareLiteral = /^[A-Za-z0-9._+/=~-]+$/;

/**
 * A credential value is long or carries a digit. A short, word-shaped literal such as the
 * `"cli-token"` in a credential reference is a name for a secret, not the secret itself.
 */
const secretish = (value: string) =>
  !placeholder.test(value) && ((/\d/.test(value) && value.length >= 6) || value.length >= 12);

function looksLikeCredentialValue(raw: string) {
  const value = raw.trim().replace(/[;,]+$/, "").trim();
  const quoted = /^(['"`])(.*?)\1/.exec(value);
  if (quoted) {
    const inner = quoted[2]!;
    return !/\s/.test(inner) && secretish(inner);
  }
  // A bare value counts only when it cannot be read as an expression the code evaluates.
  return bareLiteral.test(value) && !identifierPath.test(value) && secretish(value);
}

export function hasCredential(text: string) {
  if (strongSecret.test(text)) return true;
  for (const line of text.split("\n")) {
    const match = assignment.exec(line);
    if (match && credentialName.test(match[1]!) && looksLikeCredentialValue(match[2]!)) return true;
  }
  return false;
}

/** Replaces a hunk's text when it carries a credential, keeping its position in the file. */
export function redactHunk<T extends { text: string }>(hunk: T) {
  return hasCredential(hunk.text) ? { ...hunk, text: "", omission: "sensitive_text" as const } : hunk;
}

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
