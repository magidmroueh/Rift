import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freezeCommitted, freezeMutable, inspectRepository } from "../packages/git/src";
import { hasCredential } from "../packages/git/src/evidence";
import { openStorage } from "../packages/storage/src";

const keep: [string, string][] = [
  ["type annotation", "  password: string;"],
  ["optional field", "  apiKey: string | null;"],
  ["destructuring default", "const { token = null } = options;"],
  ["schema field", "const schema = z.object({ token: z.string() });"],
  ["function parameter", "export function login(user: string, password: string) {}"],
  ["comment", "// the token: see docs for how to rotate it"],
  ["reference to a secret", "const token = process.env.SESSION_TOKEN;"],
  ["parsed value", "const token = tokenSchema.parse(await file.text());"],
  ["property read", "const token = options.token;"],
  ["placeholder", 'password: "changeme"'],
  ["masked value", 'apiKey: "****************"'],
  ["template reference", 'API_KEY: "${{ secrets.API_KEY }}"'],
  ["header prefix", 'headers: { authorization: "Bearer " + token }'],
  ["empty value", 'password: ""'],
  ["short value", 'token: "abc"'],
];

const omit: [string, string][] = [
  ["password literal", 'const password = "hunter2";'],
  ["json credential", '  "apiKey": "9f8e7d6c5b4a3210",'],
  ["ini assignment", "token = fixture-value"],
  ["env assignment", "SESSION_SIGNING_KEY=s3cr3t-demo-value"],
  ["openai key", 'const key = "sk-abcdefghijklmnopqrstuvwx";'],
  ["github token", "ghp_abcdefghijklmnopqrstuvwxyz0123"],
  ["aws access key", "AKIAIOSFODNN7EXAMPLE"],
  ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r"],
  ["private key block", "-----BEGIN RSA PRIVATE KEY-----"],
  ["url credentials", "git remote add origin https://user:p4ssw0rd@example.com/repo.git"],
];

test("credential detection keeps code that names a secret and omits code that carries one", () => {
  for (const [name, line] of keep) expect(`${name}: ${hasCredential(line)}`).toBe(`${name}: false`);
  for (const [name, line] of omit) expect(`${name}: ${hasCredential(line)}`).toBe(`${name}: true`);
});

test("Rift's own source stays reviewable under the rule", async () => {
  // Scoped to shipped source: the fixtures and docs below carry secret-shaped strings on purpose.
  const files = (await Bun.$`git ls-files`.text())
    .trim().split("\n")
    .filter((path) => /^(?:apps|packages)\/[^/]+\/src\/.+\.(?:ts|tsx|js)$/.test(path));
  const blanked: string[] = [];
  for (const path of files) {
    if (hasCredential(await Bun.file(path).text().catch(() => ""))) blanked.push(path);
  }
  expect(blanked).toEqual([]);
  expect(files.length).toBeGreaterThan(15);
});

function fixture(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(
      ["git", "-c", "user.name=Rift", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: root, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
    );
    if (proc.exitCode) throw new Error(proc.stderr.toString());
    return proc.stdout.toString().trim();
  };
  git("init", "-q");
  return { root, git, close: () => rmSync(root, { recursive: true, force: true }) };
}

const base = Array.from({ length: 40 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n";

/** Edits the file at two distant points so Git emits two hunks: one ordinary, one carrying a key. */
function leaky(secret: string) {
  const lines = base.split("\n");
  lines[2] = "export function login(user: string, password: string) { return verify(user, password); }";
  lines[36] = `const apiKey = "${secret}";`;
  return lines.join("\n");
}

test("a committed change omits only the hunk carrying the key and keeps the surrounding code", async () => {
  const f = fixture("rift-redaction-committed-");
  try {
    writeFileSync(join(f.root, "auth.ts"), base);
    f.git("add", "auth.ts");
    f.git("commit", "-qm", "base");
    writeFileSync(join(f.root, "auth.ts"), leaky("sk-placeholderplaceholder1"));
    f.git("commit", "-qam", "edits");
    const result = await freezeCommitted(f.root, "sha1", {
      kind: "commit", repositoryId: crypto.randomUUID(), revision: "HEAD",
    });
    const file = result.files[0]!;
    expect(file.omission).toBeNull();
    expect(file.hunks.length).toBeGreaterThan(1);
    const omitted = file.hunks.filter((hunk) => hunk.omission === "sensitive_text");
    expect(omitted).toHaveLength(1);
    expect(omitted[0]?.text).toBe("");
    const readable = file.hunks.filter((hunk) => !hunk.omission);
    expect(readable.length).toBeGreaterThan(0);
    expect(readable.map((hunk) => hunk.text).join("")).toContain("password: string");
    expect(JSON.stringify(result)).not.toContain("sk-placeholderplaceholder1");
  } finally { f.close(); }
});

test("a working-tree change redacts per hunk and a sensitive path is still omitted whole", async () => {
  const f = fixture("rift-redaction-mutable-");
  const state = mkdtempSync(join(tmpdir(), "rift-redaction-store-"));
  const store = openStorage(state);
  try {
    writeFileSync(join(f.root, "auth.ts"), base);
    writeFileSync(join(f.root, ".env"), "PLACEHOLDER=1\n");
    f.git("add", "--all");
    f.git("commit", "-qm", "base");
    writeFileSync(join(f.root, "auth.ts"), leaky("sk-anotherplaceholdervalue"));
    writeFileSync(join(f.root, ".env"), "SESSION_SIGNING_KEY=s3cr3t-demo-value\n");
    const { repository, worktree } = store.register(await inspectRepository(f.root));
    const result = await freezeMutable(
      f.root, repository.objectFormat, { kind: "worktree", repositoryId: repository.id }, worktree!.id);
    const byPath = new Map(result.files.map((file) => [(file.newPath ?? file.oldPath)?.display, file]));
    const auth = byPath.get("auth.ts")!;
    expect(auth.omission).toBeNull();
    expect(auth.hunks.filter((hunk) => hunk.omission === "sensitive_text")).toHaveLength(1);
    expect(auth.hunks.some((hunk) => hunk.text.includes("password: string"))).toBe(true);
    expect(byPath.get(".env")?.omission).toBe("sensitive_path");
    expect(JSON.stringify(result)).not.toContain("sk-anotherplaceholdervalue");
    expect(JSON.stringify(result)).not.toContain("s3cr3t-demo-value");

    // The review surfaces the omitted hunk in its own observation rather than hiding it.
    const target = store.saveTarget(result);
    const run = store.reviews.enqueue(target.id)!;
    store.reviews.processNext();
    const observations = store.reviews.evidenceAll(run.id)!;
    const hidden = observations.filter((item) => item.omission === "sensitive_text");
    expect(hidden).toHaveLength(1);
    expect(hidden[0]?.statement).toEndWith("· content omitted");
    expect(hidden[0]?.hunk?.text).toBe("");
    expect(observations.find((item) => item.path === ".env")?.omission).toBe("sensitive_path");
    expect(observations.some((item) => item.hunk?.text.includes("password: string"))).toBe(true);
  } finally {
    store.close();
    rmSync(state, { recursive: true, force: true });
    f.close();
  }
});

test("an artifact frozen before per-hunk redaction still reopens", () => {
  const state = mkdtempSync(join(tmpdir(), "rift-redaction-legacy-"));
  const store = openStorage(state);
  try {
    const repositoryId = store.register({
      commonDir: join(state, "fixture/.git"), commonIdentity: "fixture:" + state,
      objectFormat: "sha1", worktree: null,
    }).repository.id;
    const legacy = {
      schemaVersion: 1 as const, repositoryId,
      head: { algorithm: "sha1" as const, hex: "1".repeat(40) },
      baseTip: null, comparisonBase: { algorithm: "sha1" as const, hex: "0".repeat(40) },
      mode: "parent" as const, parent: 1,
      files: [{
        oldPath: { key: Buffer.from("a.ts").toString("base64"), display: "a.ts" },
        newPath: { key: Buffer.from("a.ts").toString("base64"), display: "a.ts" },
        oldMode: "100644", newMode: "100644", oldOid: null, newOid: null, status: "M",
        // No omission key on the hunk, exactly as earlier versions wrote it.
        hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, text: "@@ -1 +1 @@\n+kept\n" }],
        omission: null,
      }],
    };
    const saved = store.saveTarget(legacy);
    expect(store.getTarget(saved.id)).toEqual(saved);
    const run = store.reviews.enqueue(saved.id)!;
    store.reviews.processNext();
    expect(store.reviews.evidenceAll(run.id)![0]).toMatchObject({ omission: null, hunk: { text: "@@ -1 +1 @@\n+kept\n" } });
  } finally {
    store.close();
    rmSync(state, { recursive: true, force: true });
  }
});
