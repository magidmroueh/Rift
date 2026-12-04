import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDaemonApp } from "../apps/daemon/src";
import type { CommittedChangeSet, EvalResult, RepositoryProbe } from "../packages/contracts/src";
import { decide, defaultDefinitions, loadDefinitions, loadGates, movementOf } from "../packages/evals/src";
import { openStorage } from "../packages/storage/src";

const origin = "http://127.0.0.1:4594";
const token = "f".repeat(64);
const oid = (seed: string) => ({ algorithm: "sha1" as const, hex: seed.repeat(40).slice(0, 40) });
const pathOf = (name: string) => ({ key: Buffer.from(name).toString("base64"), display: name });
const file = (name: string, added: string[]) => ({
  oldPath: pathOf(name), newPath: pathOf(name), oldMode: "100644", newMode: "100644",
  oldOid: oid("a"), newOid: oid("b"), status: "M",
  hunks: [{ oldStart: 1, oldCount: 0, newStart: 1, newCount: added.length,
    text: ["@@ -1 +1 @@", ...added.map((line) => "+" + line)].join("\n") + "\n" }],
  omission: null,
});

function definition(name: string, weight = 1, rubric = "Score it.") {
  return `---\nname: ${name}\ndescription: ${name} rubric\nweight: ${weight}\n---\n\n${rubric}\n`;
}

function workspace() {
  const directory = mkdtempSync(join(tmpdir(), "rift-evals-"));
  const checkout = mkdtempSync(join(tmpdir(), "rift-evals-checkout-"));
  const store = openStorage(directory);
  const probe: RepositoryProbe = {
    commonDir: join(checkout, ".git"), commonIdentity: "fixture:" + checkout, objectFormat: "sha1",
    worktree: { root: checkout, gitDirIdentity: "fixture-tree:" + checkout },
  };
  const repositoryId = store.register(probe).repository.id;
  const app = createDaemonApp({ pid: 1, instanceId: crypto.randomUUID(), protocolMajor: 1 },
    token, () => origin, undefined, store, () => { while (store.reviews.processNext()); });
  const send = (method: string, route: string, body?: unknown, headers: Record<string, string> = { authorization: "Bearer " + token }) =>
    app.request(origin + "/api/v1/reviews" + route, {
      method, headers: { host: new URL(origin).host, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const changes = (files: CommittedChangeSet["files"], seed: string): CommittedChangeSet => ({
    schemaVersion: 1, repositoryId, head: oid(seed), baseTip: null, comparisonBase: oid("0"),
    mode: "parent", parent: 1, files,
  });
  return {
    directory, checkout, store, repositoryId, send, probe,
    defineEval(name: string, weight = 1, rubric = "Score it.") {
      mkdirSync(join(checkout, ".rift", "evals"), { recursive: true });
      writeFileSync(join(checkout, ".rift", "evals", `${name}.md`), definition(name, weight, rubric));
    },
    gates(text: string) {
      mkdirSync(join(checkout, ".rift"), { recursive: true });
      writeFileSync(join(checkout, ".rift", "gates.toml"), text);
    },
    async run(seed: string, added: string[] = ["const a = 1;"], worktreeId?: string) {
      const target = store.saveTarget(changes([file("src/a.ts", added)], seed), worktreeId);
      const started = await (await send("POST", "", { targetId: target.id })).json();
      return started.id as string;
    },
    read: async (id: string) => (await (await send("GET", "/" + id)).json()),
    score: (id: string, scores: { name: string; score: number; rationale: string }[]) =>
      send("POST", `/${id}/scores`, { scores }),
    close: () => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
      rmSync(checkout, { recursive: true, force: true });
    },
  };
}

test("definitions come from the repository, fall back to the shipped set and survive a bad file", () => {
  const root = mkdtempSync(join(tmpdir(), "rift-definitions-"));
  try {
    expect(loadDefinitions(root).definitions.map((item) => item.name)).toEqual(["correctness", "security", "slop"]);
    expect(loadDefinitions(root).definitions.every((item) => item.source === "default")).toBe(true);
    mkdirSync(join(root, ".rift", "evals"), { recursive: true });
    writeFileSync(join(root, ".rift", "evals", "house-style.md"), definition("house-style", 2, "Follow the house rules."));
    writeFileSync(join(root, ".rift", "evals", "broken.md"), "no frontmatter here");
    // Definitions load in filename order, so the later file is the duplicate.
    writeFileSync(join(root, ".rift", "evals", "zz-dupe.md"), definition("house-style"));
    const loaded = loadDefinitions(root);
    expect(loaded.definitions.map((item) => item.name)).toEqual(["house-style"]);
    expect(loaded.definitions[0]).toMatchObject({ weight: 2, source: "repository", rubric: "Follow the house rules." });
    expect(loaded.problems).toEqual([
      "broken.md: missing frontmatter",
      'zz-dupe.md: duplicate eval name "house-style"',
    ]);
    // The digest covers the rubric, so editing it invalidates an earlier score.
    const before = loaded.definitions[0]!.digest;
    writeFileSync(join(root, ".rift", "evals", "house-style.md"), definition("house-style", 2, "Follow the new rules."));
    expect(loadDefinitions(root).definitions[0]!.digest).not.toBe(before);
    expect(defaultDefinitions().map((item) => item.digest)).toHaveLength(3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("gates load from the repository and a broken file keeps the shipped defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "rift-gates-"));
  try {
    expect(loadGates(root)).toEqual({ gates: { minimum: 70, requireStable: true, failOnRegression: true, alwaysReview: [], perEval: {} }, problems: [] });
    mkdirSync(join(root, ".rift"), { recursive: true });
    writeFileSync(join(root, ".rift", "gates.toml"), 'minimum = 85\nalwaysReview = ["security"]\n\n[perEval]\nslop = 50\n');
    expect(loadGates(root).gates).toMatchObject({ minimum: 85, alwaysReview: ["security"], perEval: { slop: 50 } });
    writeFileSync(join(root, ".rift", "gates.toml"), "minimum = 500\n");
    const bad = loadGates(root);
    expect(bad.gates.minimum).toBe(70);
    expect(bad.problems[0]).toContain("minimum");
    writeFileSync(join(root, ".rift", "gates.toml"), "minimum = [[[\n");
    expect(loadGates(root).problems).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("movement reads the series and only calls a score stable once it stops swinging", () => {
  expect(movementOf([])).toBe("first");
  expect(movementOf([80])).toBe("first");
  expect(movementOf([40, 80])).toBe("improving");
  expect(movementOf([80, 40])).toBe("regressing");
  expect(movementOf([80, 81])).toBe("stable");
  expect(movementOf([40, 90, 41, 90])).toBe("unsettled");
  expect(movementOf([88, 90, 89, 90])).toBe("stable");
  expect(movementOf([null, 90, 91])).toBe("stable");
});

const result = (name: string, score: number | null, movement: EvalResult["movement"], extra: Partial<EvalResult> = {}): EvalResult => ({
  name, description: name, weight: 1, score, rationale: score === null ? null : "because",
  scoredAt: score === null ? null : 1, rescored: false, outOfDate: false, movement,
  series: [{ runId: crypto.randomUUID(), score, at: 1 }], missing: score === null, ...extra,
});
const gates = { minimum: 70, requireStable: true, failOnRegression: true, alwaysReview: [] as string[], perEval: {} as Record<string, number> };
const clean = { runFailed: false, problems: [] as string[] };

test("the verdict turns scores into one decision and names the gate that decided it", () => {
  expect(decide([], gates, clean).state).toBe("pending");
  expect(decide([result("a", null, "first")], gates, clean).state).toBe("pending");
  expect(decide([result("a", 90, "stable"), result("b", null, "first")], gates, clean)).toMatchObject({
    state: "pending", headline: "Waiting for 1 of 2 scores.",
  });

  const ready = decide([result("a", 90, "stable"), result("b", 75, "stable")], gates, clean);
  expect(ready.state).toBe("ready");
  expect(ready.stabilised).toBe(true);
  // A single pass never clears the gate: the loop has to settle first.
  const once = decide([result("a", 90, "first")], gates, clean);
  expect(once.state).toBe("human_required");
  expect(once.reasons[0]).toMatchObject({ code: "not_stable" });
  expect(once.reasons[0]!.detail).toContain("first scored run");
  expect(decide([result("a", 90, "first")], { ...gates, requireStable: false }, clean).state).toBe("ready");

  const low = decide([result("a", 40, "stable"), result("b", 90, "stable")], gates, clean);
  expect(low.state).toBe("human_required");
  expect(low.reasons[0]).toMatchObject({ code: "below_minimum", eval: "a" });
  expect(low.headline).toContain("a scored 40, below 70");

  expect(decide([result("a", 90, "improving")], gates, clean)).toMatchObject({ state: "human_required" });
  expect(decide([result("a", 90, "regressing")], gates, clean).reasons.map((r) => r.code)).toContain("regressed");
  expect(decide([result("a", 90, "stable", { outOfDate: true })], gates, clean).reasons.map((r) => r.code)).toContain("out_of_date");
  expect(decide([result("a", 90, "stable")], { ...gates, alwaysReview: ["a"] }, clean).reasons.map((r) => r.code)).toContain("always_review");
  expect(decide([result("a", 80, "stable")], { ...gates, perEval: { a: 90 } }, clean).state).toBe("human_required");
  expect(decide([result("a", 90, "improving")], { ...gates, requireStable: false }, clean).state).toBe("ready");

  expect(decide([result("a", 90, "stable")], gates, { runFailed: true, problems: [] })).toMatchObject({ state: "blocked" });
  expect(decide([result("a", 90, "stable")], gates, { runFailed: false, problems: ["bad rubric"] })).toMatchObject({ state: "blocked" });
  expect(decide([result("a", 90, "stable")], { ...gates, alwaysReview: ["ghost"] }, clean)).toMatchObject({ state: "blocked" });
});

test("scores are stored per run, rescoring replaces, and the trend spans earlier runs", async () => {
  const w = workspace();
  try {
    w.defineEval("correctness", 3);
    w.defineEval("security");
    const first = await w.run("1");
    const pending = await w.read(first);
    expect(pending.verdict).toMatchObject({ state: "pending" });
    expect(pending.evals.map((item: EvalResult) => [item.name, item.score, item.movement]))
      .toEqual([["correctness", null, "first"], ["security", null, "first"]]);

    const listed = await (await w.send("GET", `/${first}/evals`)).json();
    expect(listed.definitions.map((item: { name: string; rubric: string }) => item.name)).toEqual(["correctness", "security"]);
    expect(listed.definitions[0].rubric).toBe("Score it.");

    expect((await w.score(first, [{ name: "correctness", score: 101, rationale: "x" }])).status).toBe(400);
    expect((await w.score(first, [{ name: "correctness", score: 50, rationale: "" }])).status).toBe(400);
    expect((await w.score(first, [{ name: "ghost", score: 50, rationale: "x" }])).status).toBe(404);
    expect((await w.score(first, [
      { name: "correctness", score: 50, rationale: "a" }, { name: "correctness", score: 60, rationale: "b" },
    ])).status).toBe(400);
    expect((await w.send("POST", `/${first}/scores`, { scores: [] })).status).toBe(400);
    expect((await w.send("POST", `/${first}/scores`, { scores: [{ name: "correctness", score: 50, rationale: "x" }] }, {})).status).toBe(401);
    // A foreign citation rejects nothing here; an unknown eval must leave the run unscored.
    expect((await w.read(first)).evals.every((item: EvalResult) => item.score === null)).toBe(true);

    const scored = await (await w.score(first, [
      { name: "correctness", score: 40, rationale: "off by one in the retry loop" },
      { name: "security", score: 95, rationale: "no boundary moved" },
    ])).json();
    expect(scored.verdict.state).toBe("human_required");
    expect(scored.verdict.reasons[0]).toMatchObject({ code: "below_minimum", eval: "correctness" });

    const rescored = await (await w.score(first, [{ name: "correctness", score: 85, rationale: "misread it" }])).json();
    expect(rescored.evals.find((item: EvalResult) => item.name === "correctness")).toMatchObject({ score: 85, rescored: true });
    expect(rescored.evals.find((item: EvalResult) => item.name === "correctness")!.series).toHaveLength(1);

    const second = await w.run("2", ["const a = 2;"]);
    await w.score(second, [
      { name: "correctness", score: 86, rationale: "still fine" },
      { name: "security", score: 96, rationale: "still fine" },
    ]);
    const after = await w.read(second);
    const correctness = after.evals.find((item: EvalResult) => item.name === "correctness")!;
    expect(correctness.series.map((point: { score: number }) => point.score)).toEqual([85, 86]);
    expect(correctness.movement).toBe("stable");
    expect(after.verdict).toMatchObject({ state: "ready", stabilised: true });

    const third = await w.run("3", ["const a = 3;"]);
    await w.score(third, [
      { name: "correctness", score: 30, rationale: "regression" },
      { name: "security", score: 96, rationale: "fine" },
    ]);
    const regressed = await w.read(third);
    expect(regressed.evals.find((item: EvalResult) => item.name === "correctness")).toMatchObject({ movement: "regressing" });
    expect(regressed.verdict.reasons.map((r: { code: string }) => r.code)).toEqual(
      expect.arrayContaining(["below_minimum", "regressed"]));
  } finally { w.close(); }
});

test("editing a rubric marks the score out of date and tightening a gate re-decides without rescoring", async () => {
  const w = workspace();
  try {
    w.defineEval("correctness", 1, "Original rubric.");
    const run = await w.run("1");
    await w.score(run, [{ name: "correctness", score: 80, rationale: "fine" }]);
    // One run is never ready, so relax stabilisation to isolate what this test is about.
    w.gates("requireStable = false\n");
    expect((await w.read(run)).verdict.state).toBe("ready");

    w.gates("minimum = 90\nrequireStable = false\n");
    const tightened = await w.read(run);
    expect(tightened.verdict.state).toBe("human_required");
    expect(tightened.verdict.reasons[0]).toMatchObject({ code: "below_minimum" });
    expect(tightened.evals[0].score).toBe(80);

    w.gates("minimum = 70\nrequireStable = false\n");
    expect((await w.read(run)).verdict.state).toBe("ready");

    w.defineEval("correctness", 1, "Rewritten rubric.");
    const stale = await w.read(run);
    expect(stale.evals[0]).toMatchObject({ outOfDate: true, score: 80 });
    expect(stale.verdict.state).toBe("human_required");
    expect(stale.verdict.reasons.map((r: { code: string }) => r.code)).toContain("out_of_date");

    w.gates("minimum = 90\nrequireStable = false\nalwaysReview = [\"ghost\"]\n");
    expect((await w.read(run)).verdict.state).toBe("blocked");
  } finally { w.close(); }
});

test("scores survive a restart and a queued run refuses them", async () => {
  const w = workspace();
  let reopened: ReturnType<typeof openStorage> | undefined;
  try {
    w.defineEval("correctness");
    const target = w.store.saveTarget({
      schemaVersion: 1, repositoryId: w.repositoryId, head: oid("7"), baseTip: null, comparisonBase: oid("0"),
      mode: "parent", parent: 1, files: [file("src/a.ts", ["const a = 1;"])],
    });
    const queued = w.store.reviews.enqueue(target.id)!;
    expect((await w.score(queued.id, [{ name: "correctness", score: 80, rationale: "x" }])).status).toBe(409);
    w.store.reviews.processNext();
    await w.score(queued.id, [{ name: "correctness", score: 80, rationale: "kept" }]);

    w.store.close();
    reopened = openStorage(w.directory);
    const definitions = loadDefinitions(w.checkout).definitions;
    const results = reopened.scores.results(queued.id, definitions);
    expect(results[0]).toMatchObject({ score: 80, rationale: "kept", outOfDate: false });
    expect(decide(results, { ...loadGates(w.checkout).gates, requireStable: false }, clean).state).toBe("ready");
  } finally {
    reopened?.close();
    rmSync(w.directory, { recursive: true, force: true });
    rmSync(w.checkout, { recursive: true, force: true });
  }
});

test("a review is gated by the checkout it was captured in, not the one seen most recently", async () => {
  const w = workspace();
  const other = mkdtempSync(join(tmpdir(), "rift-evals-other-"));
  try {
    // Two checkouts of one repository, each with its own policy.
    w.defineEval("correctness");
    w.gates("minimum = 70\nrequireStable = false\n");
    mkdirSync(join(other, ".rift", "evals"), { recursive: true });
    writeFileSync(join(other, ".rift", "evals", "correctness.md"), definition("correctness", 1, "Score it."));
    writeFileSync(join(other, ".rift", "gates.toml"), "minimum = 95\nrequireStable = false\n");
    const second = w.store.register({
      ...w.probe, worktree: { root: other, gitDirIdentity: "fixture-tree-2:" + other },
    }).worktree!;
    const first = w.store.getWorktree(
      w.store.register(w.probe).worktree!.id)!;
    expect(second.id).not.toBe(first.id);

    const lenient = await w.run("1", ["const a = 1;"], first.id);
    const strict = await w.run("2", ["const b = 2;"], second.id);
    await w.score(lenient, [{ name: "correctness", score: 80, rationale: "fine" }]);
    await w.score(strict, [{ name: "correctness", score: 80, rationale: "fine" }]);

    // The same score clears one checkout's gate and trips the other's.
    expect((await w.read(lenient)).verdict.state).toBe("ready");
    expect((await w.read(strict)).verdict).toMatchObject({ state: "human_required" });
    expect((await w.read(strict)).verdict.reasons[0].detail).toContain("below 95");

    // Touching the strict checkout last must not change the lenient review's verdict.
    w.store.register({ ...w.probe, worktree: { root: other, gitDirIdentity: "fixture-tree-2:" + other } });
    expect((await w.read(lenient)).verdict.state).toBe("ready");

    // A target captured before checkouts were recorded still resolves, and says so.
    const legacy = await w.run("3", ["const c = 3;"]);
    const state = await w.read(legacy);
    expect(state.problems.some((problem: string) => problem.includes("predates checkout tracking"))).toBe(true);
    // A degraded lookup warns but still decides, so upgrading an installation does not block old reviews.
    expect(state.verdict.state).toBe("pending");
    await w.score(legacy, [{ name: "correctness", score: 99, rationale: "fine" }]);
    expect((await w.read(legacy)).verdict.state).toBe("ready");
  } finally {
    w.close();
    rmSync(other, { recursive: true, force: true });
  }
});
