import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDaemonApp } from "../apps/daemon/src";
import type { CommittedChangeSet, RepositoryProbe } from "../packages/contracts/src";
import { openStorage } from "../packages/storage/src";
import { parseSource } from "../packages/storage/src/sessions";
import { daemonFixture } from "./daemon-fixture";

const origin = "http://127.0.0.1:4592";
const token = "e".repeat(64);
const oid = (seed: string) => ({ algorithm: "sha1" as const, hex: seed.repeat(40).slice(0, 40) });
const pathOf = (display: string) => ({ key: Buffer.from(display).toString("base64"), display });
const patch = (added: string[], removed: string[] = []) => ({
  oldStart: 1, oldCount: removed.length, newStart: 1, newCount: added.length,
  text: ["@@ -1 +1 @@", ...removed.map((line) => "-" + line), ...added.map((line) => "+" + line)].join("\n") + "\n",
});
const file = (name: string, hunks: ReturnType<typeof patch>[]) => ({
  oldPath: pathOf(name), newPath: pathOf(name), oldMode: "100644", newMode: "100644",
  oldOid: oid("a"), newOid: oid("b"), status: "M", hunks, omission: null,
});

function workspace() {
  const directory = mkdtempSync(join(tmpdir(), "rift-attribution-"));
  const store = openStorage(directory);
  const probe: RepositoryProbe = {
    commonDir: join(directory, "fixture/.git"), commonIdentity: "fixture:" + directory, objectFormat: "sha1", worktree: null,
  };
  const repositoryId = store.register(probe).repository.id;
  const app = createDaemonApp({ pid: 1, instanceId: crypto.randomUUID(), protocolMajor: 1 },
    token, () => origin, undefined, store, () => { while (store.reviews.processNext()); });
  const send = (method: string, route: string, body?: unknown, headers: Record<string, string> = { authorization: "Bearer " + token }) =>
    app.request(origin + route, {
      method, headers: { host: new URL(origin).host, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const changes = (files: CommittedChangeSet["files"], seed = "1"): CommittedChangeSet => ({
    schemaVersion: 1, repositoryId, head: oid(seed), baseTip: null, comparisonBase: oid("0"),
    mode: "parent", parent: 1, files,
  });
  return {
    directory, store, repositoryId, send, changes,
    source(records: unknown[], name = "session.jsonl") {
      const path = join(directory, name);
      writeFileSync(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
      return path;
    },
    async review(files: CommittedChangeSet["files"], seed = "1") {
      const target = store.saveTarget(changes(files, seed));
      const run = await (await send("POST", "/api/v1/reviews", { targetId: target.id })).json();
      return { target, run, state: await (await send("GET", "/api/v1/reviews/" + run.id)).json() };
    },
    close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test("the parser accepts rift records, converts Claude Code tool uses and skips what it cannot trust", () => {
  const root = "/work/repo";
  const rift = parseSource([
    JSON.stringify({ session: "s1", at: 10, path: "src/a.ts", added: ["const a = 1;"] }),
    JSON.stringify({ session: "s1", at: 20, path: "/work/repo/src/b.ts", added: ["const b = 2;"] }),
    JSON.stringify({ session: "s1", at: 30, path: "/elsewhere/c.ts", added: ["const c = 3;"] }),
    JSON.stringify({ session: "s1", at: 40, path: ".env", added: ["SECRET=value"] }),
    JSON.stringify({ session: "s1", at: 50, path: "keys/server.pem", added: ["-----BEGIN"] }),
    JSON.stringify({ session: "s1", path: "src/d.ts", added: ["const d = 4;"] }),
    "{not json",
    "",
  ].join("\n"), "rift-v1", root);
  expect(rift.records.map((record) => record.path)).toEqual(["src/a.ts", "src/b.ts"]);
  expect(rift.skipped).toBe(5);
  expect(rift.diagnostics).toEqual([
    "path lies outside the checkout", "path holds credentials and was skipped",
    "record does not match the session record shape", "line is not JSON",
  ]);

  const claude = parseSource([
    JSON.stringify({ sessionId: "abc", timestamp: "2026-12-01T10:00:00.000Z", message: { content: [
      { type: "text", text: "editing" },
      { type: "tool_use", name: "Edit", input: { file_path: "/work/repo/src/a.ts", new_string: "const a = 1;\nconst b = 2;" } },
      { type: "tool_use", name: "Write", input: { file_path: "/work/repo/src/c.ts", content: "const c = 3;\n" } },
      { type: "tool_use", name: "MultiEdit", input: { file_path: "/work/repo/src/d.ts", edits: [
        { new_string: "const d = 4;" }, { new_string: "const e = 5;" },
      ] } },
      { type: "tool_use", name: "Bash", input: { command: "ls" } },
      { type: "tool_use", name: "Edit", input: { new_string: "orphan" } },
    ] } }),
    JSON.stringify({ sessionId: "abc", message: { content: "not an array" } }),
  ].join("\n"), "claude-code", root);
  expect(claude.records.map((record) => [record.path, record.added])).toEqual([
    ["src/a.ts", ["const a = 1;", "const b = 2;"]],
    ["src/c.ts", ["const c = 3;"]],
    ["src/d.ts", ["const d = 4;", "const e = 5;"]],
  ]);
  expect(claude.records[0]?.session).toBe("abc");
  expect(claude.records[0]?.at).toBe(Date.parse("2026-12-01T10:00:00.000Z"));
  expect(claude.diagnostics).toContain("incomplete tool_use entry");
});

test("observations are attributed to the agent, the human or both, and reimport replaces the index", async () => {
  const w = workspace();
  try {
    const before = await w.review([file("src/a.ts", [patch(["const a = 1;"])])]);
    expect(before.state.claims[0].attribution).toEqual({
      attribution: "unknown", source: "computed", sessions: [], note: null,
    });

    const path = w.source([
      { session: "agent-1", at: 10, path: "src/a.ts", added: ["const a = 1;", "const kept = true;"] },
      { session: "agent-1", at: 20, path: "src/both.ts", added: ["const fromAgent = 1;"] },
    ]);
    const imported = await (await w.send("POST", "/api/v1/sessions", {
      repositoryId: w.repositoryId, root: w.directory, path, adapter: "rift-v1",
    })).json();
    expect(imported).toMatchObject({ imported: 2, skipped: 0, diagnostics: [] });
    expect(imported.source).toMatchObject({ path, adapter: "rift-v1", sessions: 1, edits: 2, lines: 3 });

    // Blank added lines are never reported by a session, so they must not drag a hunk to mixed.
    const spaced = await w.review([file("src/a.ts", [patch(["const a = 1;", "", "   "])])], "9");
    expect(spaced.state.claims[0].attribution).toMatchObject({ attribution: "agent", sessions: ["agent-1"] });

    const review = await w.review([
      file("src/a.ts", [patch(["const a = 1;"])]),
      file("src/both.ts", [patch(["const fromAgent = 1;", "const byHand = 2;"])]),
      file("src/manual.ts", [patch(["const typed = 3;"])]),
      file("src/deleted.ts", [patch([], ["const gone = 4;"])]),
    ], "2");
    expect(review.state.claims.map((claim: { attribution: { attribution: string } }) => claim.attribution.attribution))
      .toEqual(["agent", "mixed", "manual", "unknown"]);
    expect(review.state.claims[0].attribution).toMatchObject({ source: "computed", sessions: ["agent-1"] });
    expect(review.state.claims[1].attribution.sessions).toEqual(["agent-1"]);
    expect(review.state.claims[2].attribution.sessions).toEqual([]);
    const evidence = await (await w.send("GET", `/api/v1/reviews/${review.run.id}/evidence`)).json();
    expect(evidence.map((item: { attribution: { attribution: string } }) => item.attribution.attribution))
      .toEqual(["agent", "mixed", "manual", "unknown"]);

    // A second import of the same path replaces the retained edits rather than adding to them.
    writeFileSync(path, JSON.stringify({ session: "agent-2", at: 30, path: "src/a.ts", added: ["const a = 1;"] }) + "\n");
    const again = await (await w.send("POST", "/api/v1/sessions", {
      repositoryId: w.repositoryId, root: w.directory, path, adapter: "rift-v1",
    })).json();
    expect(again.source).toMatchObject({ id: imported.source.id, sessions: 1, edits: 1, lines: 1 });
    const { sources } = await (await w.send("GET", `/api/v1/sessions?repository=${w.repositoryId}`)).json();
    expect(sources).toHaveLength(1);
    const after = await w.review([file("src/both.ts", [patch(["const fromAgent = 1;"])])], "3");
    expect(after.state.claims[0].attribution).toMatchObject({ attribution: "manual", sessions: [] });
  } finally { w.close(); }
});

test("session routes reject browser credentials, bad input and unknown repositories or sources", async () => {
  const w = workspace();
  try {
    const path = w.source([{ session: "s", at: 1, path: "a", added: ["x"] }]);
    const body = { repositoryId: w.repositoryId, root: w.directory, path, adapter: "rift-v1" };
    expect((await w.send("POST", "/api/v1/sessions", body, {})).status).toBe(401);
    expect((await w.send("GET", "/api/v1/sessions?repository=" + w.repositoryId, undefined, {})).status).toBe(401);
    expect((await w.send("POST", "/api/v1/sessions", { ...body, adapter: "guess" })).status).toBe(400);
    expect((await w.send("POST", "/api/v1/sessions", { ...body, path: "relative.jsonl" })).status).toBe(400);
    expect((await w.send("POST", "/api/v1/sessions", { ...body, path: join(w.directory, "absent.jsonl") })).status).toBe(422);
    expect((await w.send("POST", "/api/v1/sessions", { ...body, repositoryId: crypto.randomUUID() })).status).toBe(404);
    expect((await w.send("GET", "/api/v1/sessions?repository=nope")).status).toBe(400);
    expect((await w.send("GET", "/api/v1/sessions")).status).toBe(400);

    const imported = await (await w.send("POST", "/api/v1/sessions", body)).json();
    expect((await w.send("DELETE", `/api/v1/sessions/${crypto.randomUUID()}?repository=${w.repositoryId}`)).status).toBe(404);
    expect((await w.send("DELETE", `/api/v1/sessions/${imported.source.id}`)).status).toBe(400);
    expect((await w.send("DELETE", `/api/v1/sessions/${imported.source.id}?repository=${w.repositoryId}`)).status).toBe(200);
    expect((await (await w.send("GET", `/api/v1/sessions?repository=${w.repositoryId}`)).json()).sources).toEqual([]);
  } finally { w.close(); }
});

test("a manual override wins over the computed attribution, follows the hunk into later reviews and survives restart", async () => {
  const w = workspace();
  let reopened: ReturnType<typeof openStorage> | undefined;
  try {
    const path = w.source([{ session: "agent-1", at: 10, path: "src/a.ts", added: ["const a = 1;"] }]);
    await w.send("POST", "/api/v1/sessions", { repositoryId: w.repositoryId, root: w.directory, path, adapter: "rift-v1" });
    const review = await w.review([file("src/a.ts", [patch(["const a = 1;"])]), file("src/b.ts", [patch(["const b = 2;"])])]);
    const [a, b] = review.state.claims as { id: string }[];
    const route = `/api/v1/reviews/${review.run.id}/attribution`;
    expect((await w.send("PATCH", `${route}/${a!.id}`, { attribution: "nobody" })).status).toBe(400);
    expect((await w.send("PATCH", `${route}/not-an-observation`, { attribution: "manual" })).status).toBe(400);
    expect((await w.send("PATCH", `${route}/${crypto.randomUUID()}`, { attribution: "manual" })).status).toBe(404);
    const overridden = await w.send("PATCH", `${route}/${a!.id}`, { attribution: "manual", note: "I wrote this line myself." });
    expect(overridden.status).toBe(200);
    expect(await overridden.json()).toEqual({
      attribution: "manual", source: "override", sessions: [], note: "I wrote this line myself.",
    });
    const state = await (await w.send("GET", "/api/v1/reviews/" + review.run.id)).json();
    expect(state.claims.map((claim: { attribution: { attribution: string; source: string } }) =>
      [claim.attribution.attribution, claim.attribution.source])).toEqual([["manual", "override"], ["manual", "computed"]]);
    const evidence = await (await w.send("GET", `/api/v1/reviews/${review.run.id}/evidence`)).json();
    expect(evidence[0].attribution).toMatchObject({ attribution: "manual", source: "override" });

    // The override is keyed by the observation identity, so an unchanged hunk keeps it in the next review.
    const later = await w.review([file("src/a.ts", [patch(["const a = 1;"])]), file("src/c.ts", [patch(["const c = 3;"])])], "2");
    expect(later.state.delta).toMatchObject({ unchanged: 1, new: 1 });
    expect(later.state.claims[0].attribution).toMatchObject({ attribution: "manual", source: "override", note: "I wrote this line myself." });
    expect(later.state.claims[1].attribution.source).toBe("computed");

    w.store.close();
    reopened = openStorage(w.directory);
    const restored = reopened.reviews.get(later.run.id)!;
    expect(restored.claims[0]?.attribution).toMatchObject({ attribution: "manual", source: "override" });
    expect(reopened.sessions.sources(w.repositoryId).sources).toHaveLength(1);
  } finally {
    reopened?.close();
    rmSync(w.directory, { recursive: true, force: true });
  }
});

test("v7 upgrades a populated v6 database and keeps its reviews, findings and evidence", async () => {
  const w = workspace();
  try {
    const review = await w.review([file("src/a.ts", [patch(["const a = 1;"])])]);
    const claim = review.state.claims[0].id as string;
    await w.send("POST", `/api/v1/reviews/${review.run.id}/findings`, {
      author: "agent", findings: [{ severity: "high", statement: "keep me", citations: [claim] }],
    });
    w.store.close();
    const db = new Database(join(w.directory, "rift.sqlite"));
    db.exec(`ALTER TABLE targets DROP COLUMN worktreeId; DROP TABLE review_scores; DROP TABLE attribution_overrides; DROP TABLE session_edit_lines; DROP TABLE session_edits;
      DROP TABLE session_sources; ALTER TABLE review_claims DROP COLUMN attribution;
      ALTER TABLE review_claims DROP COLUMN attributionSessions; PRAGMA user_version=6;`);
    db.close();
    const upgraded = openStorage(w.directory);
    try {
      expect(readdirSync(w.directory).filter((name) => name.startsWith("backup-v6-"))).toHaveLength(1);
      const state = upgraded.reviews.get(review.run.id)!;
      expect(state.findings.map((finding) => finding.statement)).toEqual(["keep me"]);
      expect(state.claims[0]?.attribution).toEqual({ attribution: "unknown", source: "computed", sessions: [], note: null });
      expect(upgraded.reviews.evidence(review.run.id, claim)).toMatchObject({ path: "src/a.ts" });
      expect(upgraded.sessions.sources(w.repositoryId).sources).toEqual([]);
    } finally { upgraded.close(); }
  } finally { rmSync(w.directory, { recursive: true, force: true }); }
});

test("the CLI approves a Claude Code transcript and attributes the review it prepares", async () => {
  const fixture = await daemonFixture();
  const root = mkdtempSync(join(tmpdir(), "rift-attribution-cli-"));
  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(["git", "-c", "user.name=Rift", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd: root, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    if (proc.exitCode) throw new Error(proc.stderr.toString());
    return proc.stdout.toString().trim();
  };
  try {
    git("init", "-q");
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "b.ts"), "export const b = 2;\n");
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({
      sessionId: "cc-session", timestamp: "2026-12-02T09:00:00.000Z",
      message: { content: [{ type: "tool_use", name: "Write", input: { file_path: join(root, "a.ts"), content: "export const a = 1;\n" } }] },
    }) + "\n");
    expect(await fixture.cli("session", "list", "--directory", root)).toContain("No approved session sources");
    const imported = JSON.parse(await fixture.cli(
      "session", "import", transcript, "--directory", root, "--adapter", "claude-code", "--json"));
    expect(imported).toMatchObject({ imported: 1, skipped: 0 });
    expect(await fixture.cli("session", "list", "--directory", root)).toContain("1 session(s), 1 edit(s)");

    const { target, review } = JSON.parse(await fixture.cli("review", "--worktree", "--include-untracked", "--directory", root, "--json"));
    expect(target.changes.files.map((entry: { newPath: { display: string } }) => entry.newPath.display).sort())
      .toEqual(["a.ts", "b.ts", "transcript.jsonl"]);
    const state = JSON.parse(await fixture.cli("session", "list", "--directory", root, "--json"));
    expect(state.sources[0].adapter).toBe("claude-code");
    await fixture.cli("daemon", "stop");
    const reopened = openStorage(fixture.directory);
    try {
      const run = reopened.reviews.get(review.id)!;
      const credited = new Map(run.claims.map((claim) => [claim.statement, claim.attribution.attribution]));
      expect(credited.get("Added a.ts · line 1")).toBe("agent");
      expect(credited.get("Added b.ts · line 1")).toBe("manual");
      await fixture.cli("session", "forget", state.sources[0].id, "--directory", root);
      expect(reopened.reviews.get(review.id)?.claims.map((claim) => claim.attribution.attribution))
        .toEqual(run.claims.map((claim) => claim.attribution.attribution));
    } finally { reopened.close(); }
  } finally {
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
