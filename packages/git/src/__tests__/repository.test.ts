import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectRepository } from "../index";

test("detects bare, unborn and linked Git worktrees", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rift-discovery-"));
  const checkout = join(directory, "main");
  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: directory, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(proc.exitCode).toBe(0);
  };
  try {
    git("init", "--object-format=sha1", "-q", checkout);
    const first = await inspectRepository(checkout);
    expect(first.objectFormat).toBe("sha1");
    expect(first.worktree?.root).toBe(await realpath(checkout));
    git("-C", checkout, "commit", "--allow-empty", "-qm", "fixture");
    git("-C", checkout, "worktree", "add", "-qb", "topic", "../linked");
    const linked = await inspectRepository(join(directory, "linked"));
    expect(linked.commonIdentity).toBe(first.commonIdentity);
    expect(linked.worktree?.gitDirIdentity).not.toBe(first.worktree?.gitDirIdentity);
    git("init", "--bare", "-q", "bare.git");
    expect((await inspectRepository(join(directory, "bare.git"))).worktree).toBeNull();
    await expect(inspectRepository("relative")).rejects.toThrow("absolute");
    await expect(inspectRepository(directory)).rejects.toThrow();
  } finally {
    await rm(directory, {recursive:true, force:true});
  }
});
