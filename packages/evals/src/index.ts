import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalBytes, type EvalDefinition, evalDefinitionSchema, type EvalResult, type GateConfig,
  gateConfigSchema, type Movement, type Verdict,
} from "@rift/contracts";

/** Shipped when a repository defines no evals of its own. */
const defaults: { name: string; description: string; weight: number; rubric: string }[] = [
  {
    name: "correctness",
    description: "Does the change do what it sets out to do, on real inputs?",
    weight: 3,
    rubric: `Score how likely this change is to behave correctly in production.

Look for logic that is wrong on a real input: off-by-one, inverted condition, wrong variable,
a missing case, a changed signature with callers left behind, an error path that swallows a
failure or leaves a resource open, and ordering or concurrency that can lose an update.

100 means you found nothing and checked the paths that carry risk. 70 means something is
probably wrong but you cannot name the input that breaks it. Below 50 means you can name an
input that produces a wrong result. Do not lower the score for style, naming or formatting.`,
  },
  {
    name: "security",
    description: "Does the change widen the attack surface or leak anything?",
    weight: 3,
    rubric: `Score the security of this change.

Look for an authentication or authorization path that can be bypassed, input crossing a trust
boundary without validation, injection into a query, command or template, a credential or token
committed to the repository, a permission or default that became more open, and data written
somewhere it should not go.

100 means no boundary moved and nothing sensitive is exposed. Below 50 means you can describe
how an attacker reaches something they should not. An authentication bypass is never above 30.`,
  },
  {
    name: "slop",
    description: "Is this the change the task needed, or padding around it?",
    weight: 2,
    rubric: `Score how much of this change earns its place. High is good: the change is tight.

Lower the score for code that was added and never used, a speculative abstraction with one
caller, duplicated logic that already exists nearby, a comment restating the line below it,
defensive handling for a case the types rule out, a test asserting something trivially true,
and unrelated edits bundled into the same change.

100 means every hunk serves the task. 50 means a meaningful share is padding. Judge the change
as submitted; do not reward it for being small.`,
  },
];

const digestOf = (name: string, weight: number, rubric: string) =>
  createHash("sha256").update(canonicalBytes({ version: 1, name, weight, rubric: rubric.trim() })).digest("hex");

function parseDefinition(text: string, fallbackName: string) {
  const matched = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!matched) throw new Error("missing frontmatter");
  const fields = new Map<string, string>();
  for (const line of matched[1]!.split("\n")) {
    const at = line.indexOf(":");
    if (at > 0) fields.set(line.slice(0, at).trim(), line.slice(at + 1).trim().replace(/^["']|["']$/g, ""));
  }
  const declared = Number(fields.get("weight") ?? 1);
  const weight = Number.isInteger(declared) ? declared : 1;
  const name = fields.get("name") ?? fallbackName;
  const rubric = matched[2]!.trim();
  return evalDefinitionSchema.parse({
    name,
    description: fields.get("description") ?? "",
    weight,
    rubric,
    digest: digestOf(name, weight, rubric),
    source: "repository" as const,
  });
}

export const defaultDefinitions = (): EvalDefinition[] =>
  defaults.map((item) => ({ ...item, digest: digestOf(item.name, item.weight, item.rubric), source: "default" as const }));

/**
 * Reads `.rift/evals/*.md` from a checkout. A malformed definition is reported by name and
 * leaves the others usable; a repository with no definitions gets the shipped defaults.
 */
export function loadDefinitions(root: string) {
  const directory = join(root, ".rift", "evals");
  let entries: string[];
  try {
    entries = readdirSync(directory).filter((name) => name.endsWith(".md")).sort();
  } catch {
    return { definitions: defaultDefinitions(), problems: [] as string[] };
  }
  if (!entries.length) return { definitions: defaultDefinitions(), problems: [] as string[] };
  const definitions: EvalDefinition[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    try {
      const definition = parseDefinition(readFileSync(join(directory, entry), "utf8"), entry.replace(/\.md$/, ""));
      if (seen.has(definition.name)) {
        problems.push(`${entry}: duplicate eval name "${definition.name}"`);
        continue;
      }
      seen.add(definition.name);
      definitions.push(definition);
    } catch (error) {
      problems.push(`${entry}: ${error instanceof Error ? error.message.split("\n")[0] : "unreadable"}`);
    }
  }
  if (!definitions.length) return { definitions: defaultDefinitions(), problems };
  return { definitions, problems };
}

/** Reads `.rift/gates.toml`. An unreadable file keeps the shipped defaults and reports why. */
export function loadGates(root: string) {
  const path = join(root, ".rift", "gates.toml");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { gates: gateConfigSchema.parse({}), problems: [] as string[] };
  }
  try {
    const parsed = gateConfigSchema.safeParse(Bun.TOML.parse(text));
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return {
        gates: gateConfigSchema.parse({}),
        problems: [`.rift/gates.toml: ${issue.path.join(".") || "config"} ${issue.message.toLowerCase()}`],
      };
    }
    return { gates: parsed.data, problems: [] as string[] };
  } catch (error) {
    return {
      gates: gateConfigSchema.parse({}),
      problems: [`.rift/gates.toml: ${error instanceof Error ? error.message.split("\n")[0] : "unreadable"}`],
    };
  }
}

const tolerance = 2;

/**
 * Movement over the eval's own series, newest last. A score that has changed direction inside
 * the window is unsettled even when its last step was upward: it has not converged yet.
 */
export function movementOf(series: (number | null)[]): Movement {
  const scored = series.filter((value): value is number => value !== null);
  if (scored.length < 2) return "first";
  const window = scored.slice(-4);
  const steps = window
    .slice(1)
    .map((value, index) => value - window[index]!)
    .filter((step) => Math.abs(step) > tolerance);
  if (steps.some((step) => step > 0) && steps.some((step) => step < 0)) return "unsettled";
  const last = scored.at(-1)! - scored.at(-2)!;
  if (last > tolerance) return "improving";
  if (last < -tolerance) return "regressing";
  return "stable";
}

export const stabilised = (evals: EvalResult[]) =>
  evals.length > 0 &&
  evals.every((item) => item.score !== null) &&
  evals.every((item) => item.movement === "stable");

/**
 * Turns scores into one decision. Recomputed from stored scores on every read, so changing a
 * gate re-decides an existing run without rescoring it.
 */
export function decide(
  evals: EvalResult[],
  gates: GateConfig,
  context: { runFailed: boolean; problems: string[] },
): Verdict {
  const reasons: Verdict["reasons"] = [];
  const steady = stabilised(evals);
  if (context.runFailed) {
    return {
      state: "blocked", stabilised: false,
      headline: "Blocked: the retained evidence for this review is unavailable.",
      reasons: [{ code: "run_failed", eval: null, detail: "The review could not be prepared from its artifact." }],
    };
  }
  for (const problem of context.problems) {
    reasons.push({ code: "invalid_config", eval: null, detail: problem });
  }
  const known = new Set(evals.map((item) => item.name));
  for (const name of [...gates.alwaysReview, ...Object.keys(gates.perEval)]) {
    if (!known.has(name)) {
      reasons.push({ code: "unknown_eval", eval: name, detail: `A gate names "${name}", which no eval defines.` });
    }
  }
  if (reasons.some((reason) => reason.code === "unknown_eval" || reason.code === "invalid_config")) {
    return {
      state: "blocked", stabilised: steady,
      headline: "Blocked: the gate configuration cannot be applied.",
      reasons,
    };
  }
  if (!evals.length || evals.every((item) => item.score === null)) {
    return {
      state: "pending", stabilised: false,
      headline: evals.length ? "Waiting for scores." : "No evals are defined for this repository.",
      reasons: [],
    };
  }
  const unscored = evals.filter((item) => item.score === null);
  for (const item of unscored) {
    reasons.push({ code: "unscored", eval: item.name, detail: `${item.name} has no score for this run.` });
  }
  for (const item of evals) {
    if (item.score === null) continue;
    const minimum = gates.perEval[item.name] ?? gates.minimum;
    if (item.score < minimum) {
      reasons.push({ code: "below_minimum", eval: item.name, detail: `${item.name} scored ${item.score}, below ${minimum}.` });
    }
    if (item.outOfDate) {
      reasons.push({ code: "out_of_date", eval: item.name, detail: `${item.name} was scored against an older rubric.` });
    }
    if (gates.failOnRegression && item.movement === "regressing") {
      reasons.push({ code: "regressed", eval: item.name, detail: `${item.name} dropped since the previous run.` });
    }
    if (gates.alwaysReview.includes(item.name)) {
      reasons.push({ code: "always_review", eval: item.name, detail: `${item.name} always requires a human.` });
    }
  }
  if (gates.requireStable && !steady && !unscored.length) {
    const moving = evals.filter((item) => item.movement !== "stable");
    const firstRun = moving.every((item) => item.movement === "first");
    reasons.push({
      code: "not_stable", eval: null,
      detail: firstRun
        ? "This is the first scored run. Score again after the next change to confirm the result holds."
        : `Scores have not settled: ${moving.map((item) => item.name).join(", ")} still moving. Run again after the next fix.`,
    });
  }
  if (unscored.length) {
    return {
      state: "pending", stabilised: steady,
      headline: `Waiting for ${unscored.length} of ${evals.length} scores.`,
      reasons,
    };
  }
  if (!reasons.length) {
    return {
      state: "ready", stabilised: steady,
      headline: "Ready to merge: every gate cleared and the scores have settled.",
      reasons,
    };
  }
  const order = { below_minimum: 0, always_review: 1, regressed: 2, out_of_date: 3, not_stable: 4 } as Record<string, number>;
  reasons.sort((a, b) => (order[a.code] ?? 9) - (order[b.code] ?? 9));
  return {
    state: "human_required", stabilised: steady,
    headline: `A human is required: ${reasons[0]!.detail}`,
    reasons,
  };
}
