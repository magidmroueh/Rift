import { z } from "zod";

export const evalNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*$/, "An eval name is lower case, digits and hyphens.");

export const evalDefinitionSchema = z.strictObject({
  name: evalNameSchema,
  description: z.string().min(1).max(200),
  weight: z.int().min(1).max(10),
  rubric: z.string().min(1).max(32_768),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.enum(["repository", "default"]),
});
export type EvalDefinition = z.infer<typeof evalDefinitionSchema>;

export const scoreInputSchema = z.strictObject({
  name: evalNameSchema,
  score: z.int().min(0).max(100),
  rationale: z.string().min(1).max(4096),
});
export const submitScoresSchema = z.strictObject({ scores: z.array(scoreInputSchema).min(1).max(32) });
export type SubmitScores = z.input<typeof submitScoresSchema>;

export const movementSchema = z.enum(["first", "improving", "regressing", "stable", "unsettled"]);
export type Movement = z.infer<typeof movementSchema>;

export const evalResultSchema = z.strictObject({
  name: evalNameSchema,
  description: z.string(),
  weight: z.int(),
  score: z.int().nullable(),
  rationale: z.string().nullable(),
  scoredAt: z.int().nullable(),
  rescored: z.boolean(),
  /** True when the rubric changed after this score was submitted. */
  outOfDate: z.boolean(),
  movement: movementSchema,
  series: z.array(z.strictObject({ runId: z.uuid(), score: z.int().nullable(), at: z.int() })),
  missing: z.boolean(),
});
export type EvalResult = z.infer<typeof evalResultSchema>;

export const gateReasonSchema = z.strictObject({
  code: z.enum(["below_minimum", "regressed", "not_stable", "out_of_date", "always_review", "unknown_eval", "unscored", "run_failed", "invalid_config"]),
  eval: evalNameSchema.nullable(),
  detail: z.string(),
});
export const verdictSchema = z.strictObject({
  state: z.enum(["pending", "ready", "human_required", "blocked"]),
  headline: z.string(),
  stabilised: z.boolean(),
  reasons: z.array(gateReasonSchema),
});
export type Verdict = z.infer<typeof verdictSchema>;

export const gateConfigSchema = z.strictObject({
  minimum: z.int().min(0).max(100).default(70),
  requireStable: z.boolean().default(true),
  failOnRegression: z.boolean().default(true),
  alwaysReview: z.array(evalNameSchema).default([]),
  perEval: z.record(evalNameSchema, z.int().min(0).max(100)).default({}),
});
export type GateConfig = z.infer<typeof gateConfigSchema>;

export const evalListSchema = z.strictObject({
  definitions: z.array(evalDefinitionSchema.extend({
    scored: z.int().nullable(),
    outOfDate: z.boolean(),
  })),
  problems: z.array(z.string()),
});

export const evalStateSchema = z.strictObject({
  verdict: verdictSchema,
  evals: z.array(evalResultSchema),
  gates: gateConfigSchema,
  problems: z.array(z.string()),
});
export type EvalState = z.infer<typeof evalStateSchema>;
