import { z } from "zod";

export const objectFormatSchema = z.enum(["sha1", "sha256"]);

export type RepositoryProbe = {
  commonDir: string;
  commonIdentity: string;
  objectFormat: z.infer<typeof objectFormatSchema>;
  worktree: { root: string; gitDirIdentity: string } | null;
};
