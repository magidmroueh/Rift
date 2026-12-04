import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDaemonApp } from "../apps/daemon/src";
import type { CommittedChangeSet, RepositoryProbe } from "../packages/contracts/src";
import { openStorage } from "../packages/storage/src";
import { offlineReviews } from "../packages/storage/src/reviews";

const origin = "http://127.0.0.1:4590";
const token = "d".repeat(64);
const oid = (seed: string) => ({ algorithm: "sha1" as const, hex: seed.repeat(40).slice(0, 40) });
const path = (display: string) => ({ key: Buffer.from(display).toString("base64"), display });
const hunk = (text: string, newStart = 1, newCount = 1, oldCount = 1) => ({
  oldStart: newStart, oldCount, newStart, newCount, text,
});

function changeSet(repositoryId: string, files: CommittedChangeSet["files"], seed = "1", mode: CommittedChangeSet["mode"] = "parent"): CommittedChangeSet {
  return {
    schemaVersion: 1, repositoryId, head: oid(seed), baseTip: null, comparisonBase: oid("0"),
    mode, parent: mode === "parent" ? 1 : null, files,
  };
}
const modified = (name: string, hunks: ReturnType<typeof hunk>[], omission: null | "binary" = null, newMode = "100644") => ({
  oldPath: path(name), newPath: path(name), oldMode: "100644", newMode, oldOid: oid("a"), newOid: oid("b"),
  status: "M", hunks, omission,
});

function workspace() {
  const directory = mkdtempSync(join(tmpdir(), "rift-review-"));
  const store = openStorage(directory);
  const probe: RepositoryProbe = {
    commonDir: join(directory, "fixture/.git"), commonIdentity: "fixture:" + directory, objectFormat: "sha1", worktree: null,
  };
  const repositoryId = store.register(probe).repository.id;
  const wake = () => { while (store.reviews.processNext()); };
  const app = createDaemonApp({ pid: 1, instanceId: crypto.randomUUID(), protocolMajor: 1 },
    token, () => origin, undefined, store, wake);
  const send = (method: string, route: string, body?: unknown, headers: Record<string, string> = { authorization: "Bearer " + token }) =>
    app.request(origin + "/api/v1/reviews" + route, {
      method, headers: { host: new URL(origin).host, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return {
    directory, store, repositoryId, app, send,
    async start(targetId: string) {
      const response = await send("POST", "", { targetId });
      return { status: response.status, run: await response.json() as { id: string; state: string } };
    },
    close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test("an offline review observes each retained hunk, reuses its run and scopes citations to the run", async () => {
  const w = workspace();
  try {
    const first = w.store.saveTarget(changeSet(w.repositoryId, [
      modified("src/a.ts", [hunk("@@ -1,2 +1,2 @@\n-one\n+uno\n", 1, 2, 2), hunk("@@ -9 +9,0 @@\n-nine\n", 9, 0)]),
      modified("image.png", [], "binary"),
      modified("run.sh", [], null, "100755"),
    ]));
    const second = w.store.saveTarget(changeSet(w.repositoryId, [modified("other", [hunk("+x\n")])], "2"));

    expect((await w.send("POST", "", { targetId: crypto.randomUUID() })).status).toBe(404);
    expect((await w.send("POST", "", { target: first.id })).status).toBe(400);
    const started = await w.start(first.id);
    expect(started.status).toBe(202);
    expect(started.run.state).toBe("queued");
    const again = await w.start(first.id);
    expect(again.status).toBe(200);
    expect(again.run).toMatchObject({ id: started.run.id, state: "ready" });

    const review = await (await w.send("GET", "/" + started.run.id)).json();
    expect(review.claims.map((claim: { statement: string }) => claim.statement)).toEqual([
      "Modified src/a.ts · lines 1–2", "Modified src/a.ts · line 9", "Modified image.png", "Modified run.sh",
    ]);
    expect(review.draft).toBeNull();
    const [patch, deletion, binary, mode] = review.claims as { id: string }[];
    const evidence = (claim: string, run = started.run.id) => w.send("GET", `/${run}/evidence/${claim}`);
    expect(await (await evidence(patch!.id)).json()).toMatchObject({ path: "src/a.ts", hunk: { text: "@@ -1,2 +1,2 @@\n-one\n+uno\n" } });
    expect(await (await evidence(deletion!.id)).json()).toMatchObject({ hunk: { newCount: 0, oldStart: 9 } });
    expect(await (await evidence(binary!.id)).json()).toMatchObject({ path: "image.png", omission: "binary", hunk: null });
    expect(await (await evidence(mode!.id)).json()).toMatchObject({ oldMode: "100644", newMode: "100755", hunk: null, omission: null });

    const other = await w.start(second.id);
    const otherClaim = (await (await w.send("GET", "/" + other.run.id)).json()).claims[0].id as string;
    expect((await evidence(otherClaim)).status).toBe(404);
    const stale = await w.send("PUT", `/${started.run.id}/draft`, { body: "cross-run", expectedRevision: 0, citationId: otherClaim });
    expect(stale.status).toBe(404);
    expect(await stale.json()).toEqual({ code: "unknown_citation" });
    expect((await (await w.send("GET", "/" + started.run.id)).json()).draft).toBeNull();

    const all = await (await w.send("GET", `/${started.run.id}/evidence`)).json();
    expect(all.map((item: { id: string; statement: string }) => [item.id, item.statement])).toEqual(
      review.claims.map((claim: { id: string; statement: string }) => [claim.id, claim.statement]));
    expect(all[0]).toMatchObject({ path: "src/a.ts", hunk: { text: "@@ -1,2 +1,2 @@\n-one\n+uno\n" } });
    expect(all[2]).toMatchObject({ path: "image.png", omission: "binary", hunk: null });
    expect((await w.send("GET", `/${crypto.randomUUID()}/evidence`)).status).toBe(404);
    expect((await w.send("GET", "/not-a-review")).status).toBe(400);
    expect((await w.send("GET", "/" + crypto.randomUUID())).status).toBe(404);
    expect((await w.send("GET", `/${started.run.id}/evidence/not-a-citation`)).status).toBe(400);
    expect((await w.send("GET", "/" + started.run.id, undefined, {})).status).toBe(401);
    expect((await w.send("GET", "/targets", undefined, {})).status).toBe(401);
  } finally { w.close(); }
});

test("draft writes check the saved revision, browser mutations need the daemon origin, and drafts survive restart", async () => {
  const w = workspace();
  let reopened: ReturnType<typeof openStorage> | undefined;
  try {
    const target = w.store.saveTarget(changeSet(w.repositoryId, [modified("a", [hunk("+a\n")])]));
    const pending = w.store.reviews.enqueue(target.id)!;
    const early = await w.send("PUT", `/${pending.id}/draft`, { body: "too soon", expectedRevision: 0, citationId: null });
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ code: "review_pending" });
    w.store.reviews.processNext();
    const claim = (await (await w.send("GET", "/" + pending.id)).json()).claims[0].id as string;

    const draft = (body: string, expectedRevision: number, citationId: string | null = claim, headers?: Record<string, string>) =>
      w.send("PUT", `/${pending.id}/draft`, { body, expectedRevision, citationId }, headers);
    expect((await draft("x".repeat(16385), 0)).status).toBe(400);
    const saved = await draft("First reviewer", 0);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ draft: { revision: 1, body: "First reviewer", citationId: claim } });
    const conflict = await draft("Second reviewer", 0, null);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ code: "revision_conflict", draft: { revision: 1, body: "First reviewer", citationId: claim } });
    expect((await draft("Second reviewer", 1, null)).status).toBe(200);

    const issued = await w.app.request(origin + "/api/v1/daemon/bootstrap", {
      method: "POST", headers: { host: new URL(origin).host, authorization: "Bearer " + token },
    });
    const exchange = await w.app.request(origin + "/api/v1/auth/bootstrap", {
      method: "POST", headers: { host: new URL(origin).host, origin, "content-type": "application/json" },
      body: JSON.stringify(await issued.json()),
    });
    const cookie = exchange.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect((await w.send("GET", "/" + pending.id, undefined, { cookie })).status).toBe(200);
    expect((await draft("Browser", 2, claim, { cookie })).status).toBe(403);
    expect((await draft("Browser", 2, claim, { cookie, origin })).status).toBe(200);
    expect((await draft("Browser", 3, claim, { cookie, origin: "http://127.0.0.1:1" })).status).toBe(403);

    w.store.close();
    reopened = openStorage(w.directory);
    expect(reopened.reviews.get(pending.id)).toMatchObject({
      state: "ready", draft: { revision: 3, body: "Browser", citationId: claim },
    });
    expect(reopened.reviews.evidence(pending.id, claim)).toMatchObject({ path: "a", hunk: { text: "+a\n" } });
  } finally {
    reopened?.close();
    rmSync(w.directory, { recursive: true, force: true });
  }
});

test("damaged evidence fails the job visibly, an interrupted worker leaves it queued, and restored bytes allow a retry", async () => {
  const w = workspace();
  try {
    const target = w.store.saveTarget(changeSet(w.repositoryId, [modified("a", [hunk("+a\n")])]));
    const object = join(w.directory, "objects", target.fingerprint);
    const original = readFileSync(object);
    writeFileSync(object, Buffer.from(original.toString("utf8").replace("+a", "+b")));
    const failed = await w.start(target.id);
    expect(failed.status).toBe(202);
    const state = await (await w.send("GET", "/" + failed.run.id)).json();
    expect(state).toMatchObject({ state: "failed", claims: [] });
    expect((await w.send("GET", "/targets")).ok).toBe(true);
    expect((await (await w.send("GET", "/targets")).json()).targets[0]).toMatchObject({ targetId: target.id, mode: "unavailable", runId: failed.run.id });

    writeFileSync(object, original);
    const retried = await w.start(target.id);
    expect(retried.status).toBe(202);
    expect(retried.run.id).toBe(failed.run.id);
    expect((await (await w.send("GET", "/" + failed.run.id)).json()).claims).toHaveLength(1);

    const later = w.store.saveTarget(changeSet(w.repositoryId, [modified("b", [hunk("+b\n")])], "3"));
    expect(w.store.reviews.enqueue(later.id)?.state).toBe("queued");
    w.store.close();
    const raw = new Database(join(w.directory, "rift.sqlite"));
    try {
      raw.exec("PRAGMA foreign_keys=ON");
      const crashing = offlineReviews(raw, () => { throw new Error("worker interrupted"); });
      expect(() => crashing.processNext()).toThrow("worker interrupted");
      expect(raw.query("SELECT state FROM review_runs WHERE targetId=?").get(later.id)).toEqual({ state: "queued" });
      expect(raw.query("SELECT count(*) AS n FROM review_claims c JOIN review_runs r ON r.id=c.runId WHERE r.targetId=?").get(later.id)).toEqual({ n: 0 });
    } finally { raw.close(); }
    const restarted = openStorage(w.directory);
    try {
      expect(restarted.reviews.processNext()).toBe(true);
      expect(restarted.reviews.processNext()).toBe(false);
      const run = restarted.reviews.get(restarted.reviews.enqueue(later.id)!.id);
      expect(run).toMatchObject({ state: "ready" });
      expect(run?.claims.map(claim => claim.statement)).toEqual(["Modified b · line 1"]);
    } finally { restarted.close(); }
  } finally { rmSync(w.directory, { recursive: true, force: true }); }
});

test("frozen targets page from newest to oldest and v4 upgrades a populated v3 database", async () => {
  const w = workspace();
  try {
    const ids: string[] = [];
    for (let index = 0; index < 13; index++) {
      ids.push(w.store.saveTarget(changeSet(w.repositoryId, [modified("file" + index, [hunk("+" + index + "\n")])], String(index % 10) + (index > 9 ? "a" : ""))).id);
    }
    expect(new Set(ids).size).toBe(13);
    const first = await (await w.send("GET", "/targets")).json();
    expect(first.targets).toHaveLength(12);
    expect(first.next).toBe(first.targets[11].targetId);
    expect(first.targets.map((row: { mode: string }) => row.mode)).toEqual(Array(12).fill("parent"));
    const second = await (await w.send("GET", "/targets?before=" + first.next)).json();
    expect(second.targets).toHaveLength(1);
    expect(second.next).toBeNull();
    const listed = [...first.targets, ...second.targets].map((row: { targetId: string }) => row.targetId);
    expect(new Set(listed).size).toBe(13);
    expect(listed.every(id => ids.includes(id))).toBe(true);
    const filtered = await (await w.send("GET", "/targets?repository=" + w.repositoryId)).json();
    expect(filtered.targets).toHaveLength(12);
    expect(filtered.targets.every((row: { repositoryId: string }) => row.repositoryId === w.repositoryId)).toBe(true);
    expect((await (await w.send("GET", "/targets?repository=" + crypto.randomUUID())).json()).targets).toEqual([]);
    expect((await w.send("GET", "/targets?repository=nope")).status).toBe(400);
    expect((await w.send("GET", "/targets?before=" + crypto.randomUUID())).status).toBe(400);
    expect((await w.send("GET", "/targets?before=nope")).status).toBe(400);

    w.store.close();
    const db = new Database(join(w.directory, "rift.sqlite"));
    db.exec("ALTER TABLE targets DROP COLUMN worktreeId; DROP TABLE review_scores; DROP TABLE attribution_overrides; DROP TABLE session_edit_lines; DROP TABLE session_edits; DROP TABLE session_sources; DROP TABLE review_finding_citations; DROP TABLE review_findings; DROP TABLE review_drafts; DROP TABLE review_claims; DROP TABLE review_runs; PRAGMA user_version=3;");
    db.close();
    const upgraded = openStorage(w.directory);
    try {
      expect(readdirSync(w.directory).filter(name => name.startsWith("backup-v3-"))).toHaveLength(1);
      expect(upgraded.getTarget(ids[0]!)?.changes.files[0]?.newPath?.display).toBe("file0");
      const run = upgraded.reviews.enqueue(ids[0]!)!;
      upgraded.reviews.processNext();
      expect(upgraded.reviews.get(run.id)?.claims.map(claim => claim.statement)).toEqual(["Modified file0 · line 1"]);
    } finally { upgraded.close(); }
  } finally { rmSync(w.directory, { recursive: true, force: true }); }
});

test("findings cite observations in their run, write atomically, collapse retries, change status and survive restart and upgrade", async () => {
  const w = workspace();
  let reopened: ReturnType<typeof openStorage> | undefined;
  try {
    const target = w.store.saveTarget(changeSet(w.repositoryId, [modified("a", [hunk("+a\n"), hunk("+b\n", 5)])]));
    const pending = w.store.reviews.enqueue(target.id)!;
    const path = `/${pending.id}/findings`;
    const batch = (findings: unknown[], author = "agent") => w.send("POST", path, { author, findings });
    const early = await batch([{ severity: "high", statement: "too soon", citations: [crypto.randomUUID()] }]);
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ code: "review_pending" });
    w.store.reviews.processNext();
    const [a, b] = (await (await w.send("GET", "/" + pending.id)).json()).claims.map((claim: { id: string }) => claim.id) as [string, string];
    expect((await batch([{ severity: "high", statement: "x", citations: [] }])).status).toBe(400);
    expect((await batch([])).status).toBe(400);
    expect((await batch([{ severity: "urgent", statement: "x", citations: [a] }])).status).toBe(400);
    expect((await w.send("POST", path, { author: "x", findings: [{ severity: "low", statement: "x", citations: [a] }] }, {})).status).toBe(401);

    const first = await batch([
      { severity: "high", statement: "First hunk breaks the contract.", citations: [a] },
      { severity: "medium", statement: "Second hunk needs a test.", suggestion: "Cover line 5.", citations: [a, b, a] },
    ]);
    expect(first.status).toBe(200);
    const saved = await first.json();
    expect(saved.created).toBe(2);
    expect(saved.findings[0]).toMatchObject({ author: "agent", severity: "high", status: "open", suggestion: null, citations: [a] });
    expect(saved.findings[1]).toMatchObject({ severity: "medium", suggestion: "Cover line 5.", citations: [a, b] });
    const retry = await (await batch([{ severity: "high", statement: "First hunk breaks the contract.", citations: [a] }])).json();
    expect(retry).toEqual({ created: 0, findings: [saved.findings[0]] });
    expect((await (await batch([{ severity: "high", statement: "First hunk breaks the contract.", citations: [a] }], "me")).json()).created).toBe(1);

    const second = w.store.saveTarget(changeSet(w.repositoryId, [modified("z", [hunk("+z\n")])], "2"));
    const other = w.store.reviews.enqueue(second.id)!;
    w.store.reviews.processNext();
    const foreign = w.store.reviews.get(other.id)!.claims[0]!.id;
    const rejected = await batch([
      { severity: "low", statement: "fine", citations: [a] },
      { severity: "low", statement: "foreign", citations: [foreign] },
    ]);
    expect(rejected.status).toBe(404);
    expect(await rejected.json()).toEqual({ code: "unknown_citation" });
    const state = await (await w.send("GET", "/" + pending.id)).json();
    expect(state.findings.map((finding: { statement: string }) => finding.statement)).toEqual([
      "First hunk breaks the contract.", "Second hunk needs a test.", "First hunk breaks the contract.",
    ]);

    const findingPath = `${path}/${saved.findings[1].id}`;
    const dismissed = await w.send("PATCH", findingPath, { status: "dismissed" });
    expect(dismissed.status).toBe(200);
    expect(await dismissed.json()).toMatchObject({ id: saved.findings[1].id, status: "dismissed", citations: [a, b] });
    expect((await w.send("PATCH", findingPath, { status: "gone" })).status).toBe(400);
    expect((await w.send("PATCH", `${path}/${crypto.randomUUID()}`, { status: "open" })).status).toBe(404);
    expect((await w.send("PATCH", `/${other.id}/findings/${saved.findings[1].id}`, { status: "open" })).status).toBe(404);

    w.store.close();
    reopened = openStorage(w.directory);
    expect(reopened.reviews.get(pending.id)?.findings.map(finding => finding.status)).toEqual(["open", "dismissed", "open"]);
    reopened.close();
    reopened = undefined;
    const db = new Database(join(w.directory, "rift.sqlite"));
    db.exec(`ALTER TABLE targets DROP COLUMN worktreeId; DROP TABLE review_scores; DROP TABLE review_finding_citations; DROP TABLE review_findings;
      ALTER TABLE review_runs DROP COLUMN mode; ALTER TABLE review_runs DROP COLUMN previousRunId;
      ALTER TABLE review_claims DROP COLUMN identity; ALTER TABLE review_claims DROP COLUMN change;
      DROP TABLE attribution_overrides; DROP TABLE session_edit_lines; DROP TABLE session_edits; DROP TABLE session_sources; ALTER TABLE review_claims DROP COLUMN attribution; ALTER TABLE review_claims DROP COLUMN attributionSessions; PRAGMA user_version=4;`);
    db.close();
    reopened = openStorage(w.directory);
    expect(readdirSync(w.directory).filter(name => name.startsWith("backup-v4-"))).toHaveLength(1);
    expect(reopened.reviews.get(pending.id)).toMatchObject({ state: "ready", findings: [], draft: null, delta: null });
    expect(reopened.reviews.get(pending.id)?.claims).toHaveLength(2);
    expect(reopened.reviews.addFindings(pending.id, "agent", [{ severity: "note", statement: "after upgrade", suggestion: null, citations: [a] }]))
      .toMatchObject({ status: 200, created: 1 });
  } finally {
    reopened?.close();
    rmSync(w.directory, { recursive: true, force: true });
  }
});

test("a repeated review reports new, unchanged and gone observations, carries open findings forward and leaves stale ones behind", async () => {
  const w = workspace();
  let reopened: ReturnType<typeof openStorage> | undefined;
  try {
    const earlier = w.store.saveTarget(changeSet(w.repositoryId, [
      modified("a", [hunk("@@ -1 +1 @@ context\n-x\n+y\n")]),
      modified("b", [hunk("+b\n")]),
      modified("bin", [], "binary"),
    ]));
    const first = await w.start(earlier.id);
    const before = await (await w.send("GET", "/" + first.run.id)).json();
    expect(before.delta).toBeNull();
    expect(before.claims.map((claim: { change: unknown }) => claim.change)).toEqual([null, null, null]);
    const [a, b, bin] = before.claims.map((claim: { id: string }) => claim.id) as [string, string, string];
    const recorded = await (await w.send("POST", `/${first.run.id}/findings`, { author: "agent", findings: [
      { severity: "high", statement: "a is wrong", citations: [a] },
      { severity: "medium", statement: "b lacks a test", citations: [b] },
      { severity: "low", statement: "a and b together", citations: [a, b] },
      { severity: "note", statement: "binary noted", citations: [bin] },
    ] })).json();
    const [onA, onB, onBoth, onBin] = recorded.findings as { id: string }[];
    expect((await w.send("PATCH", `/${first.run.id}/findings/${onBin!.id}`, { status: "dismissed" })).status).toBe(200);

    const unrelated = w.store.saveTarget(changeSet(w.repositoryId, [modified("a", [hunk("@@ -1 +1 @@\n-x\n+y\n")])], "9", "direct"));
    const other = await w.start(unrelated.id);
    expect((await (await w.send("GET", "/" + other.run.id)).json()).delta).toBeNull();

    const later = w.store.saveTarget(changeSet(w.repositoryId, [
      modified("a", [hunk("@@ -7 +7 @@ moved\n-x\n+y\n", 7)]),
      modified("b", [hunk("+bb\n")]),
      modified("bin", [], "binary"),
      modified("c", [hunk("+c\n")]),
    ], "2"));
    const second = await w.start(later.id);
    const after = await (await w.send("GET", "/" + second.run.id)).json();
    expect(after.claims.map((claim: { statement: string; change: string }) => [claim.statement, claim.change])).toEqual([
      ["Modified a · line 7", "unchanged"], ["Modified b · line 1", "new"], ["Modified bin", "unchanged"], ["Modified c · line 1", "new"],
    ]);
    expect(after.delta).toMatchObject({
      previousRunId: first.run.id, unchanged: 2, new: 2, carried: 1,
      gone: [{ id: b, statement: "Modified b · line 1" }],
    });
    expect(after.delta.stale.map((finding: { id: string }) => finding.id).sort()).toEqual([onB!.id, onBoth!.id].sort());
    expect(after.findings).toHaveLength(1);
    expect(after.findings[0]).toMatchObject({ statement: "a is wrong", status: "open", carriedFrom: onA!.id, citations: [after.claims[0].id] });
    const evidence = await (await w.send("GET", `/${second.run.id}/evidence`)).json();
    expect(evidence.map((item: { change: string }) => item.change)).toEqual(["unchanged", "new", "unchanged", "new"]);
    expect((await w.start(later.id)).run.id).toBe(second.run.id);
    expect((await (await w.send("GET", "/" + second.run.id)).json()).findings).toHaveLength(1);

    expect((await w.send("PATCH", `/${first.run.id}/findings/${onB!.id}`, { status: "resolved" })).status).toBe(200);
    expect((await (await w.send("GET", "/" + second.run.id)).json()).delta.stale.map((finding: { id: string }) => finding.id)).toEqual([onBoth!.id]);

    w.store.close();
    const db = new Database(join(w.directory, "rift.sqlite"));
    db.exec(`ALTER TABLE targets DROP COLUMN worktreeId; DROP TABLE review_scores; ALTER TABLE review_runs DROP COLUMN mode; ALTER TABLE review_runs DROP COLUMN previousRunId;
      ALTER TABLE review_claims DROP COLUMN identity; ALTER TABLE review_claims DROP COLUMN change;
      ALTER TABLE review_findings DROP COLUMN carriedFrom;
      DROP TABLE attribution_overrides; DROP TABLE session_edit_lines; DROP TABLE session_edits; DROP TABLE session_sources; ALTER TABLE review_claims DROP COLUMN attribution; ALTER TABLE review_claims DROP COLUMN attributionSessions; PRAGMA user_version=5;`);
    db.close();
    reopened = openStorage(w.directory);
    expect(readdirSync(w.directory).filter(name => name.startsWith("backup-v5-"))).toHaveLength(1);
    const legacy = reopened.reviews.get(second.run.id)!;
    expect(legacy.delta).toBeNull();
    expect(legacy.claims.map(claim => claim.change)).toEqual([null, null, null, null]);
    expect(legacy.findings[0]?.carriedFrom).toBeNull();
    const fresh = reopened.saveTarget(changeSet(w.repositoryId, [modified("d", [hunk("+d\n")])], "3"));
    const run = reopened.reviews.enqueue(fresh.id)!;
    reopened.reviews.processNext();
    expect(reopened.reviews.get(run.id)?.delta).toBeNull();
  } finally {
    reopened?.close();
    rmSync(w.directory, { recursive: true, force: true });
  }
});
