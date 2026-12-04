import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonFixture } from "./daemon-fixture";

function fixtureGit(cwd: string) {
  return (...args: string[]) => {
    const proc = Bun.spawnSync(
      ["git", "-c", "user.name=Rift", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
    );
    if (proc.exitCode) throw new Error(proc.stderr.toString());
    return proc.stdout.toString().trim();
  };
}

// biome-ignore lint/suspicious/noExplicitAny: tool payloads are checked field by field
type Payload = any;

test("the MCP server starts, reads and lists reviews of a checkout, names capture failures and restarts the daemon on demand", async () => {
  const fixture = await daemonFixture();
  const root = mkdtempSync(join(tmpdir(), "rift-mcp-"));
  const client = new Client({ name: "rift-test", version: "0.0.0" });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    return {
      error: result.isError === true ? (JSON.parse(content[0]!.text) as { code: string; message: string }) : null,
      data: result.structuredContent as Payload,
      text: content[0]!.text,
    };
  };
  try {
    const git = fixtureGit(root);
    git("init", "-q");
    writeFileSync(join(root, "a"), "base\n");
    git("add", "a");
    git("commit", "-qm", "base");
    writeFileSync(join(root, "a"), "working\n");
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["apps/cli/src/index.ts", "mcp"],
      env: { ...process.env, RIFT_DATA_DIR: fixture.directory } as Record<string, string>,
      stderr: "pipe",
    }));
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      "add_findings", "get_evidence", "get_review", "list_evals", "list_reviews", "start_review",
      "submit_scores", "update_finding",
    ]);

    const started = await call("start_review", { directory: root, kind: "worktree" });
    expect(started.error).toBeNull();
    expect(started.data.review.state).toBe("ready");
    expect(started.data.target).toMatchObject({ mode: "worktree", files: 1, includeUntracked: false });
    expect(started.data.observations).toHaveLength(1);
    expect(started.data.observations[0]).toMatchObject({ statement: "Modified a · line 1", path: "a", omission: null });
    expect(started.data.observations[0].hunk.text).toContain("+working");
    expect(JSON.parse(started.text)).toEqual(started.data);
    expect(started.data.reopen).toBe(`rift open ${started.data.review.id}`);

    const again = await call("get_review", { reviewId: started.data.review.id });
    expect(again.data).toEqual(started.data);
    const repeated = await call("start_review", { directory: root, kind: "worktree" });
    expect(repeated.data.review.id).toBe(started.data.review.id);

    const citation = started.data.observations[0].id as string;
    const evidence = await call("get_evidence", { reviewId: started.data.review.id, citationId: citation });
    expect(evidence.data).toMatchObject({ citationId: citation, path: "a" });
    expect(evidence.data.hunk.text).toContain("+working");
    const foreign = await call("get_evidence", { reviewId: started.data.review.id, citationId: crypto.randomUUID() });
    expect(foreign.error?.code).toBe("unknown_citation");

    const listed = await call("list_reviews", { directory: root });
    expect(listed.data.reviews).toEqual([{
      reviewId: started.data.review.id, targetId: started.data.review.targetId, mode: "worktree",
      createdAt: expect.stringMatching(/^\d{4}-/),
    }]);
    expect(listed.data).toMatchObject({ retainedWithoutReview: 0, next: null });

    expect((await call("start_review", { directory: root, kind: "commit", revision: "no-such-ref" })).error?.code).toBe("unknown_revision");
    expect((await call("start_review", { directory: root, kind: "commit" })).error?.code).toBe("invalid_target");
    expect((await call("start_review", { directory: root, kind: "compare", base: "HEAD" })).error?.code).toBe("invalid_target");
    expect((await call("start_review", { directory: join(root, "missing"), kind: "staged" })).error?.code).toBe("repository_unavailable");
    expect((await call("get_review", { reviewId: crypto.randomUUID() })).error?.code).toBe("unknown_review");
    const bare = join(root, "bare.git");
    git("init", "-q", "--bare", bare);
    expect((await call("start_review", { directory: bare, kind: "staged" })).error?.code).toBe("worktree_required");

    await fixture.cli("daemon", "stop");
    const reopened = await call("get_review", { reviewId: started.data.review.id });
    expect(reopened.data).toEqual(started.data);
    expect(JSON.parse(await fixture.cli("status", "--json")).status).toBe("running");

    const statement = "Line 1 of a now says working, but nothing reads it.";
    const recorded = await call("add_findings", { reviewId: started.data.review.id, findings: [
      { severity: "high", statement, citations: [citation] },
      { severity: "note", statement: "Consider a test.", suggestion: "Add one.", citations: [citation] },
    ] });
    expect(recorded.error).toBeNull();
    expect(recorded.data.created).toBe(2);
    expect(recorded.data.findings.map((finding: Payload) => [finding.author, finding.severity, finding.status, finding.citations]))
      .toEqual([["agent", "high", "open", [citation]], ["agent", "note", "open", [citation]]]);
    const retried = await call("add_findings", { reviewId: started.data.review.id, findings: [{ severity: "high", statement, citations: [citation] }] });
    expect(retried.data.created).toBe(0);
    expect(retried.data.findings[0].id).toBe(recorded.data.findings[0].id);
    const rejected = await call("add_findings", { reviewId: started.data.review.id, findings: [{ severity: "low", statement: "x", citations: [crypto.randomUUID()] }] });
    expect(rejected.error?.code).toBe("unknown_citation");
    const dismissed = await call("update_finding", { reviewId: started.data.review.id, findingId: recorded.data.findings[1].id, status: "dismissed" });
    expect(dismissed.data.finding.status).toBe("dismissed");
    const withFindings = await call("get_review", { reviewId: started.data.review.id });
    expect(withFindings.data.findings.map((finding: Payload) => finding.status)).toEqual(["open", "dismissed"]);
    expect(withFindings.data.notes.some((note: string) => note.startsWith("1 of 2 finding(s) are open"))).toBe(true);

    const commit = await call("start_review", { directory: root, kind: "commit", revision: "HEAD" });
    expect(commit.data.target.mode).toBe("root");
    expect(commit.data.observations[0].hunk.text).toContain("+base");
    expect((await call("list_reviews", { directory: root })).data.reviews.map((row: Payload) => row.mode)).toEqual(["root", "worktree"]);

    // The agent reads the rubrics, scores every eval and gets a verdict back.
    const review = started.data.review.id as string;
    const defined = await call("list_evals", { reviewId: review });
    expect(defined.data.definitions.map((item: Payload) => item.name)).toEqual(["correctness", "security", "slop"]);
    expect(defined.data.definitions[0].rubric).toContain("Score how likely");
    expect(defined.data.definitions.every((item: Payload) => item.scored === null)).toBe(true);
    expect((await call("get_review", { reviewId: review })).data.verdict.state).toBe("pending");

    expect((await call("submit_scores", { reviewId: review, scores: [{ name: "ghost", score: 90, rationale: "x" }] })).error?.code)
      .toBe("unknown_eval");
    const low = await call("submit_scores", { reviewId: review, scores: [
      { name: "correctness", score: 88, rationale: "the retry path is covered" },
      { name: "security", score: 35, rationale: "the new branch trusts caller input" },
      { name: "slop", score: 92, rationale: "every hunk serves the task" },
    ] });
    expect(low.data.verdict.state).toBe("human_required");
    expect(low.data.verdict.reasons[0]).toMatchObject({ code: "below_minimum", eval: "security" });
    expect(low.data.stabilised).toBe(false);

    const fixed = await call("submit_scores", { reviewId: review, scores: [
      { name: "correctness", score: 88, rationale: "unchanged" },
      { name: "security", score: 90, rationale: "input is validated now" },
      { name: "slop", score: 92, rationale: "unchanged" },
    ] });
    // Still the first run of this kind, so the loop has not settled even though every score passes.
    expect(fixed.data.verdict.state).toBe("human_required");
    expect(fixed.data.verdict.reasons.map((r: Payload) => r.code)).toEqual(["not_stable"]);
    expect(fixed.data.verdict.reasons[0].detail).toContain("first scored run");

    const payload = await call("get_review", { reviewId: review });
    expect(payload.data.evals.map((item: Payload) => [item.name, item.score])).toEqual([
      ["correctness", 88], ["security", 90], ["slop", 92],
    ]);
    expect(payload.data.notes[0]).toContain("Verdict: A human is required");
    expect((await call("list_evals", { reviewId: review })).data.definitions[0].scored).toBe(88);
    expect(commit.data.delta).toBeNull();
    expect(commit.data.notes).toContain("First review of this kind for the repository, so there is no delta.");

    writeFileSync(join(root, "a"), "working again\n");
    writeFileSync(join(root, "b"), "new file\n");
    git("add", "b");
    const second = await call("start_review", { directory: root, kind: "worktree" });
    expect(second.data.review.id).not.toBe(started.data.review.id);
    expect(second.data.delta).toMatchObject({ previousRunId: started.data.review.id, unchanged: 0, new: 2, carried: 0 });
    expect(second.data.delta.gone).toEqual([{ id: citation, statement: "Modified a · line 1" }]);
    expect(second.data.delta.stale.map((finding: Payload) => finding.id)).toEqual([recorded.data.findings[0].id]);
    expect(second.data.observations.map((item: Payload) => item.change)).toEqual(["new", "new"]);
    expect(second.data.notes.some((note: string) => note.startsWith(`Compared with review ${started.data.review.id}: 0 unchanged, 2 new and 1 gone`))).toBe(true);
  } finally {
    await client.close();
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
