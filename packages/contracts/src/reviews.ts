import { z } from "zod";
import { hunkSchema } from "./comparisons";

export const startReviewSchema = z.strictObject({ targetId: z.uuid() });
export const reviewRunSchema = z.strictObject({
  id: z.uuid(),
  targetId: z.uuid(),
  state: z.enum(["queued", "ready", "failed"]),
});
export type ReviewRun = z.infer<typeof reviewRunSchema>;
export const observationSchema = z.strictObject({ id: z.uuid(), statement: z.string() });
export const draftSchema = z.strictObject({
  body: z.string(),
  revision: z.int().nonnegative(),
  citationId: z.uuid().nullable(),
});
export const reviewStateSchema = reviewRunSchema.extend({
  claims: z.array(observationSchema),
  draft: draftSchema.nullable(),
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
