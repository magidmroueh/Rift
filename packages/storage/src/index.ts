import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { canonicalBytes, changeSetSchema, type ChangeSet, type RepositoryProbe, type Registration } from "@rift/contracts";
import { deltaMigration, findingsMigration, offlineReviews, reviewsMigration } from "./reviews";
import { scoresMigration, scoreStore } from "./evals";
import { sessionsMigration, sessionStore } from "./sessions";
import { artifacts, repositories, worktrees } from "./schema";

function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  ) {
    throw new Error("Storage directory must be private.");
  }
}

const sha256 = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const maxBlob = 2 * 1024 * 1024;

function verifiedBytes(path: string, digest: string, size: number) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== size || size > maxBlob)
      throw new Error("Artifact size mismatch.");
    const data = readFileSync(fd);
    if (sha256(data) !== digest)
      throw new Error("Artifact integrity mismatch.");
    return data;
  } finally {
    closeSync(fd);
  }
}

const migrations = [
  `CREATE TABLE artifacts (
    digest TEXT PRIMARY KEY NOT NULL, mediaType TEXT NOT NULL, storageVersion INTEGER NOT NULL,
    byteLength INTEGER NOT NULL CHECK(byteLength >= 0), createdAt INTEGER NOT NULL
  ) STRICT;`,
  `CREATE TABLE repositories (
    id TEXT PRIMARY KEY NOT NULL, identity TEXT NOT NULL UNIQUE, commonDir TEXT NOT NULL,
    objectFormat TEXT NOT NULL CHECK(objectFormat IN ('sha1','sha256')), createdAt INTEGER NOT NULL, lastSeenAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE worktrees (
    id TEXT PRIMARY KEY NOT NULL, repositoryId TEXT NOT NULL REFERENCES repositories(id),
    identity TEXT NOT NULL, root TEXT NOT NULL, lastSeenAt INTEGER NOT NULL,
    UNIQUE(repositoryId, identity)
  ) STRICT;`,
  `CREATE TABLE targets (
    id TEXT PRIMARY KEY NOT NULL, repositoryId TEXT NOT NULL REFERENCES repositories(id),
    fingerprint TEXT NOT NULL REFERENCES artifacts(digest), createdAt INTEGER NOT NULL,
    UNIQUE(repositoryId, fingerprint)
  ) STRICT;`,
  reviewsMigration,
  findingsMigration,
  deltaMigration,
  sessionsMigration,
  scoresMigration,
  // Without this a review is gated by whichever checkout was seen last, not its own.
  "ALTER TABLE targets ADD COLUMN worktreeId TEXT REFERENCES worktrees(id);",
];

function migrate(db: Database, path: string, directory: string) {
  db.transaction(() => {
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
    if (version === undefined || version > migrations.length)
      throw new Error("Unsupported Rift database version.");
    if (version === migrations.length) return;
    const hasSchema = db.query("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
    if (version > 0 || hasSchema) {
      // The writer reservation holds the source at the same version for the snapshot.
      const backup = join(directory, `backup-v${version}-${randomUUID()}.sqlite`);
      const reader = new Database(path, { readonly: true });
      try {
        reader.query("VACUUM INTO ?").run(backup);
        chmodSync(backup, 0o600);
        const copy = new Database(backup, { readonly: true });
        try {
          if (copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok")
            throw new Error("Database backup verification failed.");
        } finally { copy.close(); }
      } finally { reader.close(); }
    }
    for (const sql of migrations.slice(version)) db.exec(sql);
    db.exec(`PRAGMA user_version = ${migrations.length}`);
  }).immediate();
}

export function openStorage(directory: string) {
  privateDir(directory);
  const objectDir = join(directory, "objects");
  privateDir(objectDir);
  const path = join(directory, "rift.sqlite");
  const sqlite = new Database(path);
  try {
    chmodSync(path, 0o600);
    sqlite.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;");
    migrate(sqlite, path, directory);
    sqlite.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  } catch (error) {
    sqlite.close();
    throw error;
  }
  const db = drizzle(sqlite);
  const store = {
    close: () => sqlite.close(),
    register(probe: RepositoryProbe): Registration {
      return sqlite
        .transaction(() => {
          const now = Date.now();
          const repo = db
            .insert(repositories)
            .values({
              id: randomUUID(),
              identity: probe.commonIdentity,
              commonDir: probe.commonDir,
              objectFormat: probe.objectFormat,
              createdAt: now,
              lastSeenAt: now,
            })
            .onConflictDoUpdate({
              target: repositories.identity,
              set: { commonDir: probe.commonDir, lastSeenAt: now },
            })
            .returning({
              id: repositories.id,
              commonDir: repositories.commonDir,
              objectFormat: repositories.objectFormat,
            })
            .get();
          if (!probe.worktree) return { repository: repo, worktree: null };
          const tree = db
            .insert(worktrees)
            .values({
              id: randomUUID(),
              identity: probe.worktree.gitDirIdentity,
              repositoryId: repo.id,
              root: probe.worktree.root,
              lastSeenAt: now,
            })
            .onConflictDoUpdate({
              target: [worktrees.repositoryId, worktrees.identity],
              set: {
                root: probe.worktree.root,
                lastSeenAt: now,
              },
            })
            .returning({ id: worktrees.id, root: worktrees.root })
            .get();
          return { repository: repo, worktree: tree };
        })
        .immediate();
    },
    getRepository(id: string) {
      return db
        .select()
        .from(repositories)
        .where(eq(repositories.id, id))
        .get();
    },
    getWorktree(id: string) {
      return db.select().from(worktrees).where(eq(worktrees.id, id)).get();
    },
    saveTarget(changes: ChangeSet, worktreeId?: string) {
      const bytes = canonicalBytes(changes);
      if (bytes.byteLength > maxBlob) throw new Error("diff_limit");
      const fingerprint = this.putArtifact(bytes, "application/vnd.rift.changes+json");
      const tree = worktreeId ?? (changes.schemaVersion === 2 ? changes.worktreeId : null);
      const stmt = sqlite.query<
        { id: string },
        [string, string, string, number, string | null]
      >(
        `INSERT INTO targets VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repositoryId, fingerprint) DO UPDATE SET fingerprint=excluded.fingerprint,
           worktreeId=COALESCE(excluded.worktreeId, targets.worktreeId) RETURNING id`,
      );
      const row = stmt.get(
        randomUUID(),
        changes.repositoryId,
        fingerprint,
        Date.now(),
        tree ?? null,
      );
      if (!row) throw new Error("Could not save frozen target.");
      return { id: row.id, fingerprint, changes };
    },
    getTarget(id: string) {
      const row = sqlite
        .query<{ fingerprint: string }, [string]>(
          "SELECT fingerprint FROM targets WHERE id=?",
        )
        .get(id);
      if (!row) return null;
      const artifact = this.readArtifact(row.fingerprint);
      if (!artifact.available)
        throw new Error("evidence_unavailable");
      return {
        id,
        fingerprint: row.fingerprint,
        changes: changeSetSchema.parse(
          JSON.parse(artifact.bytes.toString("utf8")),
        ),
      };
    },
    putArtifact(bytes: Uint8Array, mediaType: string) {
      if (bytes.byteLength > maxBlob)
        throw new Error("Artifact exceeds storage limit.");
      const digest = sha256(bytes);
      const destination = join(objectDir, digest);
      const temporary = join(objectDir, `stage-${randomUUID()}`);
      const fd = openSync(temporary, "wx", 0o600);
      try {
        try {
          writeFileSync(fd, bytes);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        verifiedBytes(temporary, digest, bytes.byteLength);
        try {
          linkSync(temporary, destination);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          verifiedBytes(destination, digest, bytes.byteLength);
        }
        const dir = openSync(objectDir, constants.O_RDONLY);
        try {
          fsyncSync(dir);
        } finally {
          closeSync(dir);
        }
        db.insert(artifacts)
          .values({
            digest,
            mediaType,
            storageVersion: 1,
            byteLength: bytes.byteLength,
            createdAt: Date.now(),
          })
          .onConflictDoNothing()
          .run();
        return digest;
      } finally {
        rmSync(temporary, { force: true });
      }
    },
    readArtifact(digest: string) {
      if (!/^[a-f0-9]{64}$/.test(digest))
        throw new Error("Invalid artifact digest.");
      const record = db
        .select()
        .from(artifacts)
        .where(eq(artifacts.digest, digest))
        .get();
      if (!record) return { available: false, reason: "unknown" } as const;
      try {
        return {
          available: true,
          bytes: verifiedBytes(
            join(objectDir, digest),
            digest,
            record.byteLength,
          ),
        } as const;
      } catch (error) {
        return {
          available: false,
          reason:
            (error as NodeJS.ErrnoException).code === "ENOENT"
              ? "missing"
              : "integrity",
        } as const;
      }
    },
  };
  return {
    ...store,
    reviews: offlineReviews(sqlite, id => store.getTarget(id)),
    sessions: sessionStore(sqlite),
    scores: scoreStore(sqlite),
    /**
     * Where `.rift` lives for one review: the checkout its target was captured in. Falling back to
     * the most recently seen checkout would let one branch's gates decide another branch's review,
     * so that only applies to a target captured before the checkout was recorded.
     */
    checkoutRootOfRun(runId: string) {
      const row = sqlite.query<{ repositoryId: string; root: string | null; commonDir: string }, [string]>(`
        SELECT t.repositoryId, w.root, p.commonDir
        FROM review_runs r JOIN targets t ON t.id=r.targetId JOIN repositories p ON p.id=t.repositoryId
        LEFT JOIN worktrees w ON w.id=t.worktreeId WHERE r.id=?`).get(runId);
      if (!row) return null;
      if (row.root) return { repositoryId: row.repositoryId, root: row.root, exact: true };
      const fallback = sqlite.query<{ root: string }, [string]>(
        "SELECT root FROM worktrees WHERE repositoryId=? ORDER BY lastSeenAt DESC,rowid DESC LIMIT 1").get(row.repositoryId);
      return { repositoryId: row.repositoryId, root: fallback?.root ?? row.commonDir, exact: false };
    },
  };
}
