import {
  type CommittedChangeSet as ChangeSet,
  type CommittedTarget,
  type GitOid,
  oidSchema,
} from "@rift/contracts";

import { readGit as read, sensitivePath, sensitiveText, utf8, pathInfo, patchHunks } from "./evidence";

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
      file.hunks.push(...patchHunks(text));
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
