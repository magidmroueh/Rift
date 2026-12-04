import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { DraftEdit, FrozenComparison } from "@rift/contracts";

export const reviewsMigration = `
CREATE TABLE review_runs (
  id TEXT PRIMARY KEY, targetId TEXT NOT NULL REFERENCES targets(id), pipeline TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','ready','failed')), createdAt INTEGER NOT NULL,
  UNIQUE(targetId,pipeline)
) STRICT;
CREATE TABLE review_claims (
  id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES review_runs(id), fileIndex INTEGER NOT NULL,
  hunkIndex INTEGER, statement TEXT NOT NULL, UNIQUE(runId,id)
) STRICT;
CREATE INDEX review_claim_order ON review_claims(runId,fileIndex,hunkIndex);
CREATE TABLE review_drafts (
  runId TEXT PRIMARY KEY REFERENCES review_runs(id), revision INTEGER NOT NULL,
  body TEXT NOT NULL, citationId TEXT, FOREIGN KEY(runId,citationId) REFERENCES review_claims(runId,id)
) STRICT;`;

type Run = { id: string; targetId: string; state: "queued" | "ready" | "failed" };
type Draft = { body: string; revision: number; citationId: string | null };
type TargetRow = { targetId: string; repositoryId: string; repository: string; createdAt: number; runId: string | null };
type Claim = { id: string; statement: string; fileIndex: number; hunkIndex: number | null };
type File = FrozenComparison["changes"]["files"][number];
function describe(file: File, hunk: File["hunks"][number] | null) {
  return { path: (file.newPath ?? file.oldPath)?.display, oldMode: file.oldMode, newMode: file.newMode,
    omission: file.omission, hunk };
}
const pipeline = "offline-v1";
const verbs: Record<string, string> = {
  A: "Added", D: "Deleted", R: "Renamed", C: "Copied", T: "Changed file type", M: "Modified",
};

export function offlineReviews(db: Database, load: (id: string) => FrozenComparison | null) {
  const lookup = db.query<Run, [string]>("SELECT id,targetId,state FROM review_runs WHERE id=?");
  const draft = db.query<Draft, [string]>("SELECT body,revision,citationId FROM review_drafts WHERE runId=?");
  const citation = db.query<{fileIndex: number; hunkIndex: number | null; targetId: string}, [string,string]>(
    "SELECT fileIndex,hunkIndex,targetId FROM review_claims c JOIN review_runs r ON r.id=c.runId WHERE c.runId=? AND c.id=?");
  function enqueue(targetId: string) {
    return db.transaction(() => {
      if (!db.query("SELECT 1 FROM targets WHERE id=?").get(targetId)) return null;
      return db.query<Run, [string,string,string,number]>(`
        INSERT INTO review_runs VALUES(?,?,?,'queued',?)
        ON CONFLICT(targetId,pipeline) DO UPDATE SET state=CASE WHEN state='failed' THEN 'queued' ELSE state END
        RETURNING id,targetId,state`).get(randomUUID(), targetId, pipeline, Date.now());
    }).immediate();
  }
  function processNext() {
    return db.transaction(() => {
      const run = db.query<Run, []>("SELECT id,targetId,state FROM review_runs WHERE state='queued' ORDER BY createdAt,id LIMIT 1").get();
      if (!run) return false;
      let target;
      try { target = load(run.targetId); }
      catch (error) {
        if (!(error instanceof Error && error.message === "evidence_unavailable")) throw error;
      }
      if (!target) {
        db.query("UPDATE review_runs SET state='failed' WHERE id=?").run(run.id);
        return true;
      }
      const insert = db.query("INSERT INTO review_claims VALUES(?,?,?,?,?)");
      target.changes.files.forEach((file, index) => {
        const name = (file.newPath ?? file.oldPath)?.display ?? "(unknown path)";
        const label = (verbs[file.status[0]!] ?? "Changed") + " " + name;
        if (!file.hunks.length) insert.run(randomUUID(), run.id, index, null, label);
        file.hunks.forEach((hunk, pos) => {
          const start = hunk.newCount ? hunk.newStart : hunk.oldStart;
          const count = hunk.newCount || hunk.oldCount;
          const range = count > 1 ? `lines ${start}–${start + count - 1}` : `line ${start}`;
          insert.run(randomUUID(), run.id, index, pos, `${label} · ${range}`);
        });
      });
      db.query("UPDATE review_runs SET state='ready' WHERE id=?").run(run.id);
      return true;
    }).immediate();
  }
  return {
    enqueue, processNext,
    targets(before?: string, repositoryId?: string) {
      // The cursor identifies a row in the same creation-time and ID order as the query.
      if (before && !db.query("SELECT 1 FROM targets WHERE id=?").get(before)) return null;
      const rows = db.query<TargetRow, [string,string|null,string|null,string|null,string|null]>(`
        SELECT t.id AS targetId,t.repositoryId,t.createdAt,p.commonDir AS repository,r.id AS runId
        FROM targets t JOIN repositories p ON p.id=t.repositoryId
        LEFT JOIN review_runs r ON r.targetId=t.id AND r.pipeline=?
        WHERE (? IS NULL OR t.repositoryId=?)
          AND (? IS NULL OR (t.createdAt,t.id)<(SELECT createdAt,id FROM targets WHERE id=?))
        ORDER BY t.createdAt DESC,t.id DESC LIMIT 13`)
        .all(pipeline,repositoryId ?? null,repositoryId ?? null,before ?? null,before ?? null);
      const page = rows.slice(0,12).map(row => {
        try { return { ...row, mode: load(row.targetId)?.changes.mode ?? "unavailable" }; }
        catch { return { ...row, mode: "unavailable" }; }
      });
      return { targets: page, next: rows.length > page.length ? page.at(-1)!.targetId : null };
    },
    get(id: string) {
      const run = lookup.get(id);
      if (!run) return null;
      const claims = db.query<{id:string;statement:string},[string]>(
        "SELECT id,statement FROM review_claims WHERE runId=? ORDER BY fileIndex,hunkIndex").all(id);
      return { ...run, claims, draft: draft.get(id) };
    },
    evidence(runId: string, id: string) {
      const reference = citation.get(runId,id);
      if (!reference) return null;
      const file = load(reference.targetId)?.changes.files[reference.fileIndex];
      if (!file) throw new Error("evidence_unavailable");
      const hunk = reference.hunkIndex === null ? null : file.hunks[reference.hunkIndex];
      if (hunk === undefined) throw new Error("evidence_unavailable");
      return describe(file, hunk);
    },
    evidenceAll(runId: string) {
      const run = lookup.get(runId);
      if (!run) return null;
      const target = load(run.targetId);
      if (!target) throw new Error("evidence_unavailable");
      const claims = db.query<Claim,[string]>(
        "SELECT id,statement,fileIndex,hunkIndex FROM review_claims WHERE runId=? ORDER BY fileIndex,hunkIndex").all(runId);
      return claims.map(claim => {
        const file = target.changes.files[claim.fileIndex];
        const hunk = claim.hunkIndex === null ? null : file?.hunks[claim.hunkIndex];
        if (!file || hunk === undefined) throw new Error("evidence_unavailable");
        return { id: claim.id, statement: claim.statement, ...describe(file, hunk) };
      });
    },
    saveDraft(id: string, edit: DraftEdit) {
      return db.transaction(() => {
        const run = lookup.get(id);
        if (!run) return { status: 404, code: "unknown_review" } as const;
        if (edit.citationId && !citation.get(id,edit.citationId)) return { status: 404, code: "unknown_citation" } as const;
        if (run.state !== "ready") return { status: 409, code: "review_pending" } as const;
        const saved = draft.get(id);
        if (edit.expectedRevision !== (saved?.revision ?? 0)) return { status: 409, code: "revision_conflict", draft: saved } as const;
        const next = db.query<Draft,[string,number,string,string|null]>(`
          INSERT INTO review_drafts VALUES(?,?,?,?) ON CONFLICT(runId) DO UPDATE SET
          revision=excluded.revision,body=excluded.body,citationId=excluded.citationId
          RETURNING revision,body,citationId`).get(id,edit.expectedRevision+1,edit.body,edit.citationId);
        return { status: 200, draft: next } as const;
      }).immediate();
    },
  };
}
