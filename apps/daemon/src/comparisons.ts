import { captureSchema, targetIdSchema } from "@rift/contracts";
import { directoryIdentity, freezeCommitted, freezeMutable, inspectRepository } from "@rift/git";
import type { openStorage } from "@rift/storage";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

type Storage = ReturnType<typeof openStorage>;
const captureErrors = new Set([
  "unknown_revision", "invalid_parent", "missing_parent", "unrelated_history",
  "shallow_history", "ambiguous_merge_base", "diff_limit", "git_unavailable",
  "missing_head", "unsupported_platform", "unmerged_index", "unsupported_index_entry",
]);

export function comparisonApi(storage: Storage, authorized: (value?: string) => boolean) {
  const api = new Hono();
  api.use("*", async (c, next) => {
    if (!authorized(c.req.header("authorization")))
      return c.json({ code: "unauthorized" }, 401);
    await next();
  });
  api.post("/", bodyLimit({ maxSize: 8192 }), async (c) => {
    const input = captureSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: "invalid_target" }, 400);
    const { spec, worktreeId } = input.data;
    const repo = storage.getRepository(spec.repositoryId);
    const tree = worktreeId ? storage.getWorktree(worktreeId) : null;
    if (!repo || (worktreeId && tree?.repositoryId !== repo.id))
      return c.json({ code: "unknown_registration" }, 404);
    const cwd = tree?.root ?? repo.commonDir;
    const matches = async () => {
      if (!tree) return await directoryIdentity(cwd) === repo.identity;
      const current = await inspectRepository(cwd);
      return current.commonIdentity === repo.identity && current.worktree?.gitDirIdentity === tree.identity;
    };
    if (!await matches().catch(() => false)) return c.json({ code: "registration_changed" }, 409);
    let changes;
    try {
      if (spec.kind === "commit" || spec.kind === "compare") {
        changes = await freezeCommitted(cwd, repo.objectFormat, spec);
      } else {
        if (!tree) return c.json({ code: "worktree_required" }, 400);
        changes = await freezeMutable(cwd, repo.objectFormat, spec, tree.id);
      }
    } catch (error) {
      if (error instanceof Error && error.message === "concurrent_modification")
        return c.json({ code: error.message }, 409);
      const code = error instanceof Error && captureErrors.has(error.message) ? error.message : "comparison_unavailable";
      return c.json({ code }, 422);
    }
    if (!await matches().catch(() => false)) return c.json({ code: "registration_changed" }, 409);
    return c.json(storage.saveTarget(changes, worktreeId));
  });
  api.get("/:id", (c) => {
    const id = targetIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ code: "invalid_id" }, 400);
    const target = storage.getTarget(id.data);
    return target ? c.json(target) : c.json({ code: "unknown_target" }, 404);
  });
  api.onError((error, c) => {
    if (error.message === "diff_limit") return c.json({ code: "diff_limit" }, 422);
    return c.json({ code: "evidence_unavailable" }, 500);
  });
  return api;
}
