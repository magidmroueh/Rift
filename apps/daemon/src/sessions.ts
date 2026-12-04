import { importSessionSchema, targetIdSchema } from "@rift/contracts";
import type { openStorage } from "@rift/storage";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

/**
 * Importing reads a path the caller names, so these routes take the CLI credential only.
 * A browser session can never make the daemon read an arbitrary local file.
 */
export function sessionApi(storage: ReturnType<typeof openStorage>, authorized: (value?: string) => boolean) {
  const api = new Hono();
  api.use("*", async (c, next) => {
    if (!authorized(c.req.header("authorization"))) return c.json({ code: "unauthorized" }, 401);
    await next();
  });
  const repository = (value: string | undefined) => targetIdSchema.safeParse(value);
  api.get("/", (c) => {
    const id = repository(c.req.query("repository"));
    if (!id.success) return c.json({ code: "invalid_repository" }, 400);
    return c.json(storage.sessions.sources(id.data));
  });
  api.post("/", bodyLimit({ maxSize: 8192 }), async (c) => {
    const input = importSessionSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: "invalid_source" }, 400);
    const { repositoryId, path, adapter, root } = input.data;
    const file = Bun.file(path);
    if (!(await file.exists())) return c.json({ code: "source_unavailable" }, 422);
    let text: string;
    try {
      text = await file.text();
    } catch {
      return c.json({ code: "source_unreadable" }, 422);
    }
    try {
      const result = storage.sessions.importSource(repositoryId, path, adapter, text, root);
      return result ? c.json(result) : c.json({ code: "unknown_repository" }, 404);
    } catch (error) {
      if (error instanceof Error && error.message === "source_limit") return c.json({ code: "source_limit" }, 422);
      throw error;
    }
  });
  api.delete("/:id", (c) => {
    const id = targetIdSchema.safeParse(c.req.param("id"));
    const owner = repository(c.req.query("repository"));
    if (!id.success || !owner.success) return c.json({ code: "invalid_source" }, 400);
    return storage.sessions.forget(owner.data, id.data)
      ? c.json({ forgotten: id.data })
      : c.json({ code: "unknown_source" }, 404);
  });
  api.onError((_error, c) => c.json({ code: "sessions_unavailable" }, 500));
  return api;
}
