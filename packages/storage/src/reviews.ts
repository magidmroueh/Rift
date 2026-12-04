import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  type Attribution, type AttributionOverride, canonicalBytes, type DraftEdit, type FindingInput,
  type FindingStatus, type FrozenComparison,
} from "@rift/contracts";
import { attributionFor } from "./sessions";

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

export const findingsMigration = `
CREATE TABLE review_findings (
  id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES review_runs(id), fingerprint TEXT NOT NULL,
  author TEXT NOT NULL, severity TEXT NOT NULL CHECK(severity IN ('high','medium','low','note')),
  statement TEXT NOT NULL, suggestion TEXT,
  status TEXT NOT NULL CHECK(status IN ('open','resolved','dismissed')),
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, UNIQUE(runId,fingerprint)
) STRICT;
CREATE TABLE review_finding_citations (
  findingId TEXT NOT NULL REFERENCES review_findings(id), runId TEXT NOT NULL, claimId TEXT NOT NULL,
  position INTEGER NOT NULL, PRIMARY KEY(findingId,claimId),
  FOREIGN KEY(runId,claimId) REFERENCES review_claims(runId,id)
) STRICT;`;

// Soft references: a previous run or finding is never deleted, and the columns stay droppable for upgrades.
export const deltaMigration = `
ALTER TABLE review_runs ADD COLUMN mode TEXT;
ALTER TABLE review_runs ADD COLUMN previousRunId TEXT;
ALTER TABLE review_claims ADD COLUMN identity TEXT;
ALTER TABLE review_claims ADD COLUMN change TEXT CHECK(change IN ('new','unchanged'));
ALTER TABLE review_findings ADD COLUMN carriedFrom TEXT;`;

type Run = { id: string; targetId: string; state: "queued" | "ready" | "failed"; createdAt: number; previousRunId: string | null };
type Change = "new" | "unchanged";
type IdentityRow = { id: string; identity: string | null; statement: string };
type FindingRow = {
  id: string; author: string; severity: FindingInput["severity"]; statement: string; suggestion: string | null;
  status: FindingStatus; createdAt: number; updatedAt: number; carriedFrom: string | null;
};
const sha256 = (value: unknown) => createHash("sha256").update(canonicalBytes(value)).digest("hex");
/** Hunk identity ignores the @@ header, so a renumbered but otherwise identical hunk stays the same observation. */
function observationIdentity(file: File, hunk: File["hunks"][number] | null) {
  const path = (file.newPath ?? file.oldPath)?.key ?? null;
  return sha256(hunk
    ? { path, kind: "hunk", content: hunk.text.replace(/^@@[^\n]*\n?/, "") }
    : { path, kind: "file", status: file.status, oldMode: file.oldMode, newMode: file.newMode, omission: file.omission });
}
type Draft = { body: string; revision: number; citationId: string | null };
type TargetRow = { targetId: string; repositoryId: string; repository: string; createdAt: number; runId: string | null };
type Claim = {
  id: string; statement: string; fileIndex: number; hunkIndex: number | null; change: Change | null;
  attribution: Attribution | null; attributionSessions: string | null;
};
type ClaimState = Omit<Claim, "fileIndex" | "hunkIndex"> & { identity: string | null };
/** Added lines carry the evidence a session edit can be matched against; context and deletions cannot. */
const addedLines = (hunk: File["hunks"][number] | null) =>
  hunk
    ? hunk.text.split("\n")
        .filter(line => line.startsWith("+") && !line.startsWith("+++"))
        .map(line => line.slice(1))
        .filter(line => line.trim().length > 0)
    : [];
type File = FrozenComparison["changes"]["files"][number];
function describe(file: File, hunk: File["hunks"][number] | null) {
  return { path: (file.newPath ?? file.oldPath)?.display, oldMode: file.oldMode, newMode: file.newMode,
    omission: hunk?.omission ?? file.omission, hunk };
}
const pipeline = "offline-v1";
const verbs: Record<string, string> = {
  A: "Added", D: "Deleted", R: "Renamed", C: "Copied", T: "Changed file type", M: "Modified",
};

export function offlineReviews(db: Database, load: (id: string) => FrozenComparison | null) {
  const lookup = db.query<Run, [string]>("SELECT id,targetId,state,createdAt,previousRunId FROM review_runs WHERE id=?");
  const identities = db.query<IdentityRow, [string]>("SELECT id,identity,statement FROM review_claims WHERE runId=? ORDER BY fileIndex,hunkIndex");
  const repositoryOf = db.query<{ repositoryId: string }, [string]>(
    "SELECT t.repositoryId FROM review_runs r JOIN targets t ON t.id=r.targetId WHERE r.id=?");
  const overrides = db.query<{ identity: string; attribution: Attribution; note: string | null }, [string]>(
    "SELECT identity,attribution,note FROM attribution_overrides WHERE repositoryId=?");
  /** A stored override wins over the computed attribution and follows the observation identity across reviews. */
  function attributionOf(claim: Pick<ClaimState, "attribution" | "attributionSessions" | "identity">,
    byIdentity: Map<string, { attribution: Attribution; note: string | null }>) {
    const override = claim.identity ? byIdentity.get(claim.identity) : undefined;
    if (override) return { ...override, source: "override" as const, sessions: [] };
    return {
      attribution: claim.attribution ?? ("unknown" as const),
      source: "computed" as const,
      sessions: claim.attributionSessions ? (JSON.parse(claim.attributionSessions) as string[]) : [],
      note: null,
    };
  }
  const draft = db.query<Draft, [string]>("SELECT body,revision,citationId FROM review_drafts WHERE runId=?");
  const citation = db.query<{fileIndex: number; hunkIndex: number | null; targetId: string}, [string,string]>(
    "SELECT fileIndex,hunkIndex,targetId FROM review_claims c JOIN review_runs r ON r.id=c.runId WHERE c.runId=? AND c.id=?");
  const findingRows = db.query<FindingRow, [string]>(
    "SELECT id,author,severity,statement,suggestion,status,createdAt,updatedAt,carriedFrom FROM review_findings WHERE runId=? ORDER BY createdAt,rowid");
  const citationRows = db.query<{ findingId: string; claimId: string }, [string]>(
    "SELECT c.findingId,c.claimId FROM review_finding_citations c JOIN review_findings f ON f.id=c.findingId WHERE f.runId=? ORDER BY c.findingId,c.position");
  function findings(runId: string) {
    const cited = new Map<string, string[]>();
    for (const row of citationRows.all(runId)) {
      const list = cited.get(row.findingId) ?? [];
      list.push(row.claimId);
      cited.set(row.findingId, list);
    }
    return findingRows.all(runId).map(row => ({ ...row, citations: cited.get(row.id) ?? [] }));
  }
  const insertFinding = db.query(`INSERT INTO review_findings(id,runId,fingerprint,author,severity,statement,suggestion,status,createdAt,updatedAt,carriedFrom)
    VALUES(?,?,?,?,?,?,?,'open',?,?,?) ON CONFLICT(runId,fingerprint) DO NOTHING`);
  const insertCitation = db.query("INSERT INTO review_finding_citations VALUES(?,?,?,?)");
  const byFingerprint = db.query<{ id: string }, [string, string]>("SELECT id FROM review_findings WHERE runId=? AND fingerprint=?");
  /** Identical statements from a retried reviewer collapse onto the first record and keep its status. */
  function writeFinding(runId: string, author: string, item: FindingInput, now: number, carriedFrom: string | null) {
    const citations = [...new Set(item.citations)];
    const fingerprint = sha256({ author, ...item, citations: [...citations].sort() });
    const id = randomUUID();
    const inserted = insertFinding.run(id, runId, fingerprint, author, item.severity, item.statement, item.suggestion, now, now, carriedFrom).changes;
    if (!inserted) return { id: byFingerprint.get(runId, fingerprint)!.id, created: false };
    citations.forEach((claim, position) => insertCitation.run(id, runId, claim, position));
    return { id, created: true };
  }
  function delta(run: Run) {
    if (!run.previousRunId) return null;
    const previous = lookup.get(run.previousRunId);
    if (!previous) return null;
    const current = identities.all(run.id);
    const present = new Set(current.map(claim => claim.identity));
    const changes = db.query<{ change: Change | null; n: number }, [string]>(
      "SELECT change,count(*) AS n FROM review_claims WHERE runId=? GROUP BY change").all(run.id);
    const count = (change: Change) => changes.find(row => row.change === change)?.n ?? 0;
    const carried = new Set(findings(run.id).map(finding => finding.carriedFrom).filter((id): id is string => id !== null));
    return {
      previousRunId: previous.id,
      previousCreatedAt: previous.createdAt,
      unchanged: count("unchanged"),
      new: count("new"),
      gone: identities.all(previous.id).filter(claim => !present.has(claim.identity)).map(({ id, statement }) => ({ id, statement })),
      carried: carried.size,
      stale: findings(previous.id).filter(finding => finding.status === "open" && !carried.has(finding.id)),
    };
  }
  function enqueue(targetId: string) {
    return db.transaction(() => {
      if (!db.query("SELECT 1 FROM targets WHERE id=?").get(targetId)) return null;
      return db.query<Pick<Run, "id" | "targetId" | "state">, [string,string,string,number]>(`
        INSERT INTO review_runs(id,targetId,pipeline,state,createdAt) VALUES(?,?,?,'queued',?)
        ON CONFLICT(targetId,pipeline) DO UPDATE SET state=CASE WHEN state='failed' THEN 'queued' ELSE state END
        RETURNING id,targetId,state`).get(randomUUID(), targetId, pipeline, Date.now());
    }).immediate();
  }
  function processNext() {
    return db.transaction(() => {
      const run = db.query<Run, []>("SELECT id,targetId,state,createdAt,previousRunId FROM review_runs WHERE state='queued' ORDER BY createdAt,id LIMIT 1").get();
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
      const mode = target.changes.mode;
      // The most recent ready review of the same repository and comparison kind is the baseline for the delta.
      const previous = db.query<{ id: string }, [string, string, string]>(`
        SELECT r.id FROM review_runs r JOIN targets t ON t.id=r.targetId
        WHERE t.repositoryId=? AND r.mode=? AND r.state='ready' AND r.id<>?
        ORDER BY r.createdAt DESC,r.rowid DESC LIMIT 1`).get(target.changes.repositoryId, mode, run.id);
      const before = new Map<string, string>();
      if (previous) for (const claim of identities.all(previous.id)) if (claim.identity) before.set(claim.identity, claim.id);
      const mapped = new Map<string, string>();
      const insert = db.query(
        "INSERT INTO review_claims(id,runId,fileIndex,hunkIndex,statement,identity,change,attribution,attributionSessions) VALUES(?,?,?,?,?,?,?,?,?)");
      const observe = (file: File, index: number, hunk: File["hunks"][number] | null, pos: number | null, statement: string) => {
        const identity = observationIdentity(file, hunk);
        const change = previous ? (before.has(identity) ? "unchanged" : "new") : null;
        const id = randomUUID();
        const credit = attributionFor(db, target.changes.repositoryId, (file.newPath ?? file.oldPath)?.key ?? null, addedLines(hunk));
        insert.run(id, run.id, index, pos, statement, identity, change, credit.attribution,
          credit.sessions.length ? JSON.stringify(credit.sessions) : null);
        const earlier = before.get(identity);
        if (earlier && !mapped.has(earlier)) mapped.set(earlier, id);
      };
      target.changes.files.forEach((file, index) => {
        const name = (file.newPath ?? file.oldPath)?.display ?? "(unknown path)";
        const label = (verbs[file.status[0]!] ?? "Changed") + " " + name;
        if (!file.hunks.length) observe(file, index, null, null, label);
        file.hunks.forEach((hunk, pos) => {
          const start = hunk.newCount ? hunk.newStart : hunk.oldStart;
          const count = hunk.newCount || hunk.oldCount;
          const range = count > 1 ? `lines ${start}–${start + count - 1}` : `line ${start}`;
          observe(file, index, hunk, pos, `${label} · ${range}${hunk.omission ? " · content omitted" : ""}`);
        });
      });
      if (previous) {
        // Open findings whose every cited observation is unchanged carry forward; the rest stay stale on the earlier review.
        const now = Date.now();
        for (const finding of findings(previous.id)) {
          if (finding.status !== "open") continue;
          const citations = finding.citations.map(id => mapped.get(id));
          if (citations.every((id): id is string => id !== undefined))
            writeFinding(run.id, finding.author, { ...finding, citations }, now, finding.id);
        }
      }
      db.query("UPDATE review_runs SET state='ready',mode=?,previousRunId=? WHERE id=?").run(mode, previous?.id ?? null, run.id);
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
      const rows = db.query<ClaimState,[string]>(
        "SELECT id,statement,change,identity,attribution,attributionSessions FROM review_claims WHERE runId=? ORDER BY fileIndex,hunkIndex").all(id);
      const byIdentity = new Map(overrides.all(repositoryOf.get(id)?.repositoryId ?? "")
        .map(row => [row.identity, { attribution: row.attribution, note: row.note }]));
      const claims = rows.map(({ identity: _identity, attribution: _attribution, attributionSessions: _sessions, ...claim }) =>
        ({ ...claim, attribution: attributionOf(rows.find(row => row.id === claim.id)!, byIdentity) }));
      const { createdAt: _createdAt, previousRunId: _previous, ...state } = run;
      return { ...state, claims, draft: draft.get(id), findings: findings(id), delta: delta(run) };
    },
    findings,
    setAttribution(runId: string, claimId: string, override: AttributionOverride) {
      return db.transaction(() => {
        const repository = repositoryOf.get(runId)?.repositoryId;
        if (!repository) return null;
        const claim = db.query<{ identity: string | null }, [string, string]>(
          "SELECT identity FROM review_claims WHERE runId=? AND id=?").get(runId, claimId);
        if (!claim?.identity) return null;
        db.query(`INSERT INTO attribution_overrides VALUES(?,?,?,?,?)
          ON CONFLICT(repositoryId,identity) DO UPDATE SET attribution=excluded.attribution,note=excluded.note,updatedAt=excluded.updatedAt`)
          .run(repository, claim.identity, override.attribution, override.note ?? null, Date.now());
        return { attribution: override.attribution, source: "override" as const, sessions: [], note: override.note ?? null };
      }).immediate();
    },
    addFindings(runId: string, author: string, inputs: FindingInput[]) {
      return db.transaction(() => {
        const run = lookup.get(runId);
        if (!run) return { status: 404, code: "unknown_review" } as const;
        if (run.state !== "ready") return { status: 409, code: "review_pending" } as const;
        const items = inputs.map(input => ({ ...input, citations: [...new Set(input.citations)] }));
        for (const item of items) for (const claim of item.citations)
          if (!citation.get(runId, claim)) return { status: 404, code: "unknown_citation" } as const;
        const now = Date.now();
        let created = 0;
        const ids = items.map(item => {
          const written = writeFinding(runId, author, item, now, null);
          if (written.created) created++;
          return written.id;
        });
        const all = new Map(findings(runId).map(finding => [finding.id, finding]));
        return { status: 200, created, findings: ids.map(id => all.get(id)!) } as const;
      }).immediate();
    },
    updateFinding(runId: string, findingId: string, status: FindingStatus) {
      const row = db.query<{ id: string }, [string, number, string, string]>(
        "UPDATE review_findings SET status=?,updatedAt=? WHERE runId=? AND id=? RETURNING id").get(status, Date.now(), runId, findingId);
      return row ? findings(runId).find(finding => finding.id === row.id) ?? null : null;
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
      const claims = db.query<Claim & { identity: string | null },[string]>(
        "SELECT id,statement,fileIndex,hunkIndex,change,identity,attribution,attributionSessions FROM review_claims WHERE runId=? ORDER BY fileIndex,hunkIndex").all(runId);
      const byIdentity = new Map(overrides.all(target.changes.repositoryId)
        .map(row => [row.identity, { attribution: row.attribution, note: row.note }]));
      return claims.map(claim => {
        const file = target.changes.files[claim.fileIndex];
        const hunk = claim.hunkIndex === null ? null : file?.hunks[claim.hunkIndex];
        if (!file || hunk === undefined) throw new Error("evidence_unavailable");
        return { id: claim.id, statement: claim.statement, change: claim.change,
          attribution: attributionOf(claim, byIdentity), ...describe(file, hunk) };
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
