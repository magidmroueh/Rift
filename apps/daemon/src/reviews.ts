import {
  addFindingsSchema, attributionOverrideSchema, draftEditSchema, startReviewSchema, submitScoresSchema,
  targetIdSchema, updateFindingSchema,
} from "@rift/contracts";
import type { EvalDefinition } from "@rift/contracts";
import { decide, loadDefinitions, loadGates } from "@rift/evals";
import type { openStorage } from "@rift/storage";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";

export function reviewApi(storage: ReturnType<typeof openStorage>,
  authorize: (c: Context) => Response | undefined, wake: () => void) {
  const reviews = storage.reviews;
  const api = new Hono();
  /** Definitions and gates are read from the checkout on every request, so editing a rubric takes effect at once. */
  function configuration(runId: string) {
    const checkout = storage.checkoutRootOfRun(runId);
    if (!checkout) return null;
    const loaded = loadDefinitions(checkout.root);
    const gates = loadGates(checkout.root);
    // A broken definition or gate file blocks; a degraded checkout lookup only warns.
    const problems = [...loaded.problems, ...gates.problems];
    const notes = checkout.exact
      ? []
      : ["This target predates checkout tracking, so its evals and gates come from the repository's most recent checkout."];
    return { definitions: loaded.definitions, gates: gates.gates, problems, notes };
  }
  function evalState(runId: string, runFailed: boolean) {
    const config = configuration(runId);
    if (!config) return null;
    const evals = storage.scores.results(runId, config.definitions);
    return {
      verdict: decide(evals, config.gates, { runFailed, problems: config.problems }),
      evals, gates: config.gates, problems: [...config.problems, ...config.notes],
    };
  }
  api.use("*", async (c,next) => {
    const denied = authorize(c);
    if (denied) return denied;
    await next();
  });
  api.get("/targets", c => {
    const before = c.req.query("before");
    const repository = c.req.query("repository");
    if (before !== undefined && !targetIdSchema.safeParse(before).success) return c.json({code:"invalid_cursor"},400);
    if (repository !== undefined && !targetIdSchema.safeParse(repository).success) return c.json({code:"invalid_repository"},400);
    const page = reviews.targets(before, repository);
    return page ? c.json(page) : c.json({code:"invalid_cursor"},400);
  });
  api.post("/", bodyLimit({maxSize:1024}), async c => {
    const input = startReviewSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({code:"invalid_target"},400);
    const run = reviews.enqueue(input.data.targetId);
    if (!run) return c.json({code:"unknown_target"},404);
    if (run.state === "queued") wake();
    return c.json(run,run.state === "queued" ? 202 : 200);
  });
  api.use("/:id/*", async (c,next) => {
    if (!targetIdSchema.safeParse(c.req.param("id")).success) return c.json({code:"invalid_review"},400);
    await next();
  });
  api.get("/:id", c => {
    const run = reviews.get(c.req.param("id"));
    if (!run) return c.json({code:"unknown_review"},404);
    const state = evalState(run.id, run.state === "failed");
    return c.json(state ? { ...run, ...state } : run);
  });
  api.get("/:id/evals", c => {
    const id = c.req.param("id");
    if (!reviews.get(id)) return c.json({code:"unknown_review"},404);
    const config = configuration(id);
    if (!config) return c.json({code:"checkout_unavailable"},422);
    const scored = new Map(storage.scores.results(id, config.definitions).map(item => [item.name, item]));
    return c.json({
      definitions: config.definitions.map((definition: EvalDefinition) => ({
        ...definition,
        scored: scored.get(definition.name)?.score ?? null,
        outOfDate: scored.get(definition.name)?.outOfDate ?? false,
      })),
      problems: config.problems,
    });
  });
  api.post("/:id/scores", bodyLimit({maxSize:128 * 1024}), async c => {
    const id = c.req.param("id");
    const run = reviews.get(id);
    if (!run) return c.json({code:"unknown_review"},404);
    if (run.state !== "ready") return c.json({code:"review_pending"},409);
    const input = submitScoresSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({code:"invalid_scores"},400);
    const config = configuration(id);
    if (!config) return c.json({code:"checkout_unavailable"},422);
    const names = new Set<string>();
    for (const entry of input.data.scores) {
      if (names.has(entry.name)) return c.json({code:"duplicate_eval",eval:entry.name},400);
      names.add(entry.name);
    }
    const result = storage.scores.submit(id, input.data.scores, config.definitions);
    if (result.status !== 200) return c.json({code:result.code,eval:result.eval},result.status);
    return c.json(evalState(id, false));
  });
  api.get("/:id/evidence", c => {
    const list = reviews.evidenceAll(c.req.param("id"));
    return list ? c.json(list) : c.json({code:"unknown_review"},404);
  });
  api.get("/:id/evidence/:citation", c => {
    const id = targetIdSchema.safeParse(c.req.param("citation"));
    if (!id.success) return c.json({code:"invalid_citation"},400);
    const result = reviews.evidence(c.req.param("id"),id.data);
    return result ? c.json(result) : c.json({code:"unknown_citation"},404);
  });
  api.put("/:id/draft",bodyLimit({maxSize:128 * 1024}),async c => {
    const edit = draftEditSchema.safeParse(await c.req.json().catch(() => null));
    if (!edit.success) return c.json({code:"invalid_draft"},400);
    const { status, ...body } = reviews.saveDraft(c.req.param("id"),edit.data);
    return c.json(body,status);
  });
  api.post("/:id/findings",bodyLimit({maxSize:512 * 1024}),async c => {
    const input = addFindingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({code:"invalid_findings"},400);
    const { status, ...body } = reviews.addFindings(c.req.param("id"),input.data.author,input.data.findings);
    return c.json(body,status);
  });
  api.patch("/:id/findings/:finding",bodyLimit({maxSize:1024}),async c => {
    const finding = targetIdSchema.safeParse(c.req.param("finding"));
    if (!finding.success) return c.json({code:"invalid_finding"},400);
    const input = updateFindingSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({code:"invalid_status"},400);
    const result = reviews.updateFinding(c.req.param("id"),finding.data,input.data.status);
    return result ? c.json(result) : c.json({code:"unknown_finding"},404);
  });
  api.patch("/:id/attribution/:claim",bodyLimit({maxSize:4096}),async c => {
    const claim = targetIdSchema.safeParse(c.req.param("claim"));
    if (!claim.success) return c.json({code:"invalid_observation"},400);
    const input = attributionOverrideSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({code:"invalid_attribution"},400);
    const result = reviews.setAttribution(c.req.param("id"),claim.data,input.data);
    return result ? c.json(result) : c.json({code:"unknown_observation"},404);
  });
  api.onError((_error,c) => c.json({code:"review_unavailable"},500));
  return api;
}
