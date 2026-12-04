import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = "skills/rift-review";
const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
const brief = readFileSync(join(dir, "references/reviewer.md"), "utf8");
const script = readFileSync(join(dir, "scripts/collect.ts"), "utf8");

test("the skill declares the frontmatter Claude Code loads it by", () => {
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill);
  expect(frontmatter).not.toBeNull();
  const fields = new Map(frontmatter![1]!.split("\n").map((line) => {
    const at = line.indexOf(":");
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const;
  }));
  expect(fields.get("name")).toBe("rift-review");
  // The description is all the model sees when deciding whether to load the skill.
  for (const trigger of ["review", "decision", "staged", "commit"]) {
    expect(fields.get("description")).toContain(trigger);
  }
  expect(existsSync(join(dir, "references/reviewer.md"))).toBe(true);
  expect(existsSync(join(dir, "scripts/collect.ts"))).toBe(true);
  expect(existsSync(join(dir, "README.md"))).toBe(true);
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
  for (const text of [skill, readme]) {
    const command = /RIFT=\$\(ls ([^)]+)\)/.exec(text);
    expect(command).not.toBeNull();
    expect(command![1]).toContain(".claude/skills/rift-review/scripts/collect.ts");
    expect(command![1]).toContain("~/.claude/skills/rift-review/scripts/collect.ts");
    expect(text).toContain('bun "$RIFT"');
  }
  // No instruction may hardcode one install location as the script to run.
  expect(skill + readme).not.toMatch(/bun \.claude\/skills/);
  expect(skill + readme).not.toMatch(/bun skills\//);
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
  expect(existsSync("skills/rift-review/SKILL.md")).toBe(true);
  // The documented command must also resolve the plugin install, which the other two cannot.
  expect(skill).toContain("CLAUDE_PLUGIN_ROOT");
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
  expect(skill).toContain("subagent");
});

test("the skill needs nothing but git and bun", () => {
  // The point of collapsing to a skill: no database, no server, no network, no workspace imports.
  for (const gone of ["bun:sqlite", "Bun.serve", "fetch(", "@rift/", "require(", "127.0.0.1"]) {
    expect(script).not.toContain(gone);
  }
  // Everything it reads comes from git and the local filesystem.
  expect(script).toContain("Bun.spawnSync");
  expect(script).toContain("readFileSync");
  const imports = [...script.matchAll(/from "([^"]+)"/g)].map((match) => match[1]!);
  expect(imports.every((name) => name.startsWith("node:"))).toBe(true);
});
