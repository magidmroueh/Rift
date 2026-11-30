import { createHash } from "node:crypto";
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalBytes,
  oidSchema,
  type GitOid,
  type MutableChangeSet,
  type MutableTarget,
} from "@rift/contracts";
import { patchHunks, pathInfo, readGit, sensitivePath, sensitiveText, utf8 } from "./evidence";
import {
  maxFile,
  readWorkingFile,
  type LiveValue,
  type Mode,
  type SnapshotValue,
} from "./working-file";

type Algorithm = GitOid["algorithm"];
type Entry = { path: ReturnType<typeof pathInfo>; before: SnapshotValue | null; after: LiveValue };
const maxContents = 2 * 1024 * 1024;

function paths(bytes: Buffer) {
  if (bytes.length && bytes.at(-1) !== 0) throw new Error("invalid_inventory");
  const fields = bytes.toString("latin1").split("\0");
  fields.pop();
  if (fields.length > 100_000) throw new Error("diff_limit");
  return fields;
}

function inventory(bytes: Buffer, algorithm: Algorithm, staged: boolean) {
  const entries = new Map<string, SnapshotValue & { sparse: boolean }>();
  for (const record of paths(bytes)) {
    const tab = record.indexOf("\t");
    const header = record.slice(0, tab);
    const match = staged
      ? /^([A-Za-z]) (100644|100755|120000|160000) ([a-f0-9]+) ([0-3])$/.exec(header)
      : /^(100644|100755|120000|160000) (?:blob|commit) ([a-f0-9]+)$/.exec(header);
    if (tab < 0 || !match) throw new Error("unsupported_index_entry");
    if (staged && match[4] !== "0") throw new Error("unmerged_index");
    const mode = match[staged ? 2 : 1] as Mode;
    entries.set(record.slice(tab + 1), {
      mode,
      oid: oidSchema.parse({ algorithm, hex: match[staged ? 3 : 2] }),
      sparse: staged && match[1]?.toUpperCase() === "S",
      omission: mode === "160000" ? "gitlink" : null,
    });
  }
  return entries;
}

async function observe(root: string, algorithm: Algorithm, spec: MutableTarget) {
  const ref = await readGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 1, 128);
  const head = ref.length
    ? oidSchema.parse({ algorithm, hex: ref.toString("ascii").trimEnd() })
    : null;
  if (!head) {
    // A detached or missing commit object cannot serve as an unborn branch.
    const unresolved = await readGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"], 1, 128);
    if (unresolved.length) throw new Error("missing_head");
    await readGit(root, ["symbolic-ref", "--quiet", "HEAD"]);
  }
  const working = spec.kind === "worktree";
  const [treeBytes, indexBytes, selected] = await Promise.all([
    head ? readGit(root, ["ls-tree", "-r", "-z", head.hex]) : Buffer.alloc(0),
    readGit(root, ["ls-files", "-v", "--stage", "-z"]),
    working
      ? spec.includeUntracked
        ? readGit(root, ["ls-files", "--others", "--exclude-standard", "-z"])
        : Buffer.alloc(0)
      : readGit(root, [
          "diff",
          "--cached",
          "--name-only",
          "-z",
          "--no-renames",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=none",
          "--ita-invisible-in-index",
          ...(head ? [head.hex] : []),
          "--",
        ]),
  ]);
  const base = inventory(treeBytes, algorithm, false);
  const index = inventory(indexBytes, algorithm, true);
  const sensitiveOids = new Set<string>();
  for (const entries of [base, index]) {
    for (const [name, side] of entries) {
      if (side.oid && sensitivePath.test(name)) sensitiveOids.add(side.oid.hex);
    }
  }
  const selectedPaths = new Set(paths(selected));
  const keys = working
    ? new Set([...base.keys(), ...index.keys(), ...selectedPaths])
    : selectedPaths;
  const signature = createHash("sha256").update(canonicalBytes(head)).update(indexBytes);
  const entries: Entry[] = [];
  let retained = 0;
  const budget = { scanned: 0 };
  const rootFd = working
    ? openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    : null;
  try {
    for (const name of [...keys].sort()) {
      const raw = Buffer.from(name, "latin1");
      const before = base.get(name) ?? null;
      const staged = index.get(name) ?? null;
      let after: LiveValue = { value: staged };
      if (rootFd !== null && !staged?.sparse && (staged || selectedPaths.has(name))) {
        // Git lists an untracked nested repository as a directory with a trailing slash.
        after = name.endsWith("/")
          ? { value: { mode: "160000", oid: null, omission: "gitlink" } }
          : readWorkingFile(rootFd, raw, algorithm, staged, budget);
      }
      signature.update(canonicalBytes([name, after.value, after.stamp ?? null]));
      if (after.value?.oid && sensitivePath.test(name)) sensitiveOids.add(after.value.oid.hex);
      if (before?.mode === after.value?.mode && before?.oid?.hex === after.value?.oid?.hex)
        continue;
      if (after.bytes) {
        if (retained + after.bytes.length > maxContents && after.value) {
          after = { value: { ...after.value, omission: "size_limit" } };
        } else {
          retained += after.bytes.length;
        }
      }
      entries.push({ path: pathInfo(raw), before, after });
    }
  } finally {
    if (rootFd !== null) closeSync(rootFd);
  }
  return { head, entries, sensitiveOids, signature: signature.digest("hex") };
}

async function content(
  root: string,
  side: LiveValue,
): Promise<{ bytes: Buffer; omission: SnapshotValue["omission"] }> {
  const empty = Buffer.alloc(0);
  if (!side.value) return { bytes: empty, omission: null };
  if (!side.value.oid || side.value.omission)
    return { bytes: empty, omission: side.value.omission ?? "inaccessible" };
  let bytes = side.bytes;
  if (!bytes) {
    const oid = side.value.oid;
    const size = Number(
      (await readGit(root, ["cat-file", "-s", oid.hex], undefined, 64)).toString().trim(),
    );
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid_blob_size");
    if (size > maxFile) return { bytes: empty, omission: "size_limit" };
    bytes = await readGit(root, ["cat-file", "blob", oid.hex], undefined, size);
    const actual = createHash(oid.algorithm).update(`blob ${size}\0`).update(bytes).digest("hex");
    if (bytes.length !== size || actual !== oid.hex) throw new Error("blob_integrity");
  }
  if (bytes.includes(0)) return { bytes: empty, omission: "binary" };
  try {
    if (sensitiveText.test(utf8.decode(bytes))) return { bytes: empty, omission: "sensitive_text" };
  } catch {
    return { bytes: empty, omission: "non_utf8" };
  }
  return { bytes, omission: null };
}

async function render(root: string, entries: Entry[], sensitiveOids: Set<string>) {
  const temp = mkdtempSync(join(tmpdir(), "rift-diff-"));
  const files: MutableChangeSet["files"] = [];
  let remaining = 1024 * 1024;
  try {
    for (const { path, before, after } of entries) {
      const next = after.value;
      const sensitive =
        sensitivePath.test(path.display) ||
        [before?.oid, next?.oid].some((oid) => oid && sensitiveOids.has(oid.hex));
      const file: MutableChangeSet["files"][number] = {
        oldPath: before ? path : null,
        newPath: next ? path : null,
        oldMode: before?.mode ?? "000000",
        newMode: next?.mode ?? "000000",
        oldOid: before?.oid ?? null,
        newOid: next?.oid ?? null,
        status: !before
          ? "A"
          : !next
            ? "D"
            : before.mode.slice(0, 3) !== next.mode.slice(0, 3)
              ? "T"
              : "M",
        hunks: [],
        omission: sensitive ? "sensitive_path" : (before?.omission ?? next?.omission ?? null),
      };
      files.push(file);
      if (file.omission || (before?.oid && before.oid.hex === next?.oid?.hex)) continue;
      if (remaining <= 0) {
        file.omission = "size_limit";
        continue;
      }
      const [left, right] = await Promise.all([
        content(root, { value: before }),
        content(root, after),
      ]);
      file.omission = left.omission ?? right.omission;
      if (file.omission) continue;
      writeFileSync(join(temp, "before"), left.bytes, { mode: 0o600 });
      writeFileSync(join(temp, "after"), right.bytes, { mode: 0o600 });
      const patch = await readGit(
        temp,
        [
          "diff",
          "--no-index",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--unified=3",
          "--",
          "before",
          "after",
        ],
        1,
      );
      if (patch.length > remaining) {
        file.omission = "size_limit";
        continue;
      }
      remaining -= patch.length;
      file.hunks = patchHunks(utf8.decode(patch));
    }
    return files;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function freezeMutable(
  root: string,
  algorithm: Algorithm,
  spec: MutableTarget,
  worktreeId: string,
): Promise<MutableChangeSet> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { signature } = await observe(root, algorithm, spec);
      const second = await observe(root, algorithm, spec);
      if (signature !== second.signature) throw new Error("concurrent_modification");
      return {
        schemaVersion: 2,
        repositoryId: spec.repositoryId,
        worktreeId,
        mode: spec.kind,
        includeUntracked: spec.kind === "worktree" && spec.includeUntracked === true,
        head: second.head,
        baseTip: second.head,
        comparisonBase: second.head,
        parent: null,
        files: await render(root, second.entries, second.sensitiveOids),
      };
    } catch (error) {
      if (!(error instanceof Error && error.message === "concurrent_modification") || attempt === 1)
        throw error;
    }
  }
  throw new Error("concurrent_modification");
}
