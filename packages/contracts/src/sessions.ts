import { z } from "zod";

export const sessionAdapterSchema = z.enum(["rift-v1", "claude-code"]);
export type SessionAdapter = z.infer<typeof sessionAdapterSchema>;

/** One edit an agent reported. Only digests of the added lines are retained, never their text. */
export const sessionRecordSchema = z.strictObject({
  session: z.string().min(1).max(200),
  at: z.int().nonnegative(),
  path: z.string().min(1).max(4096).refine((value) => !value.includes("\0")),
  added: z.array(z.string().max(8192)).min(1).max(5000),
});
export type SessionRecord = z.infer<typeof sessionRecordSchema>;

export const importSessionSchema = z.strictObject({
  repositoryId: z.uuid(),
  root: z.string().startsWith("/").max(4096),
  path: z.string().startsWith("/").max(4096),
  adapter: sessionAdapterSchema,
});
export const sessionSourceSchema = z.strictObject({
  id: z.uuid(),
  path: z.string(),
  adapter: sessionAdapterSchema,
  approvedAt: z.int(),
  lastImportedAt: z.int().nullable(),
  sessions: z.int().nonnegative(),
  edits: z.int().nonnegative(),
  lines: z.int().nonnegative(),
});
export type SessionSource = z.infer<typeof sessionSourceSchema>;
export const importResultSchema = z.strictObject({
  source: sessionSourceSchema,
  imported: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  diagnostics: z.array(z.string()).max(20),
});
export const sessionSourceListSchema = z.strictObject({ sources: z.array(sessionSourceSchema) });

export const attributionSchema = z.enum(["agent", "manual", "mixed", "unknown"]);
export type Attribution = z.infer<typeof attributionSchema>;
export const attributionOverrideSchema = z.strictObject({
  attribution: z.enum(["agent", "manual", "mixed"]),
  note: z.string().max(1024).nullable().default(null),
});
export type AttributionOverride = z.input<typeof attributionOverrideSchema>;
export const attributionDetailSchema = z.strictObject({
  attribution: attributionSchema,
  source: z.enum(["computed", "override"]),
  sessions: z.array(z.string()),
  note: z.string().nullable(),
});
export type AttributionDetail = z.infer<typeof attributionDetailSchema>;
