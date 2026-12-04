import {
  addFindingsSchema, attributionOverrideSchema, draftEditSchema, startReviewSchema, targetIdSchema, updateFindingSchema,
} from "@rift/contracts";
import type { openStorage } from "@rift/storage";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";

export function reviewApi(reviews: ReturnType<typeof openStorage>["reviews"],
  authorize: (c: Context) => Response | undefined, wake: () => void) {
  const api = new Hono();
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
    return run ? c.json(run) : c.json({code:"unknown_review"},404);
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
