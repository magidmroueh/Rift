import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const skillDir = ".claude/skills/rift-review";
const skill = readFileSync(join(skillDir, "SKILL.md"), "utf8");
const brief = readFileSync(join(skillDir, "references/reviewer.md"), "utf8");

test("the review skill declares the frontmatter Claude Code loads it by", () => {
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill);
  expect(frontmatter).not.toBeNull();
  const fields = new Map(
    frontmatter![1]!.split("\n").map((line) => {
      const at = line.indexOf(":");
      return [line.slice(0, at).trim(), line.slice(at + 1).trim()] as const;
    }),
  );
  expect(fields.get("name")).toBe("rift-review");
  expect(fields.get("description")?.length).toBeGreaterThan(80);
  // The description is the only thing the model sees when deciding to load the skill.
  for (const trigger of ["review", "staged", "commit", "since the last review"]) {
    expect(fields.get("description")).toContain(trigger);
  }
  expect(skill).toContain("references/reviewer.md");
  expect(existsSync(join(skillDir, "references/reviewer.md"))).toBe(true);
});

test("the reviewer brief only names tools the MCP server registers", () => {
  const server = readFileSync("apps/cli/src/mcp.ts", "utf8");
  const registered = new Set(
    Array.from(server.matchAll(/registerTool\("([a-z_]+)"/g), (match) => match[1]!),
  );
  expect(registered.size).toBeGreaterThan(0);
  const mentioned = new Set(Array.from(brief.matchAll(/`([a-z]+_[a-z_]+)`/g), (match) => match[1]!));
  const tools = [...mentioned].filter((name) => /^(start|get|add|update|list|submit)_/.test(name));
  expect(tools.length).toBeGreaterThan(2);
  for (const tool of tools) expect(registered).toContain(tool);
  for (const required of ["start_review", "list_evals", "submit_scores"]) {
    expect(mentioned).toContain(required);
  }
});

test("the reviewer brief only names CLI selections and response fields the code provides", async () => {
  const help = await new Response(
    Bun.spawn([process.execPath, "apps/cli/src/index.ts", "review", "--help"], { stdout: "pipe" }).stdout,
  ).text();
  const fallback = brief.slice(brief.indexOf("## CLI fallback"));
  for (const flag of Array.from(fallback.matchAll(/--[a-z-]+/g), (match) => match[0])) {
    expect(help).toContain(flag);
  }
  // Payload fields the brief tells the reviewer to read must exist in the review schemas.
  for (const field of ["verdict", "evals", "observations", "delta", "notes", "rationale", "score", "movement"]) {
    expect(brief).toContain(field);
  }
  const contracts = readFileSync("packages/contracts/src/reviews.ts", "utf8")
    + readFileSync("packages/contracts/src/evals.ts", "utf8");
  for (const field of ["verdict", "evals", "rationale", "movement", "outOfDate", "stabilised"]) {
    expect(contracts).toContain(field);
  }
  for (const state of ["ready", "human_required", "blocked", "pending"]) expect(contracts).toContain(state);
  for (const movement of ["improving", "regressing", "stable", "unsettled"]) expect(contracts).toContain(movement);
});

test("the project MCP configuration starts the server from this checkout", async () => {
  const config = JSON.parse(readFileSync(".mcp.json", "utf8"));
  const rift = config.mcpServers?.rift;
  expect(rift?.command).toBe("bun");
  expect(rift?.args.at(-1)).toBe("mcp");
  const entry = rift.args.find((argument: string) => argument.endsWith(".ts"));
  expect(existsSync(entry)).toBe(true);
  const manifest = await Bun.file("apps/cli/package.json").json();
  expect(manifest.bin.rift.endsWith(entry.slice(entry.indexOf("src/")))).toBe(true);
});

test("the skill keeps the review out of the main conversation and never edits files", () => {
  expect(skill).toContain("subagent");
  expect(/\bverbatim\b/.test(skill)).toBe(true);
  expect(brief).toContain("You do not edit files.");
  for (const forbidden of ["No Edit", "no commits"]) expect(brief).toContain(forbidden);
  // The report must stay free of diff text so the caller's context is not filled with the change.
  expect(brief).toContain("Never include hunk text or a diff");
});

test("the brief scores against rubrics instead of inventorying the diff", () => {
  // The whole point of M3: coverage of every hunk is not the job, and the brief must not ask for it.
  expect(brief).toContain("not to inventory the diff");
  expect(brief).toContain("You are not required to read every hunk");
  expect(brief).toMatch(/Prioritise in this order/);
  // The superseded brief opened section 2 with "Read all of `hunk.text`".
  expect(brief).not.toContain("Read all of");
  expect(brief).toContain("Be honest about coverage.");
  // The report leads with the decision, not a finding list.
  expect(brief.indexOf("<verdict headline>")).toBeLessThan(brief.indexOf("Evidence: rift open"));
  expect(skill).toContain("can this be merged with confidence");
});
