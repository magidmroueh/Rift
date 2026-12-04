import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frozenSchema, captureSchema } from "../packages/contracts/src";
import { freezeMutable, inspectRepository } from "../packages/git/src";
import * as workingFiles from "../packages/git/src/working-file";
import { createDaemonApp } from "../apps/daemon/src";
import { openStorage } from "../packages/storage/src";
import { daemonFixture } from "./daemon-fixture";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rift-capture-"));
  const repositoryId = crypto.randomUUID(),
    worktreeId = crypto.randomUUID();
  function git(...args: string[]) {
    const proc = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: root,
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );
    if (proc.exitCode) throw new Error(proc.stderr.toString());
    return proc.stdout;
  }
  git("init", "-q");
  return {
    root,
    repositoryId,
    worktreeId,
    git,
    file: (name: string, content: string | Uint8Array) => writeFileSync(join(root, name), content),
    capture: (kind: "index" | "worktree", includeUntracked = false) =>
      freezeMutable(
        root,
        "sha1",
        kind === "index" ? { kind, repositoryId } : { kind, repositoryId, includeUntracked },
        worktreeId,
      ),
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
test("mutable capture pins index and working bytes independently in a linked checkout without source writes", async () => {
  const f = fixture(),
    second = mkdtempSync(join(tmpdir(), "rift-linked-"));
  try {
    f.file("a", "base\n");
    f.file(".gitignore", "ignored\n");
    f.git("add", "a", ".gitignore");
    f.git("commit", "-qm", "base");
    f.git("worktree", "add", "--detach", second);
    writeFileSync(join(second, "a"), "index\n");
    f.git("-C", second, "add", "a");
    writeFileSync(join(second, "a"), "working\n");
    writeFileSync(join(second, "ignored"), "hidden");
    writeFileSync(join(second, "new"), "new text\n");
    const indexPath = f
      .git("-C", second, "rev-parse", "--path-format=absolute", "--git-path", "index")
      .toString()
      .trimEnd();
    const index = readFileSync(indexPath),
      head = f.git("-C", second, "rev-parse", "HEAD");
    const refs = f.git("-C", second, "show-ref");
    const fixture = await daemonFixture();
    try {
      const freeze = async (...args: string[]) =>
        frozenSchema.parse(
          JSON.parse(await fixture.cli("review", "--directory", second, "--json", ...args)).target,
        );
      const staged = await freeze("--staged");
      const working = await freeze("--worktree");
      const expanded = await freeze("--worktree", "--include-untracked");
      expect(staged.id).not.toBe(working.id);
      expect(working.id).not.toBe(expanded.id);
      expect(staged.changes.files).toHaveLength(1);
      expect(working.changes.files).toHaveLength(1);
      expect(staged.changes.files[0]?.hunks[0]?.text).toContain("+index");
      expect(working.changes.files[0]?.hunks[0]?.text).toContain("+working");
      expect(expanded.changes.files.map((file) => file.newPath?.display).sort()).toEqual([
        "a",
        "new",
      ]);
      expect(f.git("-C", second, "show-ref")).toEqual(refs);
      expect(readFileSync(indexPath)).toEqual(index);
      expect(readFileSync(join(second, "a"), "utf8")).toBe("working\n");
      expect(f.git("-C", second, "rev-parse", "HEAD")).toEqual(head);
      writeFileSync(join(second, "a"), "base\n");
      expect((await freeze("--worktree")).changes.files).toHaveLength(0);
      await fixture.cli("daemon", "stop");
      expect(JSON.parse(await fixture.cli("show", staged.id, "--json"))).toEqual(staged);
      expect(JSON.parse(await fixture.cli("show", working.id, "--json"))).toEqual(working);
    } finally {
      await fixture.close();
    }
  } finally {
    f.close();
    rmSync(second, { recursive: true, force: true });
  }
}, 20_000);

test("unborn checkout handles raw paths, executable files, symlinks, filtered text and binary omissions", async () => {
  const f = fixture();
  try {
    f.file("bin", Buffer.from([0, 1, 2]));
    f.file("run", "run\n");
    chmodSync(join(f.root, "run"), 0o755);
    f.file(".env.local", "private=secret-value");
    f.file("keys", "token = fixture-value\n");
    symlinkSync("run", join(f.root, "link"));
    const rawName = process.platform === "darwin" ? Buffer.from("é\n") : Buffer.from([0xfe, 10]);
    writeFileSync(Buffer.concat([Buffer.from(f.root + "/"), rawName]), "odd\n");
    f.file(".gitattributes", "run filter=fixture\n");
    f.git("config", "filter.fixture.clean", "touch should-not-run");
    const result = await f.capture("worktree", true);
    expect(result.head).toBeNull();
    expect(existsSync(join(f.root, "should-not-run"))).toBe(false);
    const values = new Map(result.files.map((file) => [file.newPath?.display, file]));
    expect(values.get("bin")?.omission).toBe("binary");
    expect(values.get(".env.local")?.omission).toBe("sensitive_path");
    expect(values.get("keys")?.omission).toBeNull();
    expect(values.get("keys")?.hunks.map((hunk) => hunk.omission)).toEqual(["sensitive_text"]);
    expect(values.get("run")?.newMode).toBe("100755");
    expect(values.get("link")?.newMode).toBe("120000");
    expect(values.get("link")?.hunks[0]?.text).toContain("+run");
    expect(
      result.files.some(
        (file) =>
          Buffer.from(file.newPath!.key, "base64").toString("utf8").normalize("NFC") ===
          rawName.toString("utf8").normalize("NFC"),
      ),
    ).toBe(true);
    expect(JSON.stringify(result)).not.toContain("fixture-value");
    expect(JSON.stringify(result)).not.toContain("private=secret-value");
  } finally {
    f.close();
  }
});

test("removed index paths and symlinked ancestors respect tracking scope", async () => {
  const f = fixture(),
    outside = mkdtempSync(join(tmpdir(), "rift-outside-"));
  try {
    mkdirSync(join(f.root, "parent"));
    f.file("parent/file", "old\n");
    f.file("deleted", "original\n");
    f.git("add", "--all");
    f.git("commit", "-qm", "root");
    f.git("rm", "--cached", "deleted");
    f.file("deleted", "untracked now\n");
    renameSync(join(f.root, "parent"), join(f.root, "moved"));
    symlinkSync(outside, join(f.root, "parent"));
    writeFileSync(join(outside, "file"), "never capture outside");
    const result = await f.capture("worktree");
    expect(result.files.find((file) => file.oldPath?.display === "parent/file")?.status).toBe("D");
    expect(result.files.find((file) => file.oldPath?.display === "deleted")?.status).toBe("D");
    const withUntracked = await f.capture("worktree", true);
    expect(
      withUntracked.files.find((file) => file.oldPath?.display === "deleted")?.hunks[0]?.text,
    ).toContain("+untracked now");
    expect(JSON.stringify(withUntracked)).not.toContain("never capture outside");
  } finally {
    f.close();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a write between file reads retries the full observation and repeated writes publish no target", async () => {
  const f = fixture();
  const state = mkdtempSync(join(tmpdir(), "rift-capture-race-"));
  const store = openStorage(state);
  const original = workingFiles.readWorkingFile;
  const reader = spyOn(workingFiles, "readWorkingFile");
  try {
    f.file("a", "base a\n");
    f.file("b", "base b\n");
    f.git("add", ".");
    f.git("commit", "-qm", "base");
    const { repository, worktree } = store.register(await inspectRepository(f.root));
    const origin = "http://127.0.0.1:4555";
    const token = "a".repeat(64);
    const app = createDaemonApp(
      { pid: 1, instanceId: crypto.randomUUID(), protocolMajor: 1 },
      token,
      () => origin,
      undefined,
      store,
    );
    const capture = () =>
      app.request(origin + "/api/v1/targets", {
        method: "POST",
        headers: {
          host: new URL(origin).host,
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          spec: { kind: "worktree", repositoryId: repository.id },
          worktreeId: worktree!.id,
        }),
      });
    let writes = 0;
    let continuous = false;
    reader.mockImplementation((...args) => {
      const observation = original(...args);
      if (args[1].toString() === "a" && (writes === 0 || continuous)) {
        writes++;
        f.file("a", "new a " + writes + "\n");
        f.file("b", "new b " + writes + "\n");
      }
      return observation;
    });
    const retry = await capture();
    expect(retry.status).toBe(200);
    const frozen = frozenSchema.parse(await retry.json());
    expect(frozen.changes.files.map((file) => file.hunks[0]?.text.split("\n").at(-2))).toEqual([
      "+new a 1",
      "+new b 1",
    ]);
    continuous = true;
    const conflict = await capture();
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ code: "concurrent_modification" });
    const db = new Database(join(state, "rift.sqlite"), { readonly: true });
    try {
      expect(db.query("SELECT count(*) AS n FROM targets").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  } finally {
    reader.mockRestore();
    store.close();
    f.close();
    rmSync(state, { recursive: true, force: true });
  }
});

test("mutable targets require a worktree, untracked opt-in belongs to working captures, and intent-to-add is unstaged", async () => {
  const f = fixture();
  try {
    const spec = { kind: "index", repositoryId: f.repositoryId };
    expect(captureSchema.safeParse({ spec }).success).toBe(false);
    expect(
      captureSchema.safeParse({
        spec: { ...spec, includeUntracked: true },
        worktreeId: f.worktreeId,
      }).success,
    ).toBe(false);
    f.file("intent", "future addition\n");
    f.git("add", "-N", "intent");
    expect((await f.capture("index")).files).toEqual([]);
    expect((await f.capture("worktree")).files[0]?.hunks[0]?.text).toContain("+future addition");
  } finally {
    f.close();
  }
});

test("saved staged and working artifacts omit sensitive bytes through a rename, and retain symlink targets", async () => {
  const f = fixture();
  const daemon = await daemonFixture();
  try {
    const secret = "private fixture bytes without a credential-shaped prefix";
    f.file(".env", secret);
    f.git("add", ".env");
    f.git("commit", "-qm", "sensitive source");
    f.git("mv", ".env", "renamed.txt");
    f.file("image", Buffer.from([0, 1, 2, 0]));
    symlinkSync("image", join(f.root, "link"));
    f.git("add", "image", "link");
    for (const scope of ["--staged", "--worktree"]) {
      const frozen = frozenSchema.parse(
        JSON.parse(await daemon.cli("review", scope, "--directory", f.root, "--json")).target,
      );
      const bytes = readFileSync(join(daemon.directory, "objects", frozen.fingerprint), "utf8");
      expect(bytes).not.toContain(secret);
      const files = new Map(frozen.changes.files.map((file) => [file.newPath?.display, file]));
      expect(files.get("renamed.txt")?.omission).toBe("sensitive_path");
      expect(files.get("image")?.omission).toBe("binary");
      expect(files.get("link")?.hunks[0]?.text).toContain("+image");
    }
  } finally {
    await daemon.close();
    f.close();
  }
}, 20_000);

test("large clean files stay out of working changes and large edits retain a pinned omission", async () => {
  const f = fixture();
  try {
    const data = Buffer.alloc(17 * 1024 * 1024, 65);
    f.file("large", data);
    f.git("add", "large");
    f.git("commit", "-qm", "large");
    expect((await f.capture("worktree")).files).toHaveLength(0);
    data[0] = 66;
    f.file("large", data);
    const changed = (await f.capture("worktree")).files[0]!;
    expect(changed.omission).toBe("size_limit");
    expect(changed.hunks).toEqual([]);
    expect(changed.newOid?.hex).toBe(
      f.git("hash-object", "--no-filters", "large").toString().trim(),
    );
  } finally {
    f.close();
  }
});
