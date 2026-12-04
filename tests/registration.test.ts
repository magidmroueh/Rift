import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createDaemonApp } from "../apps/daemon/src";
import { registrationSchema } from "../packages/contracts/src";
import { openStorage } from "../packages/storage/src";
import { daemonFixture } from "./daemon-fixture";

const run = promisify(execFile);
const git = (...args: string[]) => run("git", [
  "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
  "-c", "commit.gpgsign=false", ...args,
], { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

function rows(directory: string) {
  const db = new Database(join(directory, "rift.sqlite"), { create: false, readwrite: true });
  db.exec("PRAGMA query_only=ON");
  try {
    return {
      repositories: db.query("SELECT * FROM repositories ORDER BY id").all(),
      worktrees: db.query("SELECT * FROM worktrees ORDER BY id").all(),
    };
  } finally { db.close(); }
}

test("rift init retains linked checkout identities across concurrent calls and restart", async () => {
  const fixture = await daemonFixture();
  const root = await mkdtemp(join(tmpdir(), "rift-checkouts-"));
  const checkout = join(root, "main");
  const linked = join(root, "linked");
  const entry = resolve("apps/cli/src/index.ts");
  const register = async (directory: string) =>
    registrationSchema.parse(JSON.parse(await fixture.cli("init", directory, "--json")));
  try {
    await git("init", "-q", checkout);
    const { stdout } = await run(process.execPath, [entry, "init", "--json"], {
      cwd: checkout, env: { ...process.env, RIFT_DATA_DIR: fixture.directory },
    });
    const first = registrationSchema.parse(JSON.parse(stdout));
    expect(first.worktree?.root).toBe(await realpath(checkout));

    await git("-C", checkout, "commit", "-qm", "fixture", "--allow-empty");
    await git("-C", checkout, "worktree", "add", "-qb", "topic", linked);
    const [second, retry] = await Promise.all([register(linked), register(linked)]);
    expect(retry).toEqual(second);
    expect(second.repository).toEqual(first.repository);
    expect(second.worktree?.root).toBe(await realpath(linked));
    expect(second.worktree?.id).not.toBe(first.worktree?.id);

    await fixture.cli("daemon", "stop");
    expect(await register(checkout)).toEqual(first);
    expect(await register(linked)).toEqual(second);
    const before = rows(fixture.directory);
    expect(before.repositories).toHaveLength(1);
    expect(before.worktrees).toHaveLength(2);
    await expect(register(root)).rejects.toThrow("Could not find a Git repository");
    expect(rows(fixture.directory)).toEqual(before);
  } finally {
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("registration validates API input and authenticates before inspecting Git", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rift-registration-api-"));
  const store = openStorage(directory);
  const origin = "http://127.0.0.1:4567";
  const token = "c".repeat(64);
  const app = createDaemonApp({ pid: 1, instanceId: crypto.randomUUID(), protocolMajor: 1 },
    token, () => origin, undefined, store);
  const send = (value: unknown, headers: Record<string, string>) => app.request(origin + "/api/v1/repos", {
    method: "POST",
    headers: { host: new URL(origin).host, "content-type": "application/json", ...headers },
    body: JSON.stringify(value),
  });
  const auth = { authorization: `Bearer ${token}` };
  try {
    const bare = join(directory, "bare.git");
    await git("init", "--bare", "-q", bare);
    expect((await send({ directory: bare }, {})).status).toBe(401);
    expect((await send({ directory: bare }, { ...auth, origin: "https://example.org" })).status).toBe(403);
    expect((await send({ directory: "." }, auth)).status).toBe(400);
    expect((await send({ directory: join(directory, "missing") }, auth)).status).toBe(422);
    expect(rows(directory)).toEqual({ repositories: [], worktrees: [] });
    const response = await send({ directory: bare }, auth);
    expect(response.status).toBe(200);
    const registration = registrationSchema.parse(await response.json());
    expect(registration.worktree).toBeNull();
    expect(registration.repository.commonDir).toBe(await realpath(bare));
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("registration upgrades a v1 artifact database while preserving existing evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rift-registration-migration-"));
  try {
    const original = openStorage(directory);
    const bytes = Buffer.from("existing evidence");
    const digest = original.putArtifact(bytes, "text/plain");
    original.close();
    const db = new Database(join(directory, "rift.sqlite"));
    db.exec("DROP TABLE review_scores; DROP TABLE attribution_overrides; DROP TABLE session_edit_lines; DROP TABLE session_edits; DROP TABLE session_sources; DROP TABLE review_finding_citations; DROP TABLE review_findings; DROP TABLE review_drafts; DROP TABLE review_claims; DROP TABLE review_runs; DROP TABLE targets; DROP TABLE worktrees; DROP TABLE repositories; PRAGMA user_version=1;");
    db.close();
    const upgraded = openStorage(directory);
    try {
      expect(upgraded.readArtifact(digest)).toEqual({ available: true, bytes });
      expect(rows(directory)).toEqual({ repositories: [], worktrees: [] });
      expect((await readdir(directory)).filter(name => name.startsWith("backup-v1-"))).toHaveLength(1);
    } finally { upgraded.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
