import { expect, test } from "bun:test";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createDaemonApp } from "../apps/daemon/src/index";
import { daemonFixture } from "./daemon-fixture";

test(
  "concurrent CLI processes reuse the daemon and bootstrap tokens are single-use",
  async () => {
    const { cli, close } = await daemonFixture();
    try {
      const [first, second] = await Promise.all([
        cli("daemon", "start", "--json"),
        cli("daemon", "start", "--json"),
      ]);
      expect(first).toBe(second);
      const url = new URL(await cli("open", "--print-url"));
      const endpoint = new URL("/api/v1/auth/bootstrap", url);
      const body = JSON.stringify({
        token: new URLSearchParams(url.hash.slice(1)).get("bootstrap"),
      });
      const exchange = (origin: string) =>
        fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body,
        });
      expect((await exchange("https://example.com")).status).toBe(403);
      const response = await exchange(url.origin);
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toContain("HttpOnly");
      expect((await exchange(url.origin)).status).toBe(401);
    } finally {
      await close();
    }
  },
  20_000,
);

test("bootstrap enforces host, origin, CLI auth and one-time exchange", async () => {
  const origin = "http://127.0.0.1:4321";
  const authorization = `Bearer ${"a".repeat(64)}`;
  const app = createDaemonApp(
    { instanceId: crypto.randomUUID(), pid: 1, protocolMajor: 1 },
    "a".repeat(64),
    () => origin,
  );
  const send = (path: string, headers: Record<string, string>, body?: string) =>
    app.request(origin + path, {
      method: "POST",
      headers: { host: new URL(origin).host, ...headers },
      ...(body === undefined ? {} : { body }),
    });

  const issue = "/api/v1/daemon/bootstrap";
  expect(
    (await send(issue, { host: "example.com", authorization })).status,
  ).toBe(403);
  expect((await send(issue, {})).status).toBe(401);
  const issued = await send(issue, { authorization });
  expect(issued.status).toBe(200);
  const body = JSON.stringify(await issued.json());
  const exchange = "/api/v1/auth/bootstrap";
  expect((await send(exchange, {}, body)).status).toBe(403);
  expect(
    (await send(exchange, { origin: "https://example.com" }, body)).status,
  ).toBe(403);
  const response = await send(
    exchange,
    { origin, "content-type": "application/json" },
    body,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie");
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Strict");
  expect(
    (await send(exchange, { origin, "content-type": "application/json" }, body))
      .status,
  ).toBe(401);
  const session = await app.request(origin + "/api/v1/session", {
    headers: {
      host: new URL(origin).host,
      cookie: cookie?.split(";")[0] ?? "",
    },
  });
  expect(session.status).toBe(200);
});

test("a crash releases ownership and the next start replaces stale discovery", async () => {
  const { cli, close, directory } = await daemonFixture();
  const child = spawn(process.execPath, ["apps/daemon/src/main.ts"], {
    env: { ...process.env, RIFT_DATA_DIR: directory },
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  try {
    const file = join(directory, "daemon.json");
    const deadline = Date.now() + 5000;
    while (!(await Bun.file(file).exists())) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error("Daemon startup failed");
      await Bun.sleep(25);
    }
    const previous = JSON.parse(await readFile(file, "utf8"));
    expect(previous.pid).toBe(child.pid);
    for (const name of ["daemon.json", "cli-token"]) {
      expect((await stat(join(directory, name))).mode & 0o777).toBe(0o600);
    }
    child.kill("SIGKILL");
    await exited;
    expect(JSON.parse(await cli("status", "--json")).status).toBe("offline");
    const current = JSON.parse(await cli("daemon", "start", "--json"));
    expect(current.instanceId).not.toBe(previous.instanceId);
    expect(JSON.parse(await cli("daemon", "status", "--json")).pid).toBe(current.pid);
    await cli("daemon", "stop");
    expect(JSON.parse(await cli("status", "--json")).status).toBe("offline");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await close();
  }
}, 20_000);

test("a CLI reusing another daemon reaps its delayed startup child before returning", async () => {
  const fixture = await daemonFixture();
  const cwd = await mkdtemp(join(tmpdir(), "rift-delayed-start-"));
  const marker = join(cwd, "candidate-pid");
  const release = join(cwd, "release");
  let candidate: ReturnType<typeof Bun.spawn> | undefined;
  let pid: number | undefined;
  try {
    // Widen only the startup window, using a private Bun configuration for one caller.
    await writeFile(join(cwd, "bunfig.toml"), 'preload = ["./gate.ts"]\n');
    await writeFile(join(cwd, "gate.ts"), `
      if (process.argv[1]?.endsWith("/apps/daemon/src/main.ts")) {
        await Bun.write("candidate-pid", String(process.pid));
        while (!await Bun.file("release").exists()) await Bun.sleep(10);
      }
    `);
    candidate = Bun.spawn([process.execPath, resolve("apps/cli/src/index.ts"), "daemon", "start", "--json"], {
      cwd, env: { ...process.env, RIFT_DATA_DIR: fixture.directory }, stdout: "pipe", stderr: "inherit",
    });
    const output = new Response(candidate.stdout as ReadableStream).text();
    const deadline = Date.now() + 3000;
    while (!await Bun.file(marker).exists()) {
      if (Date.now() >= deadline) throw new Error("Delayed candidate did not start.");
      await Bun.sleep(10);
    }
    pid = Number(await readFile(marker, "utf8"));
    const owner = JSON.parse(await fixture.cli("daemon", "start", "--json"));
    expect(await candidate.exited).toBe(0);
    expect(JSON.parse(await output)).toEqual(owner);
    expect(() => process.kill(pid!, 0)).toThrow();
    pid = undefined;
    await fixture.cli("daemon", "stop");
    expect(JSON.parse(await fixture.cli("status", "--json")).status).toBe("offline");
  } finally {
    if (pid && Number.isInteger(pid)) {
      try { process.kill(pid, "SIGTERM"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await writeFile(release, "");
    if (candidate) await candidate.exited;
    await fixture.close();
    await rm(cwd, { force: true, recursive: true });
  }
}, 15_000);
