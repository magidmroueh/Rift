import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "skills", "decision-record", "scripts", "collect.ts");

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
  return {
    root, git,
    close: () => {
      rmSync(root, { recursive: true, force: true });
      rmSync(`${root}-home`, { recursive: true, force: true });
    },
  };
}

// The fake HOME sits beside the repository, never inside it, or Bun's cache lands in the diff.
const fakeHome = (root: string) => `${root}-home`;

const collect = (root: string, ...args: string[]) => {
  const proc = Bun.spawnSync([process.execPath, script, "--dir", root, ...args], {
    env: { ...process.env, HOME: fakeHome(root) },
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
    // The secret goes; the line around it stays, so the reviewer can still judge the code.
    // Blanking the hunk used to take unrelated code out of the review with it.
    const keys = byPath.get("keys.ts").hunks[0];
    expect(keys.omitted).toBe("credential value");
    expect(keys.text).not.toContain("sk-abcdefghijklmnopqrstu");
    expect(keys.text).toContain("export const apiKey");
    expect(keys.text).toContain("redacted");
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
    const home = join(fakeHome(r.root), ".claude", "projects", slug);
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

import { shellWrites } from "../skills/decision-record/scripts/collect";

const changed = new Set(["src/auth.ts", "src/store.ts", "tests/auth.test.ts"]);

test("a shell command that only reads a file is not an edit", () => {
  // Attributing a read to a turn puts a decision under the wrong reason, which is worse
  // than recording no reason at all.
  const reads = [
    "cat src/auth.ts",
    "grep -n 'verify' src/auth.ts",
    "head -20 src/auth.ts && wc -l src/store.ts",
    "sed -n '1,40p' src/auth.ts",
    "bun test tests/auth.test.ts",
    "git diff src/auth.ts",
    "git log --oneline -- src/auth.ts",
    "rg --files-with-matches token src/auth.ts",
    "python3 -c \"print(open('src/auth.ts').read())\"",
    "bun test > /tmp/out.log",
  ];
  for (const command of reads) {
    expect(`${command} -> ${shellWrites(command, changed).join(",")}`).toBe(`${command} -> `);
  }
});

test("a shell command that writes a file is an edit, and only the file it writes", () => {
  const writes: [string, string[]][] = [
    ["sed -i '' s/one/two/ src/auth.ts", ["src/auth.ts"]],
    ["perl -i -pe 's/a/b/' src/store.ts", ["src/store.ts"]],
    ["cat > src/auth.ts <<'EOF'\nexport const a = 1;\nEOF", ["src/auth.ts"]],
    ["echo 'x' >> src/store.ts", ["src/store.ts"]],
    ["cp /tmp/new.ts src/auth.ts", ["src/auth.ts"]],
    ["rm src/store.ts", ["src/store.ts"]],
    ["git apply /tmp/fix.patch # touches src/auth.ts", ["src/auth.ts"]],
    ["python3 - <<'PY'\np = pathlib.Path('src/auth.ts')\np.write_text(s)\nPY", ["src/auth.ts"]],
    ["python3 -c \"open('src/store.ts','w').write(x)\"", ["src/store.ts"]],
    // A command that reads one file and writes another attributes only the one it wrote.
    ["grep -v skip src/auth.ts > src/store.ts", ["src/store.ts"]],
  ];
  for (const [command, expected] of writes) {
    expect(`${command.slice(0, 28)} -> ${shellWrites(command, changed).sort().join(",")}`)
      .toBe(`${command.slice(0, 28)} -> ${expected.sort().join(",")}`);
  }
});

test("a command naming no changed file writes nothing", () => {
  expect(shellWrites("sed -i '' s/a/b/ other/file.ts", changed)).toEqual([]);
  expect(shellWrites("", changed)).toEqual([]);
});

test("a root commit and a merge commit review as the change they made, not as nothing", () => {
  const r = repo();
  try {
    writeFileSync(join(r.root, "a.ts"), "export const a = 1;\n");
    r.git("add", "-A");
    r.git("commit", "-qm", "root");
    // `rev^!` excludes every parent, so a root commit has nothing to diff against.
    const root = collect(r.root, "--kind", "commit", "--rev", "HEAD");
    expect(root.change.map((f: any) => [f.path, f.status])).toEqual([["a.ts", "added"]]);
    expect(root.change[0].hunks[0].text).toContain("+export const a = 1;");

    r.git("checkout", "-qb", "side");
    writeFileSync(join(r.root, "b.ts"), "export const b = 2;\n");
    r.git("add", "-A");
    r.git("commit", "-qm", "side");
    r.git("checkout", "-q", "main");
    writeFileSync(join(r.root, "c.ts"), "export const c = 3;\n");
    r.git("add", "-A");
    r.git("commit", "-qm", "main");
    r.git("merge", "--no-ff", "--no-edit", "-q", "side");
    // A merge has several parents, so it is reviewed against the first: what it brought in.
    const merge = collect(r.root, "--kind", "commit", "--rev", "HEAD");
    expect(merge.change.map((f: any) => f.path)).toEqual(["b.ts"]);

    // An ordinary commit is unaffected.
    const ordinary = collect(r.root, "--kind", "commit", "--rev", "side");
    expect(ordinary.change.map((f: any) => f.path)).toEqual(["b.ts"]);
  } finally { r.close(); }
});
