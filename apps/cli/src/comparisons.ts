import { resolve } from "node:path";
import { comparisonRequest, registerRepo } from "@rift/client";
import { committedTargetSchema, type Discovery, type FrozenComparison } from "@rift/contracts";
import type { Command } from "commander";

function printComparison(target: FrozenComparison, json: boolean) {
  if (json) {
    console.log(JSON.stringify(target));
    return;
  }
  const { head, comparisonBase, mode, files } = target.changes;
  console.log(`Frozen comparison ${target.id}\n${mode}: ${comparisonBase.hex} → ${head.hex}`);
  for (const file of files) {
    const name = (file.newPath ?? file.oldPath)?.display;
    console.log(`${file.status} ${name}${file.omission ? " (" + file.omission + ")" : ""}`);
    for (const hunk of file.hunks) {
      process.stdout.write(hunk.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
        char => "\\x" + char.charCodeAt(0).toString(16).padStart(2, "0")));
    }
  }
}

export function comparisonCommands(program: Command, connect: () => Promise<{ daemon: Discovery; token: string }>) {
  program.command("freeze")
    .description("Freeze a commit or branch comparison (staged and working changes are upcoming)")
    .option("--commit <rev>", "Review a single commit")
    .option("--parent <n>", "Select a commit parent, counting from 1")
    .option("--base <rev>", "Select the base branch or revision")
    .option("--head <rev>", "Select the head branch or revision")
    .option("--direct", "Compare tips directly instead of using their merge base")
    .option("--directory <path>", "Select the checkout", ".")
    .option("--json", "Print the frozen comparison as JSON")
    .action(async (options) => {
      const { commit, parent, base, head, direct } = options;
      if (commit !== undefined ? base !== undefined || head !== undefined || direct
          : base === undefined || head === undefined || parent !== undefined)
        throw new Error("Choose --commit <rev> [--parent <n>] or --base <rev> --head <rev> [--direct].");
      if (parent !== undefined && !/^[1-9][0-9]*$/.test(parent))
        throw new Error("Use a positive integer for --parent.");
      const selection = commit !== undefined
        ? { kind: "commit", revision: commit, ...(parent === undefined ? {} : { parent: Number(parent) }) }
        : { kind: "compare", base, head, mode: direct ? "direct" : "merge-base" };
      const { daemon, token } = await connect();
      const { repository, worktree } = await registerRepo(resolve(options.directory), daemon.port, token);
      const spec = committedTargetSchema.parse({ ...selection, repositoryId: repository.id });
      const frozen = await comparisonRequest(daemon.port, token, {
        spec, ...(worktree ? { worktreeId: worktree.id } : {}),
      });
      printComparison(frozen, options.json);
    });
  program.command("show <id>")
    .description("Read a retained comparison")
    .option("--json", "Print the frozen comparison as JSON")
    .action(async (id, options) => {
      const { daemon, token } = await connect();
      printComparison(await comparisonRequest(daemon.port, token, id), options.json);
    });
}
