import { resolve } from "node:path";
import { forgetSource, importSource, listSources, registerRepo } from "@rift/client";
import { sessionAdapterSchema } from "@rift/contracts";
import type { Command } from "commander";
import type { Connection } from "./comparisons";

const stamp = (value: number | null) => (value === null ? "never" : new Date(value).toLocaleString());

export function sessionCommands(program: Command, connect: () => Promise<Connection>) {
  const sessions = program
    .command("session")
    .description("Approve and inspect local agent session sources used for attribution");

  sessions
    .command("import <file>")
    .description("Approve a sanitized session log for this checkout and index its edits")
    .option("--directory <path>", "Select the checkout", ".")
    .option("--adapter <name>", "Source format: rift-v1 or claude-code", "rift-v1")
    .option("--json", "Print the result as JSON")
    .action(async (file: string, options) => {
      const adapter = sessionAdapterSchema.safeParse(options.adapter);
      if (!adapter.success) throw new Error("Use --adapter rift-v1 or --adapter claude-code.");
      const { daemon, token } = await connect();
      const root = resolve(options.directory);
      const { repository } = await registerRepo(root, daemon.port, token);
      const result = await importSource(daemon.port, token, {
        repositoryId: repository.id, root, path: resolve(file), adapter: adapter.data,
      });
      if (options.json) {
        console.log(JSON.stringify(result));
        return;
      }
      console.log(`Indexed ${result.imported} edit(s) from ${result.source.sessions} session(s) in ${result.source.path}`);
      if (result.skipped) console.log(`Skipped ${result.skipped} record(s): ${result.diagnostics.join("; ")}`);
      console.log("Start a review to attribute its hunks.");
    });

  sessions
    .command("list")
    .description("List approved session sources for this checkout")
    .option("--directory <path>", "Select the checkout", ".")
    .option("--json", "Print the sources as JSON")
    .action(async (options) => {
      const { daemon, token } = await connect();
      const { repository } = await registerRepo(resolve(options.directory), daemon.port, token);
      const { sources } = await listSources(daemon.port, token, repository.id);
      if (options.json) {
        console.log(JSON.stringify({ sources }));
        return;
      }
      if (!sources.length) {
        console.log("No approved session sources. Run rift session import <file>.");
        return;
      }
      for (const source of sources) {
        console.log(`${source.id}\n  ${source.path} (${source.adapter})`);
        console.log(`  ${source.sessions} session(s), ${source.edits} edit(s), ${source.lines} line digest(s)`);
        console.log(`  approved ${stamp(source.approvedAt)}, imported ${stamp(source.lastImportedAt)}`);
      }
    });

  sessions
    .command("forget <source-id>")
    .description("Remove an approved source and every edit retained from it")
    .option("--directory <path>", "Select the checkout", ".")
    .action(async (id: string, options) => {
      const { daemon, token } = await connect();
      const { repository } = await registerRepo(resolve(options.directory), daemon.port, token);
      await forgetSource(daemon.port, token, repository.id, id);
      console.log(`Forgot ${id}. Existing reviews keep the attribution they were prepared with.`);
    });
}
