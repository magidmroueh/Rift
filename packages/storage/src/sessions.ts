import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import {
  canonicalBytes, type SessionAdapter, type SessionRecord, sessionRecordSchema,
} from "@rift/contracts";

export const sessionsMigration = `
CREATE TABLE session_sources (
  id TEXT PRIMARY KEY, repositoryId TEXT NOT NULL REFERENCES repositories(id), path TEXT NOT NULL,
  adapter TEXT NOT NULL CHECK(adapter IN ('rift-v1','claude-code')), approvedAt INTEGER NOT NULL,
  lastImportedAt INTEGER, UNIQUE(repositoryId,path)
) STRICT;
CREATE TABLE session_edits (
  id TEXT PRIMARY KEY, sourceId TEXT NOT NULL REFERENCES session_sources(id) ON DELETE CASCADE,
  sessionKey TEXT NOT NULL, pathKey TEXT NOT NULL, occurredAt INTEGER NOT NULL,
  UNIQUE(sourceId,sessionKey,pathKey,occurredAt)
) STRICT;
CREATE TABLE session_edit_lines (
  editId TEXT NOT NULL REFERENCES session_edits(id) ON DELETE CASCADE, digest TEXT NOT NULL,
  PRIMARY KEY(editId,digest)
) STRICT;
CREATE INDEX session_edit_path ON session_edits(sourceId,pathKey);
CREATE TABLE attribution_overrides (
  repositoryId TEXT NOT NULL REFERENCES repositories(id), identity TEXT NOT NULL,
  attribution TEXT NOT NULL CHECK(attribution IN ('agent','manual','mixed')), note TEXT,
  updatedAt INTEGER NOT NULL, PRIMARY KEY(repositoryId,identity)
) STRICT;
ALTER TABLE review_claims ADD COLUMN attribution TEXT;
ALTER TABLE review_claims ADD COLUMN attributionSessions TEXT;`;

// Paths holding credentials never enter the session index, even as digests.
const sensitivePath =
  /(?:^|\/)(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|\.git-credentials$|\.ssh(?:\/|$)|\.aws(?:\/|$)|[^/]*\.(?:pem|key|pfx|p12)$)/i;
const maxSourceBytes = 64 * 1024 * 1024;

export const lineDigest = (line: string) =>
  createHash("sha256").update(canonicalBytes({ version: 1, line: line.replace(/\r$/, "") })).digest("hex");
/** The frozen target keys paths by their raw Git bytes, so session paths use the same encoding. */
export const pathKey = (path: string) => Buffer.from(path, "utf8").toString("base64");

function relativePath(path: string, root: string) {
  if (!isAbsolute(path)) return path.replace(/^\.\//, "");
  const inside = relative(root, path);
  return inside.startsWith("..") ? null : inside;
}

type Parsed = { records: SessionRecord[]; skipped: number; diagnostics: string[] };

function claudeCodeRecords(entry: unknown, note: (reason: string) => void) {
  const row = entry as {
    sessionId?: unknown; timestamp?: unknown; message?: { content?: unknown };
  };
  const content = Array.isArray(row.message?.content) ? row.message.content : [];
  const session = typeof row.sessionId === "string" ? row.sessionId : null;
  const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;
  const records: { session: string; at: number; path: string; added: string[] }[] = [];
  for (const part of content as { type?: unknown; name?: unknown; input?: unknown }[]) {
    if (part?.type !== "tool_use") continue;
    const name = part.name;
    if (name !== "Edit" && name !== "Write" && name !== "MultiEdit") continue;
    const input = (part.input ?? {}) as { file_path?: unknown; content?: unknown; new_string?: unknown; edits?: unknown };
    const path = typeof input.file_path === "string" ? input.file_path : null;
    if (!session || !path || !Number.isFinite(at)) {
      note("incomplete tool_use entry");
      continue;
    }
    const texts: string[] = [];
    if (name === "Write" && typeof input.content === "string") texts.push(input.content);
    if (name === "Edit" && typeof input.new_string === "string") texts.push(input.new_string);
    if (name === "MultiEdit" && Array.isArray(input.edits)) {
      for (const edit of input.edits as { new_string?: unknown }[]) {
        if (typeof edit?.new_string === "string") texts.push(edit.new_string);
      }
    }
    const added = texts.join("\n").split("\n").filter((line) => line.length > 0);
    if (!added.length) {
      note("tool_use entry contributed no added lines");
      continue;
    }
    records.push({ session, at, path, added });
  }
  return records;
}

/** Reads a sanitized JSONL source. Unrecognized lines are counted, never fatal. */
export function parseSource(text: string, adapter: SessionAdapter, root: string): Parsed {
  const records: SessionRecord[] = [];
  const diagnostics: string[] = [];
  let skipped = 0;
  const note = (reason: string) => {
    skipped++;
    if (diagnostics.length < 20 && !diagnostics.includes(reason)) diagnostics.push(reason);
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      note("line is not JSON");
      continue;
    }
    const candidates = adapter === "claude-code" ? claudeCodeRecords(entry, note) : [entry];
    for (const candidate of candidates) {
      const parsed = sessionRecordSchema.safeParse(candidate);
      if (!parsed.success) {
        note("record does not match the session record shape");
        continue;
      }
      const path = relativePath(parsed.data.path, root);
      if (path === null) {
        note("path lies outside the checkout");
        continue;
      }
      if (sensitivePath.test(path)) {
        note("path holds credentials and was skipped");
        continue;
      }
      records.push({ ...parsed.data, path });
    }
  }
  return { records, skipped, diagnostics };
}

export function sessionStore(db: Database) {
  const counts = db.query<{ sessions: number; edits: number; lines: number }, [string]>(`
    SELECT count(DISTINCT e.sessionKey) AS sessions, count(DISTINCT e.id) AS edits, count(l.digest) AS lines
    FROM session_edits e LEFT JOIN session_edit_lines l ON l.editId=e.id WHERE e.sourceId=?`);
  const source = db.query<
    { id: string; path: string; adapter: SessionAdapter; approvedAt: number; lastImportedAt: number | null },
    [string]
  >("SELECT id,path,adapter,approvedAt,lastImportedAt FROM session_sources WHERE id=?");
  const describe = (id: string) => {
    const row = source.get(id);
    return row && { ...row, ...counts.get(id)! };
  };
  return {
    sources(repositoryId: string) {
      const rows = db.query<{ id: string }, [string]>(
        "SELECT id FROM session_sources WHERE repositoryId=? ORDER BY approvedAt,rowid").all(repositoryId);
      return { sources: rows.map((row) => describe(row.id)!) };
    },
    forget(repositoryId: string, id: string) {
      return db.query("DELETE FROM session_sources WHERE repositoryId=? AND id=? RETURNING id").get(repositoryId, id) !== null;
    },
    /** Approves the path for the repository and replaces its retained edits with the file's current contents. */
    importSource(repositoryId: string, path: string, adapter: SessionAdapter, text: string, root: string) {
      if (Buffer.byteLength(text) > maxSourceBytes) throw new Error("source_limit");
      const parsed = parseSource(text, adapter, root);
      return db.transaction(() => {
        if (!db.query("SELECT 1 FROM repositories WHERE id=?").get(repositoryId)) return null;
        const existing = db.query<{ id: string }, [string, string]>(
          "SELECT id FROM session_sources WHERE repositoryId=? AND path=?").get(repositoryId, path);
        const id = existing?.id ?? randomUUID();
        const now = Date.now();
        if (existing) db.query("DELETE FROM session_edits WHERE sourceId=?").run(id);
        else db.query("INSERT INTO session_sources VALUES(?,?,?,?,?,NULL)").run(id, repositoryId, path, adapter, now);
        db.query("UPDATE session_sources SET adapter=?,lastImportedAt=? WHERE id=?").run(adapter, now, id);
        const edit = db.query("INSERT INTO session_edits VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id");
        const addLine = db.query("INSERT INTO session_edit_lines VALUES(?,?) ON CONFLICT DO NOTHING");
        let imported = 0;
        for (const record of parsed.records) {
          const key = pathKey(record.path);
          const row = edit.get(randomUUID(), id, record.session, key, record.at) as { id: string } | null;
          const editId = row?.id ?? db.query<{ id: string }, [string, string, string, number]>(
            "SELECT id FROM session_edits WHERE sourceId=? AND sessionKey=? AND pathKey=? AND occurredAt=?")
            .get(id, record.session, key, record.at)!.id;
          for (const line of record.added) addLine.run(editId, lineDigest(line));
          imported++;
        }
        return { source: describe(id)!, imported, skipped: parsed.skipped, diagnostics: parsed.diagnostics };
      }).immediate();
    },
  };
}

/** Computes an attribution for one observation from the retained session index. */
export function attributionFor(db: Database, repositoryId: string, key: string | null, added: string[]) {
  const enabled = db.query("SELECT 1 FROM session_sources WHERE repositoryId=? LIMIT 1").get(repositoryId);
  if (!enabled || !key || !added.length) return { attribution: "unknown" as const, sessions: [] };
  const rows = db.query<{ digest: string; sessionKey: string }, [string, string]>(`
    SELECT l.digest,e.sessionKey FROM session_edit_lines l
    JOIN session_edits e ON e.id=l.editId JOIN session_sources s ON s.id=e.sourceId
    WHERE s.repositoryId=? AND e.pathKey=?`).all(repositoryId, key);
  const bySession = new Map<string, Set<string>>();
  for (const row of rows) {
    const digests = bySession.get(row.sessionKey) ?? new Set();
    digests.add(row.digest);
    bySession.set(row.sessionKey, digests);
  }
  const wanted = added.map(lineDigest);
  const seen = new Set(rows.map((row) => row.digest));
  const matched = wanted.filter((digest) => seen.has(digest)).length;
  const sessions = [...bySession]
    .filter(([, digests]) => wanted.some((digest) => digests.has(digest)))
    .map(([session]) => session)
    .sort();
  if (!matched) return { attribution: "manual" as const, sessions: [] };
  return { attribution: matched === wanted.length ? ("agent" as const) : ("mixed" as const), sessions };
}
