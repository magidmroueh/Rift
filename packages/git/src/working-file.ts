import { dlopen, ptr, read as ffiRead } from "bun:ffi";
import { createHash } from "node:crypto";
import { closeSync, constants as fs, fstatSync, readSync } from "node:fs";
import { constants as os } from "node:os";
import type { GitOid, MutableChangeSet } from "@rift/contracts";

export const maxFile = 250 * 1024;
export type Mode = "100644" | "100755" | "120000" | "160000" | "000000";
export type SnapshotValue = {
  mode: Mode;
  oid: GitOid | null;
  omission: MutableChangeSet["files"][number]["omission"];
};
function snapshot(
  mode: Mode,
  oid: GitOid | null,
  omission: SnapshotValue["omission"] = null,
): SnapshotValue {
  return { mode, oid, omission };
}

const darwin = process.platform === "darwin";
function loadFileApi() {
  if (!darwin && process.platform !== "linux") throw new Error("unsupported_platform");
  const symbols = {
    openat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    readlinkat: { args: ["i32", "ptr", "ptr", "usize"], returns: "i64" },
  } as const;
  if (darwin) {
    const api = dlopen("/usr/lib/libSystem.B.dylib", {
      ...symbols,
      __error: { args: [], returns: "ptr" },
    }).symbols;
    return { ...api, errno: api.__error };
  }
  const linuxSymbols = {
    ...symbols,
    __errno_location: { args: [], returns: "ptr" },
  } as const;
  const openLibc = (name: string) => dlopen(name, linuxSymbols).symbols;
  let api;
  try {
    api = openLibc("libc.so.6");
  } catch {
    // musl systems expose their C library through the architecture-specific loader.
    const machine = process.arch === "arm64" ? "aarch64" : "x86_64";
    api = openLibc(`/lib/ld-musl-${machine}.so.1`);
  }
  return { ...api, errno: api.__errno_location };
}
let libc: ReturnType<typeof loadFileApi> | undefined;
const flags = fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK;
export type LiveValue = {
  value: SnapshotValue | null;
  bytes?: Buffer;
  stamp?: string;
};

export function readWorkingFile(
  rootFd: number,
  raw: Buffer,
  algorithm: GitOid["algorithm"],
  indexed: SnapshotValue | null,
  budget: { scanned: number },
): LiveValue {
  const api = (libc ??= loadFileApi());
  const errnoAddress = api.errno();
  if (!errnoAddress) throw new Error("filesystem_unavailable");
  const pieces = raw.toString("latin1").split("/");
  if (
    pieces.some(
      (p) => !p || p === "." || p === ".." || p.toLowerCase() === ".git" || p.includes("\0"),
    )
  )
    throw new Error("invalid_repo_path");
  let parent = rootFd;
  const inaccessible = (): LiveValue => ({
    value: snapshot("000000", null, "inaccessible"),
  });
  try {
    for (const part of pieces.slice(0, -1)) {
      const name = Buffer.from(part + "\0", "latin1");
      const child = api.openat(parent, ptr(name), flags | fs.O_DIRECTORY);
      if (child < 0) {
        const errno = ffiRead.i32(errnoAddress);
        return [os.errno.ENOENT, os.errno.ENOTDIR, os.errno.ELOOP].includes(errno)
          ? { value: null }
          : inaccessible();
      }
      if (parent !== rootFd) closeSync(parent);
      parent = child;
    }
    const leaf = Buffer.from(pieces.at(-1)! + "\0", "latin1");
    const fd = api.openat(parent, ptr(leaf), flags);
    let bytes: Buffer;
    let mode: Mode;

    if (fd === -1) {
      const errno = ffiRead.i32(errnoAddress);
      if (errno === os.errno.ENOENT) return { value: null };
      if (errno !== os.errno.ELOOP && errno !== os.errno.EMLINK) return inaccessible();
      const target = Buffer.alloc(8192);
      const len = Number(api.readlinkat(parent, ptr(leaf), ptr(target), target.byteLength));
      if (len < 0 || len === target.byteLength) return inaccessible();
      bytes = target.subarray(0, len);
      mode = "120000";
    } else {
      try {
        const stat = fstatSync(fd, { bigint: true });
        if (stat.isDirectory()) {
          return indexed?.mode === "160000"
            ? { value: snapshot("160000", null, "gitlink") }
            : { value: null };
        }
        if (!stat.isFile()) return inaccessible();
        const size = Number(stat.size);
        mode = stat.mode & 0o100n ? "100755" : "100644";
        const stamp = `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}`;
        if (budget.scanned + size > 256 * 1024 * 1024) throw new Error("diff_limit");
        budget.scanned += size;
        // Compute the Git ID even when the file is too large to retain its text.
        const hash = createHash(algorithm).update(`blob ${size}\0`);
        bytes = Buffer.alloc(size > maxFile ? 64 * 1024 : size);
        for (let offset = 0; offset < size; ) {
          const start = size > maxFile ? 0 : offset;
          const count = readSync(
            fd,
            bytes,
            start,
            Math.min(size - offset, bytes.length - start),
            null,
          );
          if (!count) throw new Error("concurrent_modification");
          hash.update(bytes.subarray(start, start + count));
          offset += count;
        }
        const after = fstatSync(fd, { bigint: true });
        if (
          after.mtimeNs !== stat.mtimeNs ||
          after.ctimeNs !== stat.ctimeNs ||
          after.size !== stat.size
        )
          throw new Error("concurrent_modification");
        const oid = { algorithm, hex: hash.digest("hex") };
        return size > maxFile
          ? { value: snapshot(mode, oid, "size_limit"), stamp }
          : { value: snapshot(mode, oid), bytes, stamp };
      } finally {
        closeSync(fd);
      }
    }
    const hex = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    const value = snapshot(mode, { algorithm, hex });
    return { value, bytes };
  } finally {
    if (parent !== rootFd) closeSync(parent);
  }
}
