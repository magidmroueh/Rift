import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = "skills/decision-record";
const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
// The brief now lives in the agent the plugin ships, so it is one file, not two.
const agentPath = "agents/rift-reviewer.md";
const brief = readFileSync(agentPath, "utf8");
const script = readFileSync(join(dir, "scripts/collect.ts"), "utf8");
const renderer = readFileSync(join(dir, "scripts/render.ts"), "utf8");
const command = readFileSync("commands/rift-review.md", "utf8");

test("the skill declares the frontmatter Claude Code loads it by", () => {
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill);
  expect(frontmatter).not.toBeNull();
  const fields = new Map(frontmatter![1]!.split("\n").map((line) => {
    const at = line.indexOf(":");
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const;
  }));
  expect(fields.get("name")).toBe("decision-record");
  // The description is all the model sees when deciding whether to load the skill.
  for (const trigger of ["review", "decision", "staged", "commit"]) {
    expect(fields.get("description")).toContain(trigger);
  }
  expect(existsSync(agentPath)).toBe(true);
  expect(existsSync(join(dir, "scripts/collect.ts"))).toBe(true);
  expect(existsSync(join(dir, "scripts/render.ts"))).toBe(true);
  expect(existsSync(join(dir, "README.md"))).toBe(true);
});

test("the plugin ships a command, so the user types one plain thing", () => {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(command);
  expect(front).not.toBeNull();
  expect(front![1]).toContain("description:");
  // The command is the front door and only delegates; the judgement stays in the skill and
  // the agent, so there is one copy of it rather than three that drift.
  expect(command).toContain("rift-review");
  expect(command).toContain("Skill tool");
  expect(command.length).toBeLessThan(1200);
});

test("the record is an HTML page the reviewer never hand-writes", () => {
  // Markdown was unreadable for this: a tally, a before and after per decision, and a diff
  // under each one. The agent writes JSON and a script renders the page, so the diff is
  // never retyped by a model and the styling cannot drift between reviews.
  expect(brief).toContain("decisions.json");
  expect(brief).toContain("render.ts");
  expect(brief).toContain(".html");
  expect(brief).not.toMatch(/reviews\/\$?\{?BRANCH\}?\.md|reviews\/<branch>\.md/);
  expect(skill).toContain(".rift/reviews/<branch>/<timestamp>/record.html");
  // The four tabs the page is built around.
  for (const tab of ["states", "you", "agent", "diff"]) {
    expect(renderer).toContain(`"${tab}"`);
  }
  // No network and no dependencies, same rule as the collector.
  const imports = [...renderer.matchAll(/from "([^"]+)"/g)].map((m) => m[1]!);
  expect(imports.every((name) => name.startsWith("node:"))).toBe(true);
});

test("a second review never writes over the first", () => {
  // Reported from a real run: the second review clobbered the first, and a finding the earlier
  // run had made was simply gone. Two runs can disagree, and the one that found something the
  // other missed is the one a reader needs to be able to look up.
  expect(brief).toContain("Never write over an earlier one");
  expect(brief).toMatch(/date -u \+%Y%m%dT%H%M%SZ/);
  expect(brief).toContain("$REVIEW/collect.json");
  expect(brief).toContain("$REVIEW/decisions.json");
  expect(brief).toContain("$REVIEW/record.html");
});

test("the plugin ships the reviewer as a named agent", () => {
  // Without one the work shows up in the UI as a general-purpose subagent, which tells the
  // user nothing about what is running. Naming it also lets the tool list enforce what the
  // brief can only ask for.
  const front = /^---\n([\s\S]*?)\n---\n/.exec(brief);
  expect(front).not.toBeNull();
  const fields = new Map(front![1]!.split("\n").map((line) => {
    const at = line.indexOf(":");
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const;
  }));
  expect(fields.get("name")).toBe("rift-reviewer");
  expect(fields.get("description")).toContain("decision");
  // Edit is withheld on purpose: a reviewer that can rewrite the code under review is not a
  // reviewer. Write stays, because the record file is the deliverable.
  const tools = (fields.get("tools") ?? "").split(",").map((t) => t.trim());
  expect(tools).toContain("Read");
  expect(tools).toContain("Bash");
  expect(tools).toContain("Write");
  expect(tools).not.toContain("Edit");
  // The skill must dispatch to it by name rather than pasting a brief it no longer holds.
  expect(skill).toContain("rift-reviewer");
});

test("the skill and its brief agree with what the collector actually emits", () => {
  // Every field the brief tells the reviewer to read must be one the script emits.
  for (const field of ["change", "hunks", "turns", "prompt", "steps", "reasoning", "unexplainedFiles", "warnings"]) {
    expect(brief + skill).toContain(field);
    expect(script).toContain(field);
  }
  for (const kind of ["worktree", "staged", "commit", "compare"]) {
    expect(skill).toContain(kind);
    expect(script).toContain(kind);
  }
  // The documented invocation has to match the flags the script parses.
  for (const flag of skill.matchAll(/--([a-z]+)\s/g)) expect(script).toContain(flag[1]!);
});

test("the documented command resolves the script wherever the skill is installed", () => {
  // The skill can live in the project or in the user's home. A command hardcoding one of those
  // fails silently in the other, which is how it shipped.
  const readme = readFileSync(join(dir, "README.md"), "utf8");
  for (const text of [brief, readme]) {
    const resolve = /SCRIPTS=\$\(dirname "\$\(ls ([\s\S]+?)\)"\)/.exec(text);
    expect(resolve).not.toBeNull();
    expect(resolve![1]).toContain(".claude/skills/decision-record/scripts/collect.ts");
    expect(resolve![1]).toContain("~/.claude/skills/decision-record/scripts/collect.ts");
    // Either runtime will do, so the command must pick one rather than assume bun is present.
    expect(text).toContain("command -v bun || command -v node");
    expect(text).toContain('"$RUNTIME" "$SCRIPTS/collect.ts"');
  }
  // No instruction may hardcode one install location as the script to run.
  expect(brief + readme).not.toMatch(/(?:bun|node) \.claude\/skills/);
  expect(brief + readme).not.toMatch(/(?:bun|node) skills\//);
});

test("both READMEs give the standard install, plus one an agent can run", () => {
  // The convention across the 49 plugins in the official marketplace is a bare slash command
  // and nothing else: no scope flag, no -y, and no "restart Claude Code", which exactly one
  // of them mentions. Keep to that. The shell form is the one addition, because a slash
  // command is typed by a person and an agent sent to this repository cannot run one.
  const root = readFileSync("README.md", "utf8");
  const skillReadme = readFileSync(join(dir, "README.md"), "utf8");
  for (const text of [root, skillReadme]) {
    expect(text).toContain("/plugin marketplace add magidmroueh/Rift");
    expect(text).toContain("/plugin install rift-review@rift");
    expect(text).toContain("claude plugin marketplace add magidmroueh/Rift");
    expect(text).toContain("claude plugin install rift-review@rift");
    // Defaults and unverified claims are noise. --scope user is already the default, and
    // nothing in `claude plugin install --help` says an install needs a restart.
    expect(text).not.toMatch(/--scope|--yes|\brestart\b/i);
  }
});

test("the repository publishes the skill as a plugin", () => {
  const plugin = JSON.parse(readFileSync(".claude-plugin/plugin.json", "utf8"));
  const market = JSON.parse(readFileSync(".claude-plugin/marketplace.json", "utf8"));
  expect(plugin.name).toBe("rift-review");
  expect(plugin.description.length).toBeGreaterThan(40);
  expect(plugin.author.name).toBeTruthy();
  // The plugin is the repository itself, so the marketplace entry points at its root.
  expect(market.plugins).toHaveLength(1);
  expect(market.plugins[0].name).toBe(plugin.name);
  expect(market.plugins[0].source).toBe("./");
  expect(market.owner.name).toBeTruthy();
  // A plugin loads skills from skills/<name>/, never from .claude/skills.
  expect(existsSync("skills/decision-record/SKILL.md")).toBe(true);
  // The documented command must also resolve the plugin install, which the other two cannot.
  expect(brief).toContain("CLAUDE_PLUGIN_ROOT");
  expect(readFileSync(join(dir, "README.md"), "utf8")).toContain("/plugin install rift-review@" + market.name);
});

test("the brief holds the rules that make this a decision record, not a diff review", () => {
  expect(brief).toContain("not a list of problems");
  for (const rule of ["A decision is one thing that was decided", "Not one per file, not one per hunk"]) {
    expect(brief).toContain(rule);
  }
  // Inventing a reason would destroy the only signal this record adds.
  expect(brief).toContain("Do not invent reasons");
  expect(brief).toContain("never paper over it");
  // Who decided it must be judged, not assumed from the prompt.
  expect(brief).toContain("a prompt asking for one thing does not cover three");
  // Behaviour, not diff.
  expect(brief).toContain("in plain words, not the diff");
  // The implementation is judged separately from the decision.
  for (const verdict of ["matches", "diverges", "unclear"]) expect(brief).toContain(verdict);
  expect(brief).toContain("Never put hunk text or a diff in the report");
  expect(skill).toContain("rift-reviewer");
});

test("a reviewer that cannot run the collector stops instead of improvising", () => {
  // Observed in the eval suite: with git unreachable, the subagent rebuilt the diff by reading
  // .git directly and still emitted a record carrying a tally, authorship and "no recorded
  // reason" lines. None of those had been checked against anything, and the record was
  // indistinguishable from a real one. That is the failure the whole skill exists to prevent.
  expect(brief).toContain("If the collector does not run, stop.");
  expect(brief).toMatch(/not by reading `\.git` directly/);
  expect(brief).toMatch(/worse than returning nothing/);
});

test("the skill needs nothing but git and a JavaScript runtime", () => {
  // The point of collapsing to a skill: no database, no server, no network, no workspace imports.
  for (const gone of ["bun:sqlite", "Bun.serve", "fetch(", "@rift/", "require(", "127.0.0.1"]) {
    expect(script).not.toContain(gone);
  }
  // Nothing bun-only may creep back in: the collector has to run under node too, and a runtime
  // global or a bun-only import.meta field would fail only for the users who do not have bun.
  // Prose is stripped first, so a comment may name the thing it is warning against.
  const code = script
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join("\n");
  expect(code).not.toMatch(/\bBun\./);
  expect(code).not.toMatch(/import\.meta\.main/);
  // Everything it reads comes from git and the local filesystem.
  expect(script).toContain("spawnSync");
  expect(script).toContain("readFileSync");
  const imports = [...script.matchAll(/from "([^"]+)"/g)].map((match) => match[1]!);
  expect(imports.every((name) => name.startsWith("node:"))).toBe(true);
});
