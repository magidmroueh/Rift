import { createDaemonApp } from "../apps/daemon/src";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalBytes, frozenSchema, reviewRunSchema } from "../packages/contracts/src";
import { freezeCommitted, inspectRepository } from "../packages/git/src";
import { daemonFixture } from "./daemon-fixture";
import { openStorage } from "../packages/storage/src";

function fixtureGit(cwd: string) {
  return (...args: string[]) => {
    const p = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Rift",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd,
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );
    if (p.exitCode) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
}

test("v1 canonical JSON preserves array order and sorts nested keys", () => {
  const encoded = canonicalBytes({ z: ["é", 1], a: { t: true, a: null } });
  expect(Buffer.from(encoded).toString()).toBe(
    '{"a":{"a":null,"t":true},"z":["é",1]}',
  );
  expect(() => canonicalBytes({ bad: undefined })).toThrow();
});

test("root and direct comparisons freeze hunks, preserve index bytes and omit sensitive content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rift-target-"));
  const state = mkdtempSync(join(tmpdir(), "rift-store-"));
  const store = openStorage(state);
  const git = fixtureGit(dir);
  try {
    git("init", "-q");
    writeFileSync(join(dir, "main.txt"), "one\n");
    writeFileSync(join(dir, ".env"), "VALUE=private\n");
    symlinkSync("main.txt", join(dir, "alias"));
    git("add", "--all");
    git("commit", "-qm", "root");
    const repo = store.register(await inspectRepository(dir)).repository;
    const root = await freezeCommitted(dir, repo.objectFormat, {
      kind: "commit",
      repositoryId: repo.id,
      revision: "HEAD",
    });
    expect(root.mode).toBe("root");
    const first = root.files.find(
      (file) => file.newPath?.display === "main.txt",
    );
    expect(first?.hunks[0]?.newStart).toBe(1);
    expect(first?.hunks[0]?.text).toContain("+one");
    expect(
      root.files.find((file) => file.newPath?.display === "alias")?.newMode,
    ).toBe("120000");
    expect(
      root.files.find((file) => file.newPath?.display === ".env")?.omission,
    ).toBe("sensitive_path");
    expect(JSON.stringify(root)).not.toContain("VALUE=private");
    const frozen = store.saveTarget(root);
    writeFileSync(join(dir, "main.txt"), "two\n");
    git("commit", "-qam", "next");
    const index = readFileSync(join(dir, ".git/index"));
    for (const mode of ["direct", "merge-base"] as const) {
      const comparison = await freezeCommitted(dir, repo.objectFormat, {
        kind: "compare",
        repositoryId: repo.id,
        base: "HEAD~",
        head: "HEAD",
        mode,
      });
      expect(comparison.files[0]?.hunks[0]?.text).toContain("+two");
      expect(comparison.comparisonBase).toEqual(root.head);
    }
    expect(readFileSync(join(dir, ".git/index"))).toEqual(index);
    expect(store.getTarget(frozen.id)).toEqual(frozen);
    expect(store.saveTarget(root).id).toBe(frozen.id);
  } finally {
    store.close();
    rmSync(dir, { recursive: true });
    rmSync(state, { recursive: true });
  }
});

test("merge review selects first or explicit parent and separates unrelated history from unknown revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "rift-merge-"));
  const git = fixtureGit(root);
  try {
    git("init", "-q", "-b", "main");
    git("commit", "--allow-empty", "-qm", "root");
    git("checkout", "-qb", "side");
    writeFileSync(join(root, "side"), "side");
    git("add", "--all");
    git("commit", "-qm", "side");
    const side = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    writeFileSync(join(root, "main"), "main");
    git("add", "--all");
    git("commit", "-qm", "main");
    const main = git("rev-parse", "HEAD");
    git("merge", "--no-ff", "--no-edit", "side");
    const spec = {
      kind: "commit" as const,
      repositoryId: crypto.randomUUID(),
      revision: "HEAD",
    };
    expect(
      (await freezeCommitted(root, "sha1", spec)).comparisonBase?.hex,
    ).toBe(main);
    expect(
      (await freezeCommitted(root, "sha1", { ...spec, parent: 2 }))
        .comparisonBase?.hex,
    ).toBe(side);
    await expect(
      freezeCommitted(root, "sha1", { ...spec, parent: 3 }),
    ).rejects.toThrow("invalid_parent");
    await expect(
      freezeCommitted(root, "sha1", {
        ...spec,
        revision: "missing-fixture-ref",
      }),
    ).rejects.toThrow("unknown_revision");
    git("checkout", "--orphan", "another");
    git("commit", "--allow-empty", "-qm", "other history");
    await expect(
      freezeCommitted(root, "sha1", {
        kind: "compare",
        repositoryId: spec.repositoryId,
        base: "main",
        head: "another",
        mode: "merge-base",
      }),
    ).rejects.toThrow("unrelated_history");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("criss-cross tips have two merge bases and shallow history stays offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rift-history-"));
  const git = fixtureGit(dir);
  const repositoryId = crypto.randomUUID();
  try {
    git("init", "-qb", "main");
    git("commit", "--allow-empty", "-qm", "root");
    const tree = git("rev-parse", "HEAD^{tree}");
    const left = git("commit-tree", tree, "-p", "HEAD", "-m", "left");
    const right = git("commit-tree", tree, "-p", "HEAD", "-m", "right");
    const a = git("commit-tree", tree, "-p", left, "-p", right, "-m", "a");
    const b = git("commit-tree", tree, "-p", right, "-p", left, "-m", "b");
    git("update-ref", "refs/heads/main", a);
    git("update-ref", "refs/heads/other", b);
    const spec = { kind: "compare", mode: "merge-base", repositoryId, base: a, head: b } as const;
    await expect(freezeCommitted(dir, "sha1", spec)).rejects.toThrow("ambiguous_merge_base");
    expect((await freezeCommitted(dir, "sha1", { ...spec, mode: "direct" })).comparisonBase.hex).toBe(a);

    const shallow = join(dir, "shallow");
    git("clone", "-q", "--depth=1", "--no-single-branch", "file://" + dir, shallow);
    fixtureGit(shallow)("remote", "remove", "origin");
    // Retain the second shallow tip by ID even after removing the remote refs.
    await expect(freezeCommitted(shallow, "sha1", spec)).rejects.toThrow("shallow_history");
    await expect(freezeCommitted(shallow, "sha1", {
      kind: "commit", repositoryId, revision: a,
    })).rejects.toThrow("missing_parent");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI reopens a linked worktree comparison after the branch moves, restart and checkout relocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rift-linked-"));
  const fixture = await daemonFixture();
  const git = fixtureGit(dir);
  try {
    git("init", "-qb", "main");
    writeFileSync(join(dir, "file"), "base\n");
    git("add", "file");
    git("commit", "-qm", "base");
    const linked = join(dir, "linked");
    git("worktree", "add", "-qb", "feature", linked);
    const branch = fixtureGit(linked);
    writeFileSync(join(linked, "file"), "captured\n");
    branch("commit", "-qam", "feature");
    writeFileSync(join(linked, "file"), "uncommitted\n");
    const index = branch("rev-parse", "--path-format=absolute", "--git-path", "index");
    const source = () => [branch("show-ref"), readFileSync(index), readFileSync(join(linked, "file"))];
    const before = source();
    const review = async () => {
      const output = JSON.parse(await fixture.cli("review", "--directory", linked, "--base", "main", "--head", "HEAD", "--json"));
      return { target: frozenSchema.parse(output.target), review: reviewRunSchema.parse(output.review) };
    };
    const opened = await review();
    const first = opened.target;
    expect(opened.review.targetId).toBe(first.id);
    expect(first.changes.head?.hex).toBe(branch("rev-parse", "HEAD"));
    expect(first.changes.comparisonBase?.hex).toBe(branch("rev-parse", "main"));
    expect(first.changes.files[0]?.hunks[0]?.text).toContain("+captured");
    expect(await review()).toEqual({ target: first, review: { ...opened.review, state: "ready" } });
    expect(source()).toEqual(before);
    branch("commit", "-qam", "later");
    await fixture.cli("daemon", "stop");
    renameSync(linked, join(dir, "relocated"));
    expect(JSON.parse(await fixture.cli("show", first.id, "--json"))).toEqual(first);
    expect(await fixture.cli("show", first.id)).toContain("+captured");
  } finally {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("v3 upgrades a populated v2 registration and preserves its composite worktree identity", async () => {
  const state = mkdtempSync(join(tmpdir(), "rift-v2-"));
  const root = mkdtempSync(join(tmpdir(), "rift-v2-checkout-"));
  try {
    fixtureGit(root)("init", "-q");
    const probe = await inspectRepository(root);
    const repositoryId = crypto.randomUUID();
    const worktreeId = crypto.randomUUID();
    const db = new Database(join(state, "rift.sqlite"));
    try {
      db.exec(`
        CREATE TABLE artifacts(digest TEXT PRIMARY KEY NOT NULL, mediaType TEXT NOT NULL, storageVersion INTEGER NOT NULL,
          byteLength INTEGER NOT NULL CHECK(byteLength >= 0), createdAt INTEGER NOT NULL) STRICT;
        CREATE TABLE repositories(id TEXT PRIMARY KEY NOT NULL, identity TEXT NOT NULL UNIQUE, commonDir TEXT NOT NULL,
          objectFormat TEXT NOT NULL CHECK(objectFormat IN ('sha1','sha256')), createdAt INTEGER NOT NULL, lastSeenAt INTEGER NOT NULL) STRICT;
        CREATE TABLE worktrees(id TEXT PRIMARY KEY NOT NULL, repositoryId TEXT NOT NULL REFERENCES repositories(id),
          identity TEXT NOT NULL, root TEXT NOT NULL, lastSeenAt INTEGER NOT NULL, UNIQUE(repositoryId, identity)) STRICT;
        PRAGMA user_version=2;`);
      db.query("INSERT INTO repositories VALUES(?,?,?,?,0,0)").run(repositoryId, probe.commonIdentity, probe.commonDir, probe.objectFormat);
      db.query("INSERT INTO worktrees VALUES(?,?,?,?,0)").run(worktreeId, repositoryId, probe.worktree!.gitDirIdentity, probe.worktree!.root);
    } finally { db.close(); }
    const upgraded = openStorage(state);
    try {
      const registration = upgraded.register(probe);
      expect(registration.repository.id).toBe(repositoryId);
      expect(registration.worktree?.id).toBe(worktreeId);
      fixtureGit(root)("commit", "-qm", "first", "--allow-empty");
      const target = upgraded.saveTarget(await freezeCommitted(root, probe.objectFormat, {
        kind: "commit", repositoryId, revision: "HEAD",
      }));
      expect(upgraded.getTarget(target.id)).toEqual(target);
    } finally { upgraded.close(); }
  } finally {
    rmSync(state, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file type change retains deletion and addition hunks against the same path", async () => {
  const root = mkdtempSync(join(tmpdir(), "rift-file-type-"));
  const git = fixtureGit(root);
  try {
    git("init", "-q");
    writeFileSync(join(root, "a"), "original\n");
    writeFileSync(join(root, "z"), "before\n");
    git("add", ".");
    git("commit", "-qm", "regular");
    rmSync(join(root, "a"));
    symlinkSync("z", join(root, "a"));
    writeFileSync(join(root, "z"), "after\n");
    git("commit", "-qam", "link");
    const result = await freezeCommitted(root, "sha1", {
      kind: "commit", repositoryId: crypto.randomUUID(), revision: "HEAD",
    });
    const [link, regular] = result.files;
    expect(link?.status).toBe("T");
    expect(link?.hunks).toHaveLength(2);
    expect(link?.hunks[0]?.text).toContain("-original");
    expect(link?.hunks[1]?.text).toContain("+z");
    expect(regular?.hunks[0]?.text).toContain("+after");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("target endpoints validate authentication, input and checkout identity", async () => {
  const state = mkdtempSync(join(tmpdir(), "rift-target-api-"));
  const root = mkdtempSync(join(tmpdir(), "rift-target-repo-"));
  const store = openStorage(state);
  try {
    const origin = "http://127.0.0.1:4567";
    const token = "a".repeat(64);
    const app = createDaemonApp({ pid: 1, instanceId: crypto.randomUUID(), protocolMajor: 1 },
      token, () => origin, undefined, store);
    const send = (body: unknown, authorized = true) => app.request(origin + "/api/v1/targets", {
      method: "POST", headers: { host: "127.0.0.1:4567", "content-type": "application/json",
        ...(authorized ? { authorization: "Bearer " + token } : {}) },
      body: JSON.stringify(body),
    });
    expect((await send({}, false)).status).toBe(401);
    expect((await send({})).status).toBe(400);
    const git = fixtureGit(root);
    git("init", "-q");
    const { repository, worktree } = store.register(await inspectRepository(root));
    const spec = { kind: "commit", repositoryId: repository.id, revision: "HEAD" };
    expect((await send({ spec, worktreeId: crypto.randomUUID() })).status).toBe(404);
    expect(await (await send({ spec, worktreeId: worktree!.id })).json()).toEqual({ code: "unknown_revision" });
    renameSync(join(root, ".git"), join(root, "previous"));
    git("init", "-q");
    expect((await send({ spec, worktreeId: worktree!.id })).status).toBe(409);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});
