import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", ".claude", "skills", "rift-review", "scripts", "collect.ts");

function repo() {
  const root = mkdtempSync(join(tmpdir(), "rift-skill-"));
  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], {
      cwd: root, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (proc.exitCode) throw new Error(proc.stderr.toString());
    return proc.stdout.toString();
  };
  git("init", "-q", "-b", "main");
  return { root, git, close: () => rmSync(root, { recursive: true, force: true }) };
}

const collect = (root: string, ...args: string[]) => {
  const proc = Bun.spawnSync([process.execPath, script, "--dir", root, ...args], {
    env: { ...process.env, HOME: join(root, "home") },
  });
  if (proc.exitCode) throw new Error(proc.stderr.toString());
  return JSON.parse(proc.stdout.toString());
};

test("the collector reports hunks per file and withholds only credential values", () => {
  const r = repo();
  try {
    writeFileSync(join(r.root, "auth.ts"), "export const ready = false;\n");
    r.git("add", "-A");
    r.git("commit", "-qm", "base");
    writeFileSync(join(r.root, "auth.ts"),
      "export function login(user: string, password: string) { return user; }\n");
    writeFileSync(join(r.root, "keys.ts"), 'export const apiKey = "sk-abcdefghijklmnopqrstu";\n');
    writeFileSync(join(r.root, ".env"), "TOKEN=abc123def456\n");
    r.git("add", "-A");
    const out = collect(r.root, "--kind", "staged");
    const byPath = new Map<string, any>(out.change.map((f: any) => [f.path, f]));
    // Naming a credential keeps the code readable; a credential value does not.
    expect(byPath.get("auth.ts").hunks[0].omitted).toBeNull();
    expect(byPath.get("auth.ts").hunks[0].text).toContain("password: string");
    expect(byPath.get("keys.ts").hunks[0].omitted).toBe("credential");
    expect(byPath.get("keys.ts").hunks[0].text).not.toContain("sk-abcdefghijklmnopqrstu");
    expect(byPath.get(".env").omitted).toBe("sensitive path");
    expect(JSON.stringify(out)).not.toContain("abc123def456");
    expect(out.warnings.join(" ")).toContain("No transcript matched");
  } finally { r.close(); }
});

test("turns keep each edit's own reason, count shell edits and skip subagent work", () => {
  const r = repo();
  try {
    writeFileSync(join(r.root, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(r.root, "b.ts"), "export const b = 1;\n");
    r.git("add", "-A");
    r.git("commit", "-qm", "base");
    writeFileSync(join(r.root, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(r.root, "b.ts"), "export const b = 2;\n");
    r.git("add", "-A");

    const slug = r.root.replace(/[^A-Za-z0-9]/g, "-");
    const home = join(r.root, "home", ".claude", "projects", slug);
    mkdirSync(home, { recursive: true });
    const line = (o: unknown) => `${JSON.stringify(o)}\n`;
    writeFileSync(join(home, "s.jsonl"),
      line({ type: "user", sessionId: "s", timestamp: "2026-12-01T10:00:00Z", message: { content: "Bump a." } }) +
      line({ type: "assistant", sessionId: "s", timestamp: "2026-12-01T10:00:01Z", message: { content: [
        { type: "text", text: "Editing a." },
        { type: "tool_use", name: "Edit", input: { file_path: join(r.root, "a.ts"), new_string: "x" } },
      ] } }) +
      // An edit made through the shell still counts as a step.
      line({ type: "assistant", sessionId: "s", timestamp: "2026-12-01T10:00:02Z", message: { content: [
        { type: "text", text: "Bumping b with sed while I am here." },
        { type: "tool_use", name: "Bash", input: { command: "sed -i '' s/1/2/ b.ts" } },
      ] } }) +
      // A subagent's work is not a decision about this change.
      line({ type: "assistant", isSidechain: true, sessionId: "s", timestamp: "2026-12-01T10:00:03Z", message: { content: [
        { type: "tool_use", name: "Edit", input: { file_path: join(r.root, "a.ts"), new_string: "y" } },
      ] } }));

    const out = collect(r.root, "--kind", "staged");
    expect(out.turns).toHaveLength(1);
    expect(out.turns[0].prompt).toBe("Bump a.");
    expect(out.turns[0].steps.map((s: any) => [s.files, s.reasoning])).toEqual([
      [["a.ts"], "Editing a."],
      [["b.ts"], "Bumping b with sed while I am here."],
    ]);
    expect(out.unexplainedFiles).toEqual([]);
    expect(out.warnings).toEqual([]);
  } finally { r.close(); }
});
