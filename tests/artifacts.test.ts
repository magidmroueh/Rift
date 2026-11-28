import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage } from "../packages/storage/src";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "rift-artifacts-"));
  return { directory, [Symbol.dispose]: () => rmSync(directory, { recursive: true, force: true }) };
}

test("verified bytes survive restart and expose missing or corrupted evidence", () => {
  using data = fixture();
  const bytes = Buffer.from([0, 255, 65]);
  const first = openStorage(data.directory);
  const digest = first.putArtifact(bytes, "application/octet-stream");
  first.close();
  const store = openStorage(data.directory);
  try {
    expect(digest).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(store.putArtifact(bytes, "application/octet-stream")).toBe(digest);
    expect(store.readArtifact(digest)).toEqual({ available: true, bytes });
    const object = join(data.directory, "objects", digest);
    writeFileSync(object, Buffer.from([1, 2, 3]));
    expect(store.readArtifact(digest)).toEqual({ available: false, reason: "integrity" });
    expect(() => store.putArtifact(bytes, "application/octet-stream")).toThrow();
    rmSync(object);
    expect(store.readArtifact(digest)).toEqual({ available: false, reason: "missing" });
    expect(() => store.readArtifact("../outside")).toThrow();
  } finally { store.close(); }
});

test("a crash after publication can be retried without duplicate metadata", async () => {
  using data = fixture();
  const bytes = Buffer.from("interrupted fixture");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const object = join(data.directory, "objects", digest);
  const child = Bun.spawn([process.execPath, "-e", `
    import { openStorage } from "./packages/storage/src";
    const store = openStorage(process.argv[1]);
    console.log("ready");
    await Bun.stdin.text();
    store.putArtifact(Buffer.from("interrupted fixture"), "text/plain");
  `, data.directory], { stdin: "pipe", stdout: "pipe" });
  try {
    const stream = child.stdout.getReader();
    expect(new TextDecoder().decode((await stream.read()).value).trim()).toBe("ready");
    const writer = new Database(join(data.directory, "rift.sqlite"));
    try {
      writer.exec("BEGIN IMMEDIATE");
      child.stdin.end();
      const deadline = Date.now() + 2000;
      while (!(await Bun.file(object).exists()) && Date.now() < deadline) await Bun.sleep(5);
      expect(readFileSync(object)).toEqual(bytes);
      child.kill("SIGKILL");
      await child.exited;
      expect(writer.query("SELECT count(*) AS n FROM artifacts").get()).toEqual({ n: 0 });
    } finally { writer.close(); }
    const store = openStorage(data.directory);
    try {
      expect(store.readArtifact(digest)).toEqual({ available: false, reason: "unknown" });
      expect(store.putArtifact(bytes, "text/plain")).toBe(digest);
      expect(store.readArtifact(digest)).toEqual({ available: true, bytes });
    } finally { store.close(); }
  } finally { child.kill(); await child.exited; }
});

test("concurrent openers create one restorable pre-migration snapshot", async () => {
  using data = fixture();
  const path = join(data.directory, "rift.sqlite");
  const legacy = new Database(path);
  legacy.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES ('preserved')");
  legacy.close();
  const children = Array.from({ length: 3 }, () => Bun.spawn([process.execPath, "-e",
    'import { openStorage } from "./packages/storage/src"; openStorage(process.argv[1]).close()',
    data.directory], { stdout: "ignore", stderr: "inherit" }));
  expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0, 0]);
  const backups = readdirSync(data.directory).filter(name => name.startsWith("backup-v0-"));
  expect(backups).toHaveLength(1);
  using restored = fixture();
  const copy = join(restored.directory, "rift.sqlite");
  copyFileSync(join(data.directory, backups[0]!), copy);
  const db = new Database(copy);
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(db.query("SELECT * FROM marker").get()).toEqual({ value: "preserved" });
    expect(db.query("SELECT name FROM sqlite_schema WHERE name='artifacts'").get()).toBeNull();
  } finally { db.close(); }
  openStorage(restored.directory).close();
});

test("opening a newer database fails without rewriting its version", () => {
  using data = fixture();
  const db = new Database(join(data.directory, "rift.sqlite"));
  try {
    db.exec("PRAGMA user_version=99");
    expect(() => openStorage(data.directory)).toThrow("Unsupported Rift database version");
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 99 });
  } finally { db.close(); }
});
