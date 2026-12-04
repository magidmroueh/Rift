import { resolve } from "node:path";
import { comparisonRequest, registerRepo, RiftError, startReview } from "@rift/client";
import { captureSchema, type Discovery, type FrozenComparison } from "@rift/contracts";
import type { Command } from "commander";
import { getReview } from "@rift/client";
import { launchBrowser, signInUrl } from "./browser";

const arrow: Record<string, string> = {
  first: "·", improving: "▲", regressing: "▼", stable: "=", unsettled: "~",
};

/** The verdict is the answer; the scores explain it. Exits non-zero when a human is needed. */
export async function printVerdict({ daemon, token }: Connection, reviewId: string) {
  const review = await getReview(daemon.port, token, reviewId);
  if (!review.verdict) return;
  console.log(`\n${review.verdict.headline}`);
  for (const item of review.evals ?? []) {
    const score = item.score === null ? "  —" : String(item.score).padStart(3);
    const history = item.series.map((point) => point.score ?? "—").join(" → ");
    console.log(`  ${score} ${arrow[item.movement] ?? "·"} ${item.name.padEnd(12)} ${history}${item.outOfDate ? "  (rubric changed)" : ""}`);
  }
  for (const reason of review.verdict.reasons) console.log(`  gate · ${reason.detail}`);
  if (review.verdict.state === "human_required" || review.verdict.state === "blocked") process.exitCode = 2;
}

export type Connection = { daemon: Discovery; token: string };
export type ReviewSelection =
  | { kind: "staged" }
  | { kind: "worktree"; includeUntracked: boolean }
  | { kind: "commit"; revision: string; parent?: number }
  | { kind: "compare"; base: string; head: string; direct: boolean };

/** Register the checkout, retain the selected comparison and start its offline review. */
export async function openReview({ daemon, token }: Connection, directory: string, selection: ReviewSelection) {
  const { repository, worktree } = await registerRepo(resolve(directory), daemon.port, token);
  if ((selection.kind === "staged" || selection.kind === "worktree") && !worktree)
    throw new RiftError("worktree_required", "A staged or working review requires a working checkout.");
  let spec;
  switch (selection.kind) {
    case "worktree": spec = { kind: "worktree", includeUntracked: selection.includeUntracked }; break;
    case "staged": spec = { kind: "index" }; break;
    case "compare": spec = { kind: "compare", base: selection.base, head: selection.head, mode: selection.direct ? "direct" : "merge-base" }; break;
    case "commit": spec = { kind: "commit", revision: selection.revision, ...(selection.parent === undefined ? {} : { parent: selection.parent }) };
  }
  const request = captureSchema.parse({ spec: { ...spec, repositoryId: repository.id },
    ...(worktree ? { worktreeId: worktree.id } : {}) });
  const target = await comparisonRequest(daemon.port, token, request);
  const review = await startReview(daemon.port, token, target.id);
  return { repository, worktree, target, review };
}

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

export function comparisonCommands(program: Command, connect: () => Promise<Connection>) {
  program.command("review")
    .description("Review staged, working, committed or branch changes in the browser")
    .option("--staged", "Review staged changes against HEAD")
    .option("--worktree", "Review the current working tree against HEAD")
    .option("--include-untracked", "Include nonignored untracked files in a working review")
    .option("--commit <rev>", "Review a single commit")
    .option("--parent <n>", "Select a commit parent, counting from 1")
    .option("--base <rev>", "Select the base branch or revision")
    .option("--head <rev>", "Select the head branch or revision")
    .option("--direct", "Compare tips directly instead of using their merge base")
    .option("--directory <path>", "Select the checkout", ".")
    .option("--print-url", "Print the review sign-in URL instead of opening a browser")
    .option("--json", "Print the retained comparison and review run as JSON without opening a browser")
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
      let selection: ReviewSelection;
      if (working) selection = { kind: "worktree", includeUntracked: !!includeUntracked };
      else if (staged) selection = { kind: "staged" };
      else if (compare) selection = { kind: "compare", base, head, direct: !!direct };
      else selection = { kind: "commit", revision: commit, ...(parent === undefined ? {} : { parent: Number(parent) }) };
      const connection = await connect();
      const { daemon, token } = connection;
      const { target, review } = await openReview(connection, options.directory, selection);
      if (options.json) {
        console.log(JSON.stringify({ target, review }));
        return;
      }
      const url = await signInUrl(daemon, token, review.id);
      if (options.printUrl) {
        console.log(url);
        return;
      }
      await launchBrowser(url);
      console.log(`Review ${review.id} is open in your browser. Reopen it later with rift open ${review.id}.`);
      await printVerdict(connection, review.id);
    });
  program.command("show <id>")
    .description("Print a retained comparison in the terminal")
    .option("--json", "Print the retained comparison as JSON")
    .action(async (id, options) => {
      const { daemon, token } = await connect();
      printComparison(await comparisonRequest(daemon.port, token, id), options.json);
    });
}
