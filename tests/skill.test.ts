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
  const tools = [...mentioned].filter((name) => /^(start|get|add|update|list)_/.test(name));
  expect(tools.length).toBeGreaterThan(2);
  for (const tool of tools) expect(registered).toContain(tool);
  for (const required of ["start_review", "add_findings", "update_finding"]) {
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
  const contracts = readFileSync("packages/contracts/src/reviews.ts", "utf8");
  // Field names the brief tells the reviewer to read must exist in the review payload schemas.
  for (const field of ["observations", "findings", "delta", "notes", "omission", "citations", "suggestion", "severity"]) {
    expect(brief).toContain(field);
  }
  for (const field of ["findings", "delta", "citations", "suggestion", "severity", "status"]) {
    expect(contracts).toContain(field);
  }
  for (const status of ["resolved", "dismissed", "open"]) expect(contracts).toContain(status);
  for (const severity of ["high", "medium", "low", "note"]) expect(contracts).toContain(`"${severity}"`);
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
  expect(brief).toContain("Never include hunk text or a diff in the report.");
});
