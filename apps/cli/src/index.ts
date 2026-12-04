#!/usr/bin/env bun
import { join, resolve } from "node:path";
import { daemonIsReady, registerRepo } from "@rift/client";
import { bootstrapSchema, discoverySchema, tokenSchema, targetIdSchema } from "@rift/contracts";
import { daemonEntrypoint, dataDirectory } from "@rift/daemon";
import { comparisonCommands } from "./comparisons";
import { Command, CommanderError } from "commander";

async function discover() {
  try {
    const daemon = discoverySchema.parse(
      await Bun.file(join(dataDirectory, "daemon.json")).json(),
    );
    const token = tokenSchema.parse(
      await Bun.file(join(dataDirectory, daemon.credentialRef)).text(),
    );
    if (await daemonIsReady(daemon, token)) return { daemon, token };
  } catch {
    // Discovery can be absent or replaced while a daemon is starting.
  }
}

async function ensureDaemon() {
  const current = await discover();
  if (current) return current;
  const child = Bun.spawn([process.execPath, daemonEntrypoint], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  let ownsDaemon = false;
  try {
    const deadline = Date.now() + 5000;
    do {
      const ready = await discover();
      if (ready) {
        ownsDaemon = ready.daemon.pid === child.pid;
        return ready;
      }
      await Bun.sleep(75);
    } while (Date.now() < deadline);
    throw new Error("Rift could not start or connect to the local daemon.");
  } finally {
    if (ownsDaemon) {
      child.unref();
    } else {
      // Reap our contender before returning the verified winner to the caller.
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await child.exited;
    }
  }
}

async function status(json: boolean) {
  const current = await discover();
  const result = current
    ? { status: "running", ...current.daemon }
    : { status: "offline" };
  console.log(
    json ? JSON.stringify(result) : `Rift daemon is ${result.status}.`,
  );
}

const program = new Command()
  .name("rift")
  .description("Local Git review")
  .version("0.1.0");
program.exitOverride();
comparisonCommands(program, ensureDaemon);
program
  .command("status")
  .option("--json")
  .action((options) => status(options.json));
program
  .command("init [directory]")
  .description("Register an existing Git checkout or bare repository")
  .option("--json", "Print the repository and worktree identifiers")
  .action(async (directory: string | undefined, options) => {
    const { daemon, token } = await ensureDaemon();
    const registration = await registerRepo(resolve(directory ?? "."), daemon.port, token);
    console.log(options.json ? JSON.stringify(registration)
      : `Registered ${registration.worktree?.root ?? registration.repository.commonDir}`);
  });

const daemon = program
  .command("daemon")
  .description("Manage the local Rift process");
daemon
  .command("status")
  .option("--json")
  .action((options) => status(options.json));
daemon
  .command("start")
  .option("--json")
  .action(async (options) => {
    const result = await ensureDaemon();
    console.log(
      options.json
        ? JSON.stringify(result.daemon)
        : `Rift daemon is running (PID ${result.daemon.pid}).`,
    );
  });
daemon.command("stop").action(async () => {
  const current = await discover();
  if (!current) return;
  const response = await fetch(
    `http://127.0.0.1:${current.daemon.port}/api/v1/daemon/stop`,
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1500),
      headers: {
        authorization: `Bearer ${current.token}`,
        "x-rift-instance": current.daemon.instanceId,
      },
    },
  );
  if (!response.ok) throw new Error("Could not stop the discovered daemon.");
  const deadline = Date.now() + 3000;
  while (await Bun.file(join(dataDirectory, "daemon.json")).exists()) {
    if (Date.now() >= deadline)
      throw new Error("Rift daemon did not stop before the deadline.");
    await Bun.sleep(50);
  }
});

program
  .command("open [review-id]")
  .option("--print-url", "Print a short-lived sign-in URL")
  .action(async (reviewId: string | undefined, options) => {
    if (reviewId && !targetIdSchema.safeParse(reviewId).success) throw new Error("Use a valid review ID.");
    const { daemon, token } = await ensureDaemon();
    const origin = `http://127.0.0.1:${daemon.port}`;
    const response = await fetch(`${origin}/api/v1/daemon/bootstrap`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok)
      throw new Error("Rift could not create a browser sign-in link.");
    const bootstrap = bootstrapSchema.parse(await response.json());
    const url = `${origin}/${reviewId ? "?review=" + reviewId : ""}#bootstrap=${bootstrap.token}`;
    if (options.printUrl) {
      console.log(url);
      return;
    }
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const browser = Bun.spawn([opener, url], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (await browser.exited)
      throw new Error(
        "Rift could not launch a browser. Use rift open --print-url.",
      );
  });

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode;
  } else {
    console.error(error instanceof Error ? error.message : "Rift command failed.");
    process.exitCode = 1;
  }
}
