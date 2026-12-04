import { reviewApi } from "./reviews";
import { comparisonApi } from "./comparisons";
import { sessionApi } from "./sessions";
import { Database } from "bun:sqlite";
import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootstrapSchema,
  type Discovery,
  handshakeMessage,
  protocolMajor,
  registerRepoSchema,
} from "@rift/contracts";
import { inspectRepository } from "@rift/git";
import { openStorage } from "@rift/storage";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";

export const dataDirectory = resolve(
  process.env.RIFT_DATA_DIR ?? join(homedir(), ".rift"),
);
export const daemonEntrypoint = fileURLToPath(new URL("./main.ts", import.meta.url));
const assets = fileURLToPath(new URL("../../web/src/", import.meta.url));

function privateDirectory() {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dataDirectory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  ) {
    throw new Error(
      "Rift requires a data directory owned by you with mode 0700.",
    );
  }
}

const randomToken = () => randomBytes(32).toString("hex");

function writePrivate(name: string, data: string) {
  const destination = join(dataDirectory, name);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, data, { mode: 0o600, flag: "wx" });
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function createDaemonApp(
  identity: Pick<Discovery, "instanceId" | "pid" | "protocolMajor">,
  cliToken: string,
  getOrigin: () => string,
  stop?: () => void,
  storage?: ReturnType<typeof openStorage>,
  wakeReviews: () => void = () => {},
) {
  const bearer = Buffer.from(`Bearer ${cliToken}`);
  const bootstraps = new Map<string, number>();
  const sessions = new Map<string, number>();
  const app = new Hono();
  const pending = (map: Map<string, number>) => {
    for (const [key, expires] of map) {
      if (expires <= Date.now()) map.delete(key);
    }
    return map.size;
  };

  app.use("*", async (c, next) => {
    const host = c.req.header("host");
    const requestOrigin = c.req.header("origin");
    if (
      host !== new URL(getOrigin()).host ||
      (requestOrigin && requestOrigin !== getOrigin())
    ) {
      return c.json({ code: "origin_rejected" }, 403);
    }
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    await next();
  });

  const cliAuthorized = (value: string | undefined) => {
    const candidate = Buffer.from(value ?? "");
    return (
      candidate.length === bearer.length && timingSafeEqual(candidate, bearer)
    );
  };
  app.get("/healthz", (c) => {
    const challenge = c.req.header("x-rift-challenge");
    if (
      c.req.header("x-rift-instance") === identity.instanceId &&
      challenge &&
      /^[0-9a-f-]{36}$/.test(challenge)
    ) {
      const proof = createHmac("sha256", cliToken)
        .update(handshakeMessage(identity, challenge))
        .digest("hex");
      return c.json({ ...identity, proof });
    }
    return c.json({ protocolMajor, status: "ok" });
  });
  app.post("/api/v1/daemon/stop", (c) => {
    if (!cliAuthorized(c.req.header("authorization")))
      return c.json({ code: "unauthorized" }, 401);
    if (!stop || c.req.header("x-rift-instance") !== identity.instanceId)
      return c.json({ code: "instance_changed" }, 409);
    setTimeout(stop, 25);
    return c.json({ stopping: true }, 202);
  });
  app.post("/api/v1/daemon/bootstrap", (c) => {
    if (!cliAuthorized(c.req.header("authorization")))
      return c.json({ code: "unauthorized" }, 401);
    if (pending(bootstraps) >= 128)
      return c.json({ code: "bootstrap_limit" }, 429);
    const token = randomToken();
    bootstraps.set(token, Date.now() + 60_000);
    return c.json({ token });
  });
  app.post(
    "/api/v1/auth/bootstrap",
    bodyLimit({ maxSize: 1024 }),
    async (c) => {
      if (c.req.header("origin") !== getOrigin())
        return c.json({ code: "origin_rejected" }, 403);
      const parsed = bootstrapSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) return c.json({ code: "invalid_request" }, 400);
      const { token } = parsed.data;
      if ((bootstraps.get(token) ?? 0) <= Date.now())
        return c.json({ code: "expired_token" }, 401);
      if (pending(sessions) >= 128)
        return c.json({ code: "session_limit" }, 429);
      bootstraps.delete(token);
      const session = randomToken();
      sessions.set(session, Date.now() + 60 * 60_000);
      setCookie(c, "rift_session", session, {
        httpOnly: true,
        sameSite: "Strict",
        path: "/",
        maxAge: 3600,
      });
      return c.json({ authenticated: true });
    },
  );
  app.get("/api/v1/session", (c) => {
    const session = getCookie(c, "rift_session");
    if (!session || (sessions.get(session) ?? 0) <= Date.now())
      return c.json({ code: "unauthorized" }, 401);
    return c.json({ authenticated: true });
  });

  if (storage) {
    app.route("/api/v1/reviews", reviewApi(storage.reviews, c => {
      if (cliAuthorized(c.req.header("authorization"))) return;
      const session = getCookie(c, "rift_session");
      if (!session || (sessions.get(session) ?? 0) <= Date.now()) return c.json({ code: "unauthorized" }, 401);
      if (c.req.method !== "GET" && c.req.header("origin") !== getOrigin()) return c.json({ code: "origin_rejected" }, 403);
    }, wakeReviews));
    app.route("/api/v1/targets", comparisonApi(storage, cliAuthorized));
    app.route("/api/v1/sessions", sessionApi(storage, cliAuthorized));
    app.post("/api/v1/repos", bodyLimit({ maxSize: 32 * 1024 }), async (c) => {
      if (!cliAuthorized(c.req.header("authorization"))) {
        const session = getCookie(c, "rift_session");
        if (!session || (sessions.get(session) ?? 0) <= Date.now())
          return c.json({ code: "unauthorized" }, 401);
        if (c.req.header("origin") !== getOrigin())
          return c.json({ code: "origin_rejected" }, 403);
      }
      const input = registerRepoSchema.safeParse(await c.req.json().catch(() => null));
      if (!input.success) return c.json({ code: "invalid_directory" }, 400);
      const probe = await inspectRepository(input.data.directory).catch(() => null);
      if (!probe) return c.json({ code: "repository_unavailable" }, 422);
      return c.json(storage.register(probe), 200);
    });
  }

  app.get("/", () => new Response(Bun.file(join(assets, "index.html"))));
  app.get("/session.js", () => new Response(Bun.file(join(assets, "session.js"))));

  app.get("/review.js", () => new Response(Bun.file(join(assets, "review.js"))));
  app.get("/review.css", () => new Response(Bun.file(join(assets, "review.css"))));
  return app;
}

export function startDaemon() {
  privateDirectory();
  const lockPath = join(dataDirectory, "daemon-lock.sqlite");
  const lock = new Database(lockPath);
  chmodSync(lockPath, 0o600);
  // A separate SQLite file holds the OS-backed lock for the entire process lifetime.
  lock.exec("PRAGMA busy_timeout = 100; BEGIN EXCLUSIVE;");

  const instanceId = randomUUID();
  const identity = { instanceId, pid: process.pid, protocolMajor } as const;
  const cliToken = randomToken();
  let origin = "";
  const storage = openStorage(dataDirectory);
  let work: ReturnType<typeof setTimeout> | undefined;
  const wakeReviews = () => {
    if (work) return;
    work = setTimeout(() => {
      work = undefined;
      if (storage.reviews.processNext()) wakeReviews();
    }, 0);
  };
  wakeReviews();
  const app = createDaemonApp(identity, cliToken, () => origin, () => { void shutdown(); }, storage, wakeReviews);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  origin = `http://127.0.0.1:${server.port}`;
  const discovery: Discovery = {
    ...identity,
    port: server.port as number,
    credentialRef: "cli-token",
  };
  writePrivate(discovery.credentialRef, cliToken);
  writePrivate("daemon.json", JSON.stringify(discovery));
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(work);
    await server.stop(true);
    rmSync(join(dataDirectory, "daemon.json"), { force: true });
    rmSync(join(dataDirectory, discovery.credentialRef), { force: true });
    storage.close();
    lock.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
