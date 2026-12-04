#!/usr/bin/env bun
/**
 * Collects everything a reviewer needs for one change, with no daemon and no database:
 * the hunks from git, and the prompts and agent reasoning from the local session transcripts.
 *
 * Runs under Bun, or under Node 22.18 and later, which strips the types natively.
 *
 *   bun collect.ts  --kind worktree [--dir .]
 *   node collect.ts --kind staged
 *   node collect.ts --kind commit --rev HEAD
 *   node collect.ts --kind compare --base main --head HEAD
 *
 * Writes JSON to stdout. Nothing is written to the repository.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Hunk = { id: string; header: string; text: string; omitted: string | null };
type FileChange = { path: string; status: string; hunks: Hunk[]; omitted: string | null };
type Step = { at: string; reasoning: string | null; files: string[] };
type Turn = { at: string; session: string; branch: string | null; prompt: string | null; steps: Step[] };

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
}
const dir = resolve(args.get("dir") ?? ".");
const kind = args.get("kind") ?? "worktree";
const warnings: string[] = [];

function run(parameters: string[]) {
  const proc = spawnSync("git", ["--no-pager", ...parameters], { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 });
  if (proc.error) throw proc.error;
  return proc;
}

function git(...parameters: string[]) {
  const proc = run(parameters);
  if (proc.status !== 0) throw new Error(`git ${parameters[0]} failed: ${(proc.stderr ?? "").trim()}`);
  return proc.stdout;
}

/**
 * A file the agent created and never staged is still part of the change, but `git diff` only
 * knows about tracked paths, so it would be left out of the record entirely. That is the worst
 * kind of gap: the record looks complete while a whole new file is missing from it. Diffing
 * each one against /dev/null puts it back, as the added file it is.
 *
 * Only the working tree needs this. A staged file is tracked, and so is anything in a commit.
 * `--exclude-standard` honours .gitignore, so ignored files stay out.
 */
function untrackedDiff() {
  if (kind !== "worktree") return "";
  const listed = git("ls-files", "--others", "--exclude-standard", "-z");
  const paths = listed.split("\0").filter(Boolean);
  const parts: string[] = [];
  for (const path of paths) {
    // --no-index exits 1 whenever the files differ, which is always true here.
    const proc = run(["diff", "--no-index", "--unified=3", "--no-color", "--", "/dev/null", path]);
    if (proc.status === 0 || !proc.stdout) {
      warnings.push(`${path} is untracked but produced no diff.`);
      continue;
    }
    parts.push(proc.stdout);
  }
  return parts.join("");
}

/** A hunk is withheld only when it carries a credential value, never for naming one. */
const strongSecret =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9_-]{16,}|\bAKIA[A-Z0-9]{12,}|\bhttps?:\/\/[^\s/:@]+:[^\s/:@]+@/;
const assignment = /(?:^|[^\w$])([\w$.-]{1,64})["'`]?\s*[:=]+\s*(\S.*)$/;
const credentialName = /pass(?:word|wd|phrase)|secret|credential|authoriz|[\w$.-]key\b|token/i;
const placeholder = /^(?:x+|\*+|<.*>|\$\{.*\}|changeme|your[_-].*|example|none|null|undefined|true|false)$/i;
const identifierPath = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

const REDACTED = "\u2022\u2022\u2022 redacted \u2022\u2022\u2022";

/** The secret-looking value on one line, or null when the line carries none. */
function credentialValue(line: string) {
  const match = assignment.exec(line);
  if (!match || !credentialName.test(match[1]!)) return null;
  const raw = match[2]!.trim().replace(/[;,]+$/, "").trim();
  const quoted = /^(['"`])(.*?)\1/.exec(raw);
  const value = quoted ? quoted[2]! : raw;
  if (!value || /\s/.test(value)) return null;
  const literal = quoted || (/^[A-Za-z0-9._+/=~-]+$/.test(value) && !identifierPath.test(value));
  const secretish = !placeholder.test(value) && ((/\d/.test(value) && value.length >= 6) || value.length >= 12);
  return literal && secretish ? value : null;
}

/**
 * Replaces secret values and leaves the rest of the hunk readable.
 *
 * Blanking the whole hunk was the old behaviour and it cost far more than it protected: a
 * single line that merely looked like a credential took the surrounding code out of the review
 * with it, so the reviewer judged a decision it could not see. Masking the value keeps the
 * protection exactly where it is needed and the code everywhere else.
 */
export function maskCredentials(text: string) {
  let masked = false;
  const lines = text.split("\n").map((line) => {
    // A fresh global regex each time: a shared /g/ one carries lastIndex between lines.
    let out = line.replace(new RegExp(strongSecret.source, "g"), () => {
      masked = true;
      return REDACTED;
    });
    const value = credentialValue(out);
    if (value) {
      masked = true;
      out = out.replace(value, REDACTED);
    }
    return out;
  });
  return { text: lines.join("\n"), masked };
}

const sensitivePath =
  /(?:^|\/)(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|\.git-credentials$|id_(?:rsa|ed25519)(?:$|\.)|[^/]*\.(?:key|pem|p12|pfx)$)/i;

/** Git's empty tree, which a root commit is diffed against because it has no parent. */
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * What to diff a commit against. `rev^!` excludes every parent, so it is empty both for a root
 * commit, which has none, and for a merge, which has several. Either would review as no change
 * at all, which is the worst possible failure: a silent empty record.
 */
function commitRange(rev: string) {
  const parents = git("rev-list", "--parents", "-n", "1", rev).trim().split(/\s+/).slice(1);
  if (!parents.length) return [emptyTree, rev];
  // A merge is reviewed against its first parent, which is what it brought into that branch.
  return parents.length === 1 ? [`${rev}^!`] : [parents[0]!, rev];
}

function diffArguments() {
  switch (kind) {
    case "staged": return ["diff", "--cached"];
    case "worktree": return ["diff"];
    case "commit": return ["diff", ...commitRange(args.get("rev") ?? "HEAD")];
    case "compare": return ["diff", `${args.get("base") ?? "main"}...${args.get("head") ?? "HEAD"}`];
    default: throw new Error(`unknown --kind ${kind}`);
  }
}

function collectChange(): FileChange[] {
  const raw = git(...diffArguments(), "--unified=3", "--no-color", "--no-ext-diff", "--find-renames") + untrackedDiff();
  const files: FileChange[] = [];
  let current: FileChange | null = null;
  let hunk: Hunk | null = null;
  let counter = 0;
  for (const line of raw.split("\n")) {
    if (line.startsWith("diff --git ")) {
      // Match the " b/" separator, not the first "b/" that happens to sit inside a path like "web/".
      const path = / b\/(.+)$/.exec(line)?.[1] ?? line.slice(11);
      current = { path, status: "modified", hunks: [], omitted: sensitivePath.test(path) ? "sensitive path" : null };
      files.push(current);
      hunk = null;
      continue;
    }
    if (!current) continue;
    if (line.startsWith("new file")) current.status = "added";
    else if (line.startsWith("deleted file")) current.status = "deleted";
    else if (line.startsWith("rename ")) current.status = "renamed";
    else if (line.startsWith("Binary files")) current.omitted = "binary";
    if (line.startsWith("@@")) {
      hunk = { id: `h${++counter}`, header: line, text: `${line}\n`, omitted: null };
      current.hunks.push(hunk);
      continue;
    }
    if (hunk && /^[ +-]/.test(line)) hunk.text += `${line}\n`;
  }
  for (const file of files) {
    if (file.omitted) {
      file.hunks = [];
      continue;
    }
    for (const entry of file.hunks) {
      const { text, masked } = maskCredentials(entry.text);
      if (masked) {
        entry.omitted = "credential value";
        entry.text = text;
      }
    }
  }
  return files.filter((file) => file.hunks.length > 0 || file.omitted);
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return (content as { type?: unknown; text?: unknown }[])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => (part.text as string))
    .join("\n")
    .trim();
};

function transcripts() {
  const root = join(homedir(), ".claude", "projects");
  const slug = dir.replace(/[^A-Za-z0-9]/g, "-");
  const candidates: string[] = [];
  try {
    for (const entry of readdirSync(root)) {
      if (entry !== slug && !slug.startsWith(`${entry}-`)) continue;
      for (const file of readdirSync(join(root, entry))) {
        if (file.endsWith(".jsonl")) candidates.push(join(root, entry, file));
      }
    }
  } catch {
    warnings.push("No Claude Code transcripts directory was found, so no prompts or reasoning are available.");
  }
  if (!candidates.length) warnings.push(`No transcript matched this checkout (${dir}).`);
  return candidates;
}

/** Targets a shell command names outright: a redirect, tee, move, copy, touch or remove. */
const namedTargets = [
  /(?:^|[|;&(]|\s)>>?\s*["']?([^\s"'|;&)]+)/g,
  /\btee\s+(?:-\S+\s+)*["']?([^\s"'|;&)]+)/g,
  /\b(?:mv|cp|install)\s+(?:-\S+\s+)*\S+\s+["']?([^\s"'|;&)]+)/g,
  /\b(?:touch|rm|unlink)\s+(?:-\S+\s+)*["']?([^\s"'|;&)]+)/g,
];

/**
 * In-place editors and script writes do not put their target anywhere parseable, so for these a
 * changed path mentioned anywhere in the command counts as written.
 */
const rewrites =
  /\bsed\s+(?:-\S+\s+)*-i|\bperl\s+(?:-\S+\s+)*-i|\bpatch\b|\bgit\s+(?:apply|restore|rm|mv|checkout\s+--)\b|write_text\(|writeFileSync\(|writeFile\(|\.write\(|open\([^)]{0,120}["']w[btx+]*["']/;

/**
 * Which files a shell command writes. Naming a path is not enough: `grep x a.ts`, `cat a.ts` and
 * `bun test a.ts` all read it. Recording a read as an edit attributes a decision to the wrong
 * turn, which is worse than recording no reason at all, so an unrecognised command writes nothing.
 */
export function shellWrites(command: string, changed: Set<string>) {
  const mentioned = [...changed].filter((file) => command.includes(file));
  if (!mentioned.length) return [];
  const targets = new Set<string>();
  for (const pattern of namedTargets) {
    for (const match of command.matchAll(pattern)) targets.add(match[1]!);
  }
  const named = mentioned.filter((file) =>
    [...targets].some((target) => target === file || target.endsWith(`/${file}`)));
  if (named.length) return named;
  return rewrites.test(command) ? mentioned : [];
}

/** One turn per prompt, with each edit keeping the reason the agent gave at that moment. */
function collectTurns(paths: string[], changed: Set<string>): Turn[] {
  const turns: Turn[] = [];
  for (const path of paths) {
    let current: Turn | null = null;
    let pending: string | null = null;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      warnings.push(`${path} could not be read.`);
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry: Record<string, any>;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.isSidechain) continue; // subagent work, not a decision about this change
      const at = typeof entry.timestamp === "string" ? entry.timestamp : "";
      const content = entry.message?.content;
      const parts = Array.isArray(content) ? (content as { type?: unknown }[]) : [];
      if (entry.type === "user" && !parts.some((part) => part?.type === "tool_result")) {
        const prompt = textOf(content);
        if (prompt.startsWith("<") || !prompt) continue; // system-injected context, not a request
        current = { at, session: String(entry.sessionId ?? ""), branch: entry.gitBranch ?? null, prompt, steps: [] };
        pending = null;
        turns.push(current);
        continue;
      }
      if (entry.type !== "assistant" || !current) continue;
      const said = textOf(content);
      if (said) pending = said;
      const touched: string[] = [];
      const add = (file: string) => {
        if (!touched.includes(file)) touched.push(file);
      };
      for (const part of parts as { type?: unknown; name?: unknown; input?: unknown }[]) {
        if (part?.type !== "tool_use") continue;
        const input = (part.input ?? {}) as { file_path?: unknown; command?: unknown };
        if (part.name === "Edit" || part.name === "Write" || part.name === "MultiEdit") {
          if (typeof input.file_path !== "string") continue;
          add(input.file_path.startsWith(dir) ? input.file_path.slice(dir.length).replace(/^\//, "") : input.file_path);
          continue;
        }
        // Agents routinely edit through the shell, so those writes have to be read out of the
        // command itself. Only writes count: see shellWrites.
        if (part.name === "Bash" && typeof input.command === "string") {
          for (const file of shellWrites(input.command, changed)) add(file);
        }
      }
      // The reason stands until the agent says something else, so consecutive edits keep it.
      if (touched.length) current.steps.push({ at, reasoning: pending, files: touched });
    }
  }
  // Keep only turns that touched something in this change; the rest are conversation.
  const relevant = turns
    .map((turn) => ({ ...turn, steps: turn.steps.filter((step) => step.files.some((file) => changed.has(file))) }))
    .filter((turn) => turn.steps.length > 0);
  relevant.sort((left, right) => left.at.localeCompare(right.at));
  if (paths.length && !relevant.length) {
    warnings.push("No session turn touched the files in this change, so nothing records why it happened.");
  }
  return relevant;
}

// Guarded so the helpers above can be imported and tested without running a collection.
// Compared by URL rather than import.meta.main so this runs the same under node and bun.
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const change = collectChange();
  const changed = new Set(change.map((file) => file.path));
  const turns = collectTurns(transcripts(), changed);
  const covered = new Set(turns.flatMap((turn) => turn.steps.flatMap((step) => step.files)));
  const unexplainedFiles = [...changed].filter((file) => !covered.has(file));

  console.log(JSON.stringify({
    kind,
    directory: dir,
    branch: git("rev-parse", "--abbrev-ref", "HEAD").trim(),
    change,
    turns,
    unexplainedFiles,
    warnings,
  }, null, 1));
}
