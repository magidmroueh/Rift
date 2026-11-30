import {
  type ChangeSet,
  type CommittedTarget,
  type GitOid,
  oidSchema,
} from "@rift/contracts";

const git = Bun.which("git");
const maxOutput = 8 * 1024 * 1024;
async function read(cwd: string, args: string[], emptyExitCode?: number) {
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
    if (length > maxOutput) {
      proc.kill();
      await proc.exited;
      throw new Error("diff_limit");
    }
    chunks.push(chunk);
  }
  const status = await proc.exited;
  if (status !== 0 && status !== emptyExitCode)
    throw new Error("git_read_failed");
  return Buffer.concat(chunks);
}

const sensitivePath =
  /(?:^|\/)(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|\.git-credentials$|id_(?:rsa|ed25519)(?:$|\.)|[^/]*\.(?:key|pem|p12|pfx)$)/i;
const sensitiveText =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-|AIza|AKIA)[A-Za-z0-9_-]{14,}|(?:password|secret|api[_-]?key|token)\s*[:=]\s*\S+|https?:\/\/[^/\s]+:[^/\s]+@/i;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function pathInfo(bytes: Buffer) {
  let display: string;
  try {
    display = utf8
      .decode(bytes)
      .replace(/[\x00-\x1f\x7f-\x9f]/g, char => "\\x" + char.charCodeAt(0).toString(16).padStart(2, "0"));
  } catch {
    display = Array.from(bytes, (b) =>
      b < 32 || b >= 127 || b === 92
        ? `\\x${b.toString(16).padStart(2, "0")}`
        : String.fromCharCode(b),
    ).join("");
  }
  return { display, key: bytes.toString("base64") };
}

function parseChanges(buffer: Buffer, algorithm: GitOid["algorithm"]) {
  const files: ChangeSet["files"] = [];
  let position = 0;
  function field() {
    const end = buffer.indexOf(0, position);
    if (end < 0) throw new Error("invalid_diff");
    const bytes = buffer.subarray(position, end);
    position = end + 1;
    return bytes;
  }
  const oid = (hex: string) =>
    /^0+$/.test(hex) ? null : oidSchema.parse({ algorithm, hex });
  while (buffer[position] === 58) {
    const header =
      /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([ACDMRT]\d*)$/.exec(
        field().toString("ascii"),
      );
    if (!header) throw new Error("invalid_diff_header");
    const status = header[5]!;
    const first = pathInfo(field());
    const second = /^[RC]/.test(status) ? pathInfo(field()) : first;
    files.push({
      oldPath: status === "A" ? null : first,
      newPath: status === "D" ? null : second,
      oldMode: header[1]!,
      newMode: header[2]!,
      oldOid: oid(header[3]!),
      newOid: oid(header[4]!),
      status,
      hunks: [],
      omission: null,
    });
  }
  if (!files.length && !buffer.length) return files;
  if (buffer[position++] !== 0) throw new Error("invalid_patch_boundary");
  const patch = buffer.subarray(position).toString("latin1");
  // Git emits one raw T record but two patches (deletion, then addition).
  const sections = patch.split(/(?:^|(?<=\n))diff --git /).slice(1);
  let cursor = 0;
  let budget = 1024 * 1024;
  for (const file of files) {
    const count = file.status === "T" ? 2 : 1;
    const parts = sections.slice(cursor, cursor + count);
    cursor += count;
    if (parts.length !== count) throw new Error("patch_count_mismatch");
    if ([file.oldPath, file.newPath].some(path => path && sensitivePath.test(path.display))) {
      file.omission = "sensitive_path";
      continue;
    }
    const size = parts.reduce((total, part) => total + part.length, 0);
    if (size > Math.min(250 * 1024, budget)) {
      file.omission = "size_limit";
      continue;
    }
    let patches: string[];
    try {
      patches = parts.map(part => utf8.decode(Buffer.from(part, "latin1")));
    } catch {
      file.omission = "non_utf8";
      continue;
    }
    if (patches.some(text => /^Binary files /m.test(text))) {
      file.omission = "binary";
      continue;
    }
    if (patches.some(text => sensitiveText.test(text))) {
      file.omission = "sensitive_text";
      continue;
    }
    for (const text of patches) {
      const matches = [...text.matchAll(/(?<=\n)@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[^\n]*/g)];
      for (const [i, match] of matches.entries()) {
        file.hunks.push({
          oldStart: Number(match[1]), oldCount: Number(match[2] ?? 1),
          newStart: Number(match[3]), newCount: Number(match[4] ?? 1),
          text: text.slice(match.index, matches[i + 1]?.index),
        });
      }
    }
    budget -= size;
  }
  if (cursor !== sections.length) throw new Error("patch_count_mismatch");
  return files;
}

export async function freezeCommitted(
  cwd: string,
  algorithm: GitOid["algorithm"],
  spec: CommittedTarget,
): Promise<ChangeSet> {
  async function resolveCommit(revision: string) {
    const hex = (
      await read(
        cwd,
        [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          revision + "^{commit}",
        ],
        1,
      )
    )
      .toString()
      .trimEnd();
    if (!hex) throw new Error("unknown_revision");
    return oidSchema.parse({ algorithm, hex });
  }
  const head = await resolveCommit(
    spec.kind === "commit" ? spec.revision : spec.head,
  );
  let mode: ChangeSet["mode"];
  let baseTip: GitOid | null;
  let comparisonBase: GitOid;
  let parent: number | null = null;
  if (spec.kind === "commit") {
    const raw = (await read(cwd, ["cat-file", "commit", head.hex]))
      .toString("latin1")
      .split("\n\n", 1)[0]!;
    const parents = [...raw.matchAll(/^parent ([a-f0-9]+)$/gm)].map(
      (match) => match[1],
    );
    if (parents.length) {
      parent = spec.parent ?? 1;
      if (parent > parents.length) throw new Error("invalid_parent");
      comparisonBase = oidSchema.parse({ algorithm, hex: parents[parent - 1] });
      try {
        await read(cwd, ["cat-file", "-e", comparisonBase.hex + "^{commit}"]);
      } catch {
        throw new Error("missing_parent");
      }
      baseTip = comparisonBase;
      mode = "parent";
    } else {
      if (spec.parent !== undefined) throw new Error("invalid_parent");
      const hex = (await read(cwd, ["hash-object", "-t", "tree", "--stdin"]))
        .toString()
        .trimEnd();
      comparisonBase = oidSchema.parse({ algorithm, hex });
      baseTip = null;
      mode = "root";
    }
  } else {
    baseTip = await resolveCommit(spec.base);
    mode = spec.mode;
    comparisonBase = baseTip;
    if (mode === "merge-base") {
      const bases = (
        await read(cwd, ["merge-base", "--all", baseTip.hex, head.hex], 1)
      )
        .toString()
        .trimEnd()
        .split("\n")
        .filter(Boolean);
      if (!bases.length) {
        const shallow = (
          await read(cwd, ["rev-parse", "--is-shallow-repository"])
        )
          .toString()
          .trim();
        throw new Error(
          shallow === "true" ? "shallow_history" : "unrelated_history",
        );
      }
      if (bases.length !== 1) throw new Error("ambiguous_merge_base");
      comparisonBase = oidSchema.parse({ algorithm, hex: bases[0] });
    }
  }
  const raw = await read(cwd, [
    "diff-tree",
    "--no-commit-id",
    "--raw",
    "-p",
    "-z",
    "-r",
    "-M",
    "--no-abbrev",
    "--no-ext-diff",
    "--no-textconv",
    "--color=never",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--submodule=short",
    "--ignore-submodules=none",
    "--diff-algorithm=myers",
    "--unified=3",
    comparisonBase.hex,
    head.hex,
    "--",
  ]);
  return {
    schemaVersion: 1,
    repositoryId: spec.repositoryId,
    head,
    baseTip,
    comparisonBase,
    parent,
    mode,
    files: parseChanges(raw, algorithm),
  };
}
