import { z } from "zod";

export const oidSchema = z.discriminatedUnion("algorithm", [
  z.strictObject({
    algorithm: z.literal("sha1"),
    hex: z.string().regex(/^[0-9a-f]{40}$/),
  }),
  z.strictObject({
    algorithm: z.literal("sha256"),
    hex: z.string().regex(/^[0-9a-f]{64}$/),
  }),
]);
export type GitOid = z.infer<typeof oidSchema>;
const revision = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value));
export const committedTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("commit"),
    repositoryId: z.uuid(),
    revision,
    parent: z.int().positive().optional(),
  }),
  z.strictObject({
    kind: z.literal("compare"),
    repositoryId: z.uuid(),
    base: revision,
    head: revision,
    mode: z.enum(["direct", "merge-base"]),
  }),
]);
export type CommittedTarget = z.infer<typeof committedTargetSchema>;
const pathSchema = z.strictObject({ key: z.base64(), display: z.string() });
export const hunkSchema = z.strictObject({
  oldStart: z.int().nonnegative(),
  oldCount: z.int().nonnegative(),
  newStart: z.int().nonnegative(),
  newCount: z.int().nonnegative(),
  text: z.string(),
  // Absent on artifacts frozen before per-hunk redaction, so reopening them keeps working.
  omission: z.literal("sensitive_text").optional(),
});
const changeSchema = z.strictObject({
  oldPath: pathSchema.nullable(),
  newPath: pathSchema.nullable(),
  oldMode: z.string(),
  newMode: z.string(),
  oldOid: oidSchema.nullable(),
  newOid: oidSchema.nullable(),
  status: z.string(),
  hunks: z.array(hunkSchema),
  omission: z
    .enum([
      "sensitive_path",
      "sensitive_text",
      "binary",
      "non_utf8",
      "size_limit",
    ])
    .nullable(),
});
const committedChangeSetSchema = z.strictObject({
  schemaVersion: z.literal(1),
  repositoryId: z.uuid(),
  head: oidSchema,
  baseTip: oidSchema.nullable(),
  comparisonBase: oidSchema,
  mode: z.enum(["root", "parent", "direct", "merge-base"]),
  parent: z.int().positive().nullable(),
  files: z.array(changeSchema),
});
export type CommittedChangeSet = z.infer<typeof committedChangeSetSchema>;
const mutableFileSchema = changeSchema.extend({
  omission: changeSchema.shape.omission.unwrap().or(z.enum(["inaccessible", "gitlink"])).nullable(),
});
const mutableChangeSetSchema = committedChangeSetSchema.extend({
  schemaVersion: z.literal(2),
  worktreeId: z.uuid(),
  includeUntracked: z.boolean(),
  mode: z.enum(["index", "worktree"]),
  parent: z.null(),
  head: oidSchema.nullable(),
  comparisonBase: oidSchema.nullable(),
  files: z.array(mutableFileSchema),
});
export type MutableChangeSet = z.infer<typeof mutableChangeSetSchema>;
export const changeSetSchema = z.discriminatedUnion("schemaVersion", [
  committedChangeSetSchema, mutableChangeSetSchema,
]);
export type ChangeSet = z.infer<typeof changeSetSchema>;
export const frozenSchema = z.strictObject({
  id: z.uuid(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  changes: changeSetSchema,
});

// Version 1 encodes finite JSON values in UTF-8, sorting keys by UTF-16 code unit.
// Array order is semantic. The artifact schemaVersion is part of the encoded bytes.
export function canonicalBytes(value: unknown): Uint8Array {
  function encode(item: unknown): string {
    if (
      item === null ||
      typeof item === "boolean" ||
      typeof item === "string" ||
      (typeof item === "number" && Number.isFinite(item))
    )
      return JSON.stringify(item);
    if (Array.isArray(item))
      return "[" + Array.from(item, encode).join(",") + "]";
    if (
      item &&
      typeof item === "object" &&
      Object.getPrototypeOf(item) === Object.prototype
    ) {
      const record = item as Record<string, unknown>;
      return (
        "{" +
        Object.keys(record)
          .sort()
          .map((key) => JSON.stringify(key) + ":" + encode(record[key]))
          .join(",") +
        "}"
      );
    }
    throw new Error("Value cannot be represented by canonical JSON v1.");
  }
  return new TextEncoder().encode(encode(value));
}

const committedCaptureSchema = z.strictObject({
  spec: committedTargetSchema,
  worktreeId: z.uuid().optional(),
});
const mutableTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("index"), repositoryId: z.uuid() }),
  z.strictObject({ kind: z.literal("worktree"), repositoryId: z.uuid(), includeUntracked: z.boolean().optional() }),
]);
export type MutableTarget = z.infer<typeof mutableTargetSchema>;
export const captureSchema = z.union([
  committedCaptureSchema,
  z.strictObject({ spec: mutableTargetSchema, worktreeId: z.uuid() }),
]);
export const targetIdSchema = z.uuid();
export type FrozenComparison = z.infer<typeof frozenSchema>;
export type CaptureRequest = z.infer<typeof captureSchema>;
