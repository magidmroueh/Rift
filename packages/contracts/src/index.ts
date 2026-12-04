import { z } from "zod";

export const objectFormatSchema = z.enum(["sha1", "sha256"]);

export type RepositoryProbe = {
  commonDir: string;
  commonIdentity: string;
  objectFormat: z.infer<typeof objectFormatSchema>;
  worktree: { root: string; gitDirIdentity: string } | null;
};

export const protocolMajor = 1;
export const discoverySchema = z.strictObject({
  protocolMajor: z.literal(protocolMajor),
  instanceId: z.uuid(),
  pid: z.int().positive(),
  port: z.int().min(1).max(65535),
  credentialRef: z.literal("cli-token"),
});
export const healthSchema = discoverySchema.pick({
  protocolMajor: true,
  instanceId: true,
  pid: true,
});
export const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const bootstrapSchema = z.strictObject({ token: tokenSchema });
export type Discovery = z.infer<typeof discoverySchema>;

export const healthProofSchema = healthSchema.extend({
  proof: z.string().regex(/^[0-9a-f]{64}$/),
});
export function handshakeMessage(
  identity: z.infer<typeof healthSchema>,
  challenge: string,
) {
  return [
    "rift-health",
    identity.protocolMajor,
    identity.instanceId,
    identity.pid,
    challenge,
  ].join("/");
}

export const registerRepoSchema = z.strictObject({
  directory: z
    .string()
    .startsWith("/")
    .max(4096)
    .refine((value) => !value.includes("\0")),
});
export const repositorySchema = z.strictObject({
  id: z.uuid(),
  commonDir: z.string(),
  objectFormat: objectFormatSchema,
});
export const worktreeSchema = z.strictObject({
  id: z.uuid(),
  root: z.string(),
});
export const registrationSchema = z.strictObject({
  repository: repositorySchema,
  worktree: worktreeSchema.nullable(),
});
export type Registration = z.infer<typeof registrationSchema>;

export * from "./comparisons";
export * from "./reviews";
export * from "./sessions";
export * from "./evals";
