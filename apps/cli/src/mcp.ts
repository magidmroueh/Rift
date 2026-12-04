import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolve } from "node:path";
import {
  addFindings, comparisonRequest, getEvidence, getReview, getReviewEvidence, listEvals, listTargets,
  registerRepo, RiftError, submitScores, updateFinding,
} from "@rift/client";
import { findingStatusSchema, severitySchema } from "@rift/contracts";
import { z } from "zod";
import { type Connection, openReview, type ReviewSelection } from "./comparisons";

const directory = z.string().min(1).describe("Absolute path of the Git checkout. A linked worktree is fine.");
const reviewId = z.uuid().describe("Review ID from start_review or list_reviews");
const startInput = {
  directory,
  kind: z.enum(["staged", "worktree", "commit", "compare"]).describe(
    "staged: index against HEAD. worktree: working files against HEAD. commit: one commit against a parent. compare: base and head revisions.",
  ),
  includeUntracked: z.boolean().optional().describe("worktree only. Include nonignored untracked files."),
  revision: z.string().optional().describe("commit only. Any Git revision, for example HEAD or a hash."),
  parent: z.int().positive().optional().describe("commit only. Parent number of a merge, counting from 1. Defaults to 1."),
  base: z.string().optional().describe("compare only. Base branch or revision."),
  head: z.string().optional().describe("compare only. Head branch or revision."),
  direct: z.boolean().optional().describe("compare only. Compare the tips directly instead of from their merge base."),
};
type StartInput = z.infer<z.ZodObject<typeof startInput>>;
const findingInput = z.object({
  severity: severitySchema.describe("high: must fix before merge. medium: should fix. low: minor. note: observation without a required change."),
  statement: z.string().min(1).max(4096).describe("What is wrong or notable, as plain text. Name the file and line from the cited hunk."),
  suggestion: z.string().max(4096).optional().describe("Optional concrete fix."),
  citations: z.array(z.uuid()).min(1).max(32).describe("Observation IDs from this review that carry the evidence. At least one."),
});

function selectionFrom(input: StartInput): ReviewSelection {
  switch (input.kind) {
    case "staged":
      return { kind: "staged" };
    case "worktree":
      return { kind: "worktree", includeUntracked: input.includeUntracked ?? false };
    case "commit":
      if (!input.revision) throw new RiftError("invalid_target", "A commit review needs a revision.");
      return { kind: "commit", revision: input.revision, ...(input.parent === undefined ? {} : { parent: input.parent }) };
    case "compare":
      if (!input.base || !input.head) throw new RiftError("invalid_target", "A comparison needs both base and head.");
      return { kind: "compare", base: input.base, head: input.head, direct: input.direct ?? false };
    default:
      throw new RiftError("invalid_target", "Unknown review kind.");
  }
}

const movementWord: Record<string, string> = {
  first: "first run", improving: "improving", regressing: "regressing", stable: "stable", unsettled: "unsettled",
};

async function reviewPayload({ daemon, token }: Connection, id: string) {
  let review = await getReview(daemon.port, token, id);
  const deadline = Date.now() + 15_000;
  while (review.state === "queued" && Date.now() < deadline) {
    await Bun.sleep(100);
    review = await getReview(daemon.port, token, id);
  }
  const { changes } = await comparisonRequest(daemon.port, token, review.targetId);
  const observations = review.state === "ready" ? await getReviewEvidence(daemon.port, token, id) : [];
  const omitted = observations.filter((item) => item.omission).length;
  const notes = [
    "Observations are mechanical: one per retained hunk, or one per file whose content was omitted or whose only change is metadata.",
    "Hunk text is the retained evidence. Cite observation IDs when recording findings. The source checkout may have changed since.",
  ];
  if (omitted) notes.push(`${omitted} observation(s) carry no hunk text because the content was omitted; the omission field names the reason.`);
  if (review.delta) {
    const { unchanged, new: fresh, gone, carried, stale } = review.delta;
    notes.push(`Compared with review ${review.delta.previousRunId}: ${unchanged} unchanged, ${fresh} new and ${gone.length} gone observation(s); ${carried} finding(s) carried forward, ${stale.length} stale on the earlier review. Each observation's change field says new or unchanged.`);
  } else if (review.state === "ready") {
    notes.push("First review of this kind for the repository, so there is no delta.");
  }
  const credited = observations.filter((item) => item.attribution.attribution !== "unknown");
  if (credited.length) {
    const counts = new Map<string, number>();
    for (const item of credited) counts.set(item.attribution.attribution, (counts.get(item.attribution.attribution) ?? 0) + 1);
    notes.push(`Attribution from approved session sources: ${[...counts].map(([label, n]) => `${n} ${label}`).join(", ")}. An observation's attribution says agent, manual, mixed or unknown, and override means a person set it by hand.`);
  } else if (review.state === "ready") {
    notes.push("No approved session source for this repository, so every observation's attribution is unknown. Run rift session import to add one.");
  }
  const open = review.findings.filter((finding) => finding.status === "open").length;
  notes.push(review.findings.length
    ? `${open} of ${review.findings.length} finding(s) are open. Record new ones with add_findings; identical statements are not duplicated.`
    : "No findings recorded yet. Record them with add_findings, citing observation IDs.");
  if (review.state === "queued") notes.push("The review is still being prepared. Call get_review again.");
  if (review.state === "failed") notes.push("Retained evidence is unavailable for this review. Start it again after restoring the artifact.");
  const evals = (review.evals ?? []).map((item) => ({
    name: item.name,
    description: item.description,
    score: item.score,
    movement: item.movement,
    rationale: item.rationale,
    outOfDate: item.outOfDate,
    history: item.series.map((point) => point.score),
  }));
  if (review.verdict) {
    notes.unshift(
      `Verdict: ${review.verdict.headline}` +
        (review.verdict.reasons.length
          ? ` Gates: ${review.verdict.reasons.map((reason) => reason.detail).join(" ")}`
          : ""),
    );
    if (review.verdict.state === "pending") {
      notes.push("Score the evals with submit_scores. Call list_evals for the rubric of each one.");
    } else if (review.verdict.state === "human_required") {
      notes.push("Fix the causes named by the gates and score again. Scores must settle across runs before the verdict clears.");
    }
    if (evals.some((item) => item.movement === "unsettled" || item.movement === "regressing")) {
      notes.push("A score is still moving between runs, so one more loop is warranted before handing over.");
    }
  }
  return {
    verdict: review.verdict ?? null,
    evals,
    review: { id: review.id, state: review.state, targetId: review.targetId },
    target: {
      mode: changes.mode,
      head: changes.head?.hex ?? null,
      comparisonBase: changes.comparisonBase?.hex ?? null,
      files: changes.files.length,
      ...(changes.schemaVersion === 2 ? { includeUntracked: changes.includeUntracked } : {}),
    },
    observations,
    findings: review.findings,
    delta: review.delta,
    draft: review.draft,
    notes,
    reopen: `rift open ${review.id}`,
  };
}

const text = (payload: unknown) => ({ type: "text" as const, text: JSON.stringify(payload) });

async function guarded(work: () => Promise<Record<string, unknown>>) {
  try {
    const payload = await work();
    return { content: [text(payload)], structuredContent: payload };
  } catch (error) {
    const code = error instanceof RiftError ? error.code : "rift_unavailable";
    const message = error instanceof Error ? error.message : "Rift could not complete the request.";
    return { isError: true, content: [text({ code, message })] };
  }
}

export async function serveMcp(connect: () => Promise<Connection>) {
  const server = new McpServer({ name: "rift", version: "0.1.0" }, {
    instructions: [
      "Rift retains Git changes as immutable evidence and reviews them locally.",
      "Use start_review to snapshot staged, working, committed or branch changes of a checkout and read the retained hunks.",
      "Nothing is written to the repository. Reviews persist across daemon restarts and can be reopened by ID.",
    ].join(" "),
  });
  server.registerTool("start_review", {
    title: "Start a Rift review",
    description: "Snapshot the selected changes of a checkout, start the offline review and return its observations with retained hunk text. Repeating the call for unchanged input returns the same review.",
    inputSchema: startInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => guarded(async () => {
    const connection = await connect();
    const { review } = await openReview(connection, input.directory, selectionFrom(input));
    return reviewPayload(connection, review.id);
  }));
  server.registerTool("get_review", {
    title: "Read a Rift review",
    description: "Return the state, observations with retained hunk text, and saved draft of a review.",
    inputSchema: { reviewId },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => guarded(async () => reviewPayload(await connect(), input.reviewId)));
  server.registerTool("get_evidence", {
    title: "Read one cited hunk",
    description: "Return the retained evidence behind one observation of a review. A citation from another review is not found.",
    inputSchema: { reviewId, citationId: z.uuid().describe("Observation ID within the review") },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => guarded(async () => {
    const { daemon, token } = await connect();
    return { ...(await getEvidence(daemon.port, token, input.reviewId, input.citationId)), citationId: input.citationId };
  }));
  server.registerTool("list_evals", {
    title: "List the evals defined for a review",
    description: "Return every eval this repository defines, with the rubric to score it against and whether this review already has a score for it.",
    inputSchema: { reviewId },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => guarded(async () => {
    const { daemon, token } = await connect();
    const listed = await listEvals(daemon.port, token, input.reviewId);
    return {
      ...listed,
      guidance: "Read the retained hunks from get_review, judge each rubric against them, then call submit_scores once with every eval. A score is 0 to 100 and needs a rationale naming what drove it.",
    };
  }));
  server.registerTool("submit_scores", {
    title: "Score a review against its evals",
    description: "Submit a score and rationale for each eval. The batch is atomic and rescoring an eval replaces its earlier result. Returns the verdict, which says whether a human is required.",
    inputSchema: {
      reviewId,
      scores: z.array(z.object({
        name: z.string().describe("The eval name exactly as list_evals gave it"),
        score: z.int().min(0).max(100).describe("0 to 100, judged against that eval's rubric"),
        rationale: z.string().min(1).max(4096).describe("What drove the score. Name the specific thing, not a summary of the change."),
      })).min(1).max(32),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => guarded(async () => {
    const { daemon, token } = await connect();
    const state = await submitScores(daemon.port, token, input.reviewId, { scores: input.scores });
    return {
      verdict: state.verdict,
      evals: state.evals.map((item) => ({
        name: item.name, score: item.score, movement: item.movement, history: item.series.map((p) => p.score),
      })),
      stabilised: state.verdict.stabilised,
      next: state.verdict.state === "ready"
        ? "Every gate cleared. Report the verdict and stop."
        : "Fix what the gates name, then score again. Report the verdict either way.",
    };
  }));
  server.registerTool("add_findings", {
    title: "Record findings on a Rift review",
    description: "Record one or more reviewer findings against cited observations of a review. The batch is atomic: a citation outside the review rejects the whole batch. Repeating an identical batch does not duplicate findings.",
    inputSchema: {
      reviewId,
      author: z.string().min(1).max(120).optional().describe("Who is recording, for example 'claude-code subagent'. Defaults to 'agent'."),
      findings: z.array(findingInput).min(1).max(100),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => guarded(async () => {
    const { daemon, token } = await connect();
    const result = await addFindings(daemon.port, token, input.reviewId, {
      author: input.author ?? "agent",
      findings: input.findings.map((finding) => ({ ...finding, suggestion: finding.suggestion ?? null })),
    });
    return { ...result, reopen: `rift open ${input.reviewId}` };
  }));
  server.registerTool("update_finding", {
    title: "Change a finding's status",
    description: "Mark a finding open, resolved or dismissed.",
    inputSchema: { reviewId, findingId: z.uuid(), status: findingStatusSchema },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => guarded(async () => {
    const { daemon, token } = await connect();
    return { finding: await updateFinding(daemon.port, token, input.reviewId, input.findingId, input.status) };
  }));
  server.registerTool("list_reviews", {
    title: "List Rift reviews of a checkout",
    description: "List existing reviews for the repository containing a checkout, newest first, with the retained comparison kind of each.",
    inputSchema: { directory, before: z.uuid().optional().describe("Target ID from a previous page's next cursor") },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => guarded(async () => {
    const { daemon, token } = await connect();
    const { repository } = await registerRepo(resolve(input.directory), daemon.port, token);
    const page = await listTargets(daemon.port, token, { repository: repository.id, ...(input.before ? { before: input.before } : {}) });
    return {
      repository: repository.commonDir,
      reviews: page.targets.filter((row) => row.runId).map((row) => ({
        reviewId: row.runId, targetId: row.targetId, mode: row.mode, createdAt: new Date(row.createdAt).toISOString(),
      })),
      retainedWithoutReview: page.targets.filter((row) => !row.runId).length,
      next: page.next,
    };
  }));
  server.server.onclose = () => process.exit(0);
  await server.connect(new StdioServerTransport());
}
