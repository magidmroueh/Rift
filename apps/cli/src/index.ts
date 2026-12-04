#!/usr/bin/env bun
import { join, resolve } from "node:path";
import { registerRepo } from "@rift/client";
import { targetIdSchema } from "@rift/contracts";
import { dataDirectory } from "@rift/daemon";
import { launchBrowser, signInUrl } from "./browser";
import { comparisonCommands } from "./comparisons";
import { sessionCommands } from "./sessions";
import { discover, ensureDaemon } from "./daemon";
import { serveMcp } from "./mcp";
import { Command, CommanderError } from "commander";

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
sessionCommands(program, ensureDaemon);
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
  .description("Open the review dashboard, or one review, in the browser")
  .option("--print-url", "Print a short-lived sign-in URL")
  .action(async (reviewId: string | undefined, options) => {
    if (reviewId && !targetIdSchema.safeParse(reviewId).success) throw new Error("Use a valid review ID.");
    const { daemon, token } = await ensureDaemon();
    const url = await signInUrl(daemon, token, reviewId);
    if (options.printUrl) {
      console.log(url);
      return;
    }
    await launchBrowser(url);
  });

program
  .command("mcp")
  .description("Serve Rift review tools to a coding agent over stdio")
  .action(() => serveMcp(ensureDaemon));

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
