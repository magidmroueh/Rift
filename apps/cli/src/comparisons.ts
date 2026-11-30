import { resolve } from "node:path";
import { comparisonRequest, registerRepo } from "@rift/client";
import { captureSchema, type Discovery, type FrozenComparison } from "@rift/contracts";
import type { Command } from "commander";

function printComparison(target: FrozenComparison, json: boolean) {
  if (json) {
    console.log(JSON.stringify(target));
    return;
  }
  const { comparisonBase, mode, files } = target.changes;
  const range = target.changes.schemaVersion === 2
    ? `${comparisonBase?.hex ?? "empty tree"} → ${mode}`
    : `${target.changes.comparisonBase.hex} → ${target.changes.head.hex}`;
  console.log(`Frozen comparison ${target.id}\n${mode}: ${range}`);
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
    .description("Freeze a commit, branch comparison, index, or working tree")
    .option("--staged", "Freeze staged changes against HEAD")
    .option("--worktree", "Freeze the current working tree against HEAD")
    .option("--include-untracked", "Include nonignored untracked files in a working capture")
    .option("--commit <rev>", "Review a single commit")
    .option("--parent <n>", "Select a commit parent, counting from 1")
    .option("--base <rev>", "Select the base branch or revision")
    .option("--head <rev>", "Select the head branch or revision")
    .option("--direct", "Compare tips directly instead of using their merge base")
    .option("--directory <path>", "Select the checkout", ".")
    .option("--json", "Print the frozen comparison as JSON")
    .action(async (options) => {
      const { commit, parent, base, head, direct, staged, worktree: working, includeUntracked } = options;
      const compare = base !== undefined || head !== undefined;
      if ([commit !== undefined, compare, staged, working].filter(Boolean).length !== 1)
        throw new Error("Choose one of --commit, --base and --head, --staged, or --worktree.");
      if (compare && (base === undefined || head === undefined))
        throw new Error("A branch comparison requires both --base and --head.");
      if ((direct && !compare) || (includeUntracked && !working) || (parent !== undefined && commit === undefined))
        throw new Error("--direct requires a branch comparison, --include-untracked requires --worktree, and --parent requires --commit.");
      if (parent !== undefined && !/^[1-9][0-9]*$/.test(parent))
        throw new Error("Use a positive integer for --parent.");
      const { daemon, token } = await connect();
      const { repository, worktree } = await registerRepo(resolve(options.directory), daemon.port, token);
      if ((working || staged) && !worktree) throw new Error("A mutable capture requires a working checkout.");
      let selection;
      if (working) selection = { kind: "worktree", includeUntracked: !!includeUntracked };
      else if (staged) selection = { kind: "index" };
      else if (compare) selection = { kind: "compare", base, head, mode: direct ? "direct" : "merge-base" };
      else selection = { kind: "commit", revision: commit, ...(parent === undefined ? {} : { parent: Number(parent) }) };
      const request = captureSchema.parse({ spec: { ...selection, repositoryId: repository.id },
        ...(worktree ? { worktreeId: worktree.id } : {}) });
      const frozen = await comparisonRequest(daemon.port, token, request);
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
