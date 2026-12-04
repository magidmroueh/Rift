import type { Database } from "bun:sqlite";
import type { EvalDefinition, EvalResult, Movement } from "@rift/contracts";
import { movementOf } from "@rift/evals";

export const scoresMigration = `
CREATE TABLE review_scores (
  runId TEXT NOT NULL REFERENCES review_runs(id), name TEXT NOT NULL,
  score INTEGER NOT NULL CHECK(score BETWEEN 0 AND 100), rationale TEXT NOT NULL,
  digest TEXT NOT NULL, weight INTEGER NOT NULL, scoredAt INTEGER NOT NULL,
  rescored INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(runId,name)
) STRICT;
CREATE INDEX review_score_name ON review_scores(name);`;

type Row = { name: string; score: number; rationale: string; digest: string; scoredAt: number; rescored: number };
type Point = { runId: string; name: string; score: number; at: number };
const window = 6;

export function scoreStore(db: Database) {
  const current = db.query<Row, [string]>(
    "SELECT name,score,rationale,digest,scoredAt,rescored FROM review_scores WHERE runId=?");
  const upsert = db.query(`INSERT INTO review_scores VALUES(?,?,?,?,?,?,?,0)
    ON CONFLICT(runId,name) DO UPDATE SET score=excluded.score,rationale=excluded.rationale,
      digest=excluded.digest,weight=excluded.weight,scoredAt=excluded.scoredAt,rescored=1`);
  /** The series spans earlier ready runs of the same repository and comparison kind, oldest first. */
  const history = db.query<Point, [string, string, number, number]>(`
    SELECT s.runId,s.name,s.score,r.createdAt AS at
    FROM review_scores s JOIN review_runs r ON r.id=s.runId JOIN targets t ON t.id=r.targetId
    WHERE t.repositoryId=? AND r.mode=? AND r.createdAt<=? AND r.rowid<>?
    ORDER BY r.createdAt DESC,r.rowid DESC`);
  const runInfo = db.query<{ repositoryId: string; mode: string | null; createdAt: number; rowid: number }, [string]>(`
    SELECT t.repositoryId,r.mode,r.createdAt,r.rowid FROM review_runs r JOIN targets t ON t.id=r.targetId WHERE r.id=?`);

  return {
    submit(runId: string, entries: { name: string; score: number; rationale: string }[], definitions: EvalDefinition[]) {
      return db.transaction(() => {
        const byName = new Map(definitions.map((definition) => [definition.name, definition]));
        for (const entry of entries) {
          if (!byName.has(entry.name)) return { status: 404, code: "unknown_eval", eval: entry.name } as const;
        }
        const now = Date.now();
        for (const entry of entries) {
          const definition = byName.get(entry.name)!;
          upsert.run(runId, entry.name, entry.score, entry.rationale, definition.digest, definition.weight, now);
        }
        return { status: 200, accepted: entries.length } as const;
      }).immediate();
    },

    /** Merges the definitions with this run's scores and the series behind them. */
    results(runId: string, definitions: EvalDefinition[]): EvalResult[] {
      const info = runInfo.get(runId);
      const scored = new Map(current.all(runId).map((row) => [row.name, row]));
      const earlier = new Map<string, Point[]>();
      if (info?.mode) {
        const seen = new Set<string>();
        for (const point of history.all(info.repositoryId, info.mode, info.createdAt, info.rowid)) {
          const key = `${point.name}:${point.runId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const list = earlier.get(point.name) ?? [];
          if (list.length < window - 1) list.push(point);
          earlier.set(point.name, list);
        }
      }
      return definitions.map((definition) => {
        const row = scored.get(definition.name);
        const past = (earlier.get(definition.name) ?? []).slice().reverse();
        const series = [
          ...past.map((point) => ({ runId: point.runId, score: point.score, at: point.at })),
          ...(row ? [{ runId, score: row.score, at: row.scoredAt }] : []),
        ];
        const movement: Movement = row ? movementOf(series.map((point) => point.score)) : "first";
        return {
          name: definition.name,
          description: definition.description,
          weight: definition.weight,
          score: row?.score ?? null,
          rationale: row?.rationale ?? null,
          scoredAt: row?.scoredAt ?? null,
          rescored: row ? row.rescored === 1 : false,
          outOfDate: row ? row.digest !== definition.digest : false,
          movement,
          series,
          missing: !row,
        };
      });
    },
  };
}
