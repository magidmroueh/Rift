import { z } from "zod";
import { hunkSchema } from "./comparisons";
import { evalResultSchema, gateConfigSchema, verdictSchema } from "./evals";
import { attributionDetailSchema } from "./sessions";

export const startReviewSchema = z.strictObject({ targetId: z.uuid() });
export const reviewRunSchema = z.strictObject({
  id: z.uuid(),
  targetId: z.uuid(),
  state: z.enum(["queued", "ready", "failed"]),
});
export type ReviewRun = z.infer<typeof reviewRunSchema>;
export const changeSchema = z.enum(["new", "unchanged"]);
export const observationSchema = z.strictObject({
  id: z.uuid(), statement: z.string(), change: changeSchema.nullable(), attribution: attributionDetailSchema,
});
export const draftSchema = z.strictObject({
  body: z.string(),
  revision: z.int().nonnegative(),
  citationId: z.uuid().nullable(),
});
export const severitySchema = z.enum(["high", "medium", "low", "note"]);
export const findingStatusSchema = z.enum(["open", "resolved", "dismissed"]);
export type FindingStatus = z.infer<typeof findingStatusSchema>;
export const findingInputSchema = z.strictObject({
  severity: severitySchema,
  statement: z.string().min(1).max(4096),
  suggestion: z.string().max(4096).nullable().default(null),
  citations: z.array(z.uuid()).min(1).max(32),
});
export type FindingInput = z.infer<typeof findingInputSchema>;
export const addFindingsSchema = z.strictObject({
  author: z.string().min(1).max(120),
  findings: z.array(findingInputSchema).min(1).max(100),
});
export type AddFindingsInput = z.input<typeof addFindingsSchema>;
export const updateFindingSchema = z.strictObject({ status: findingStatusSchema });
export const findingSchema = z.strictObject({
  id: z.uuid(),
  author: z.string(),
  severity: severitySchema,
  statement: z.string(),
  suggestion: z.string().nullable(),
  status: findingStatusSchema,
  createdAt: z.int(),
  updatedAt: z.int(),
  citations: z.array(z.uuid()),
  carriedFrom: z.uuid().nullable(),
});
export type Finding = z.infer<typeof findingSchema>;
export const deltaSchema = z.strictObject({
  previousRunId: z.uuid(),
  previousCreatedAt: z.int(),
  unchanged: z.int().nonnegative(),
  new: z.int().nonnegative(),
  gone: z.array(z.strictObject({ id: z.uuid(), statement: z.string() })),
  carried: z.int().nonnegative(),
  stale: z.array(findingSchema),
});
export type Delta = z.infer<typeof deltaSchema>;
export const findingsResultSchema = z.strictObject({ created: z.int().nonnegative(), findings: z.array(findingSchema) });
export const reviewStateSchema = reviewRunSchema.extend({
  claims: z.array(observationSchema),
  draft: draftSchema.nullable(),
  findings: z.array(findingSchema),
  delta: deltaSchema.nullable(),
  // Absent only when the repository's checkout cannot be read for its eval definitions.
  verdict: verdictSchema.optional(),
  evals: z.array(evalResultSchema).optional(),
  gates: gateConfigSchema.optional(),
  problems: z.array(z.string()).optional(),
});
export type ReviewState = z.infer<typeof reviewStateSchema>;
export const evidenceSchema = z.strictObject({
  path: z.string().optional(),
  oldMode: z.string(),
  newMode: z.string(),
  omission: z.string().nullable(),
  hunk: hunkSchema.nullable(),
});
export type Evidence = z.infer<typeof evidenceSchema>;
export const evidenceListSchema = z.array(observationSchema.extend(evidenceSchema.shape));
export const targetPageSchema = z.strictObject({
  targets: z.array(z.strictObject({
    targetId: z.uuid(),
    repositoryId: z.uuid(),
    repository: z.string(),
    createdAt: z.int(),
    runId: z.uuid().nullable(),
    mode: z.string(),
  })),
  next: z.uuid().nullable(),
});
export type TargetPage = z.infer<typeof targetPageSchema>;
export const draftEditSchema = z.strictObject({
  body: z.string().max(16384),
  expectedRevision: z.int().nonnegative(),
  citationId: z.uuid().nullable(),
});
export type DraftEdit = z.infer<typeof draftEditSchema>;
