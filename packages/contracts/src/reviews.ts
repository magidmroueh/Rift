import { z } from "zod";

export const startReviewSchema = z.strictObject({ targetId: z.uuid() });
export const reviewRunSchema = z.strictObject({
  id: z.uuid(),
  targetId: z.uuid(),
  state: z.enum(["queued", "ready", "failed"]),
});
export type ReviewRun = z.infer<typeof reviewRunSchema>;
export const draftEditSchema = z.strictObject({
  body: z.string().max(16384),
  expectedRevision: z.int().nonnegative(),
  citationId: z.uuid().nullable(),
});
export type DraftEdit = z.infer<typeof draftEditSchema>;
