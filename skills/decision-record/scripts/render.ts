#!/usr/bin/env bun
/**
 * Renders a decision record as a self-contained HTML page with four tabs:
 * States, the decisions you made, the decisions the agent made, and the diff.
 *
 * Runs under Bun, or under Node 22.18 and later, which strips the types natively.
 *
 *   render.ts --collect <collector.json> --decisions <decisions.json> --out <record.html>
 *
 * The collector output supplies the hunk text; the decisions file supplies the judgement.
 * Keeping them apart means the diff is never retyped by a model, so it cannot be mangled.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

type Hunk = { id: string; header: string; text: string; omitted: string | null };
type FileChange = { path: string; status: string; hunks: Hunk[]; omitted: string | null };

type Actor = "you" | "agent" | "unknown";

type Decision = {
  title: string;
  actor: Actor;
  reason: string | null;
  reasonSource: "prompt" | "agent" | "commit" | "none";
  before: string;
  after: string;
  implementation: "matches" | "diverges" | "unclear";
  note?: string | null;
  hunks?: string[];
};

type Finding = {
  priority: string;            // P1, P2, P3 ... lower number, more urgent
  title: string;
  file?: string | null;
  line?: number | null;
  what: string;                // what is wrong
  why: string;                 // what it costs, so the reader can judge the priority
  hunks?: string[];
};

type Record_ = {
  title: string;
  summary: string;
  decisions: Decision[];
  findings?: Finding[];
  unexplained?: string[];
};

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
}

const e = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const IMPL = { matches: "Code matches", diverges: "Code diverges", unclear: "Code unclear" };
const WHY = { prompt: "Asked for", agent: "Agent's reason", commit: "From the commit", none: "No reason recorded" };

/**
 * One hunk as GitHub renders it: an old and a new line number in the gutter, and the row
 * tinted by what happened to the line. Numbers come from the @@ header, counting context
 * on both sides, a removal on the old side only and an addition on the new side only.
 */
function hunkRows(hunk: Hunk) {
  // A hunk whose secrets were masked still has its code, so only a truly empty one is
  // reported as withheld.
  if (hunk.omitted && !hunk.text.trim()) {
    return `<tr class="r-omit"><td class="ln"></td><td class="ln"></td><td class="lc">Withheld: ${e(hunk.omitted)}</td></tr>`;
  }
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk.header);
  let oldNo = m ? Number(m[1]) : 0;
  let newNo = m ? Number(m[2]) : 0;
  const out: string[] = [];
  for (const line of hunk.text.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@")) {
      out.push(`<tr class="r-hdr"><td class="ln"></td><td class="ln"></td><td class="lc">${e(line)}</td></tr>`);
      continue;
    }
    const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
    const l = kind === "add" ? "" : String(oldNo++);
    const r = kind === "del" ? "" : String(newNo++);
    out.push(`<tr class="r-${kind}"><td class="ln">${l}</td><td class="ln">${r}</td><td class="lc">${e(line) || "&nbsp;"}</td></tr>`);
  }
  return out.join("");
}

/**
 * The same hunk as two columns. A run of removals is zipped against the run of additions that
 * follows it, which is what makes a rewritten line land opposite its old self; whatever is left
 * over on either side gets a blank cell across from it.
 */
function splitRows(hunk: Hunk) {
  if (hunk.omitted && !hunk.text.trim()) {
    return `<tr class="r-omit"><td class="ln"></td><td class="lc" colspan="3">Withheld: ${e(hunk.omitted)}</td></tr>`;
  }
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk.header);
  let oldNo = m ? Number(m[1]) : 0;
  let newNo = m ? Number(m[2]) : 0;
  const out: string[] = [];
  const cell = (kind: string, no: string, text: string) =>
    `<td class="ln">${no}</td><td class="lc ${kind}">${text ? e(text) : "&nbsp;"}</td>`;

  let dels: string[] = [];
  let adds: string[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
      const d = dels[i];
      const a = adds[i];
      out.push(`<tr>${
        d === undefined ? cell("blank", "", "") : cell("del", String(oldNo++), d)}${
        a === undefined ? cell("blank", "", "") : cell("add", String(newNo++), a)}</tr>`);
    }
    dels = [];
    adds = [];
  };

  for (const line of hunk.text.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@")) {
      out.push(`<tr class="r-hdr"><td class="ln"></td><td class="lc" colspan="3">${e(line)}</td></tr>`);
      continue;
    }
    if (line.startsWith("-")) { dels.push(line); continue; }
    if (line.startsWith("+")) { adds.push(line); continue; }
    flush();
    out.push(`<tr>${cell("ctx", String(oldNo++), line)}${cell("ctx", String(newNo++), line)}</tr>`);
  }
  flush();
  return out.join("");
}

function fileDiff(file: FileChange) {
  let adds = 0, dels = 0;
  for (const h of file.hunks) {
    for (const line of h.text.split("\n")) {
      if (line.startsWith("+")) adds++;
      else if (line.startsWith("-")) dels++;
    }
  }
  const withheld = `<tr class="r-omit"><td class="ln"></td><td class="ln"></td><td class="lc">Withheld: ${e(file.omitted)}</td></tr>`;
  const unified = file.omitted ? withheld : file.hunks.map(hunkRows).join("");
  const split = file.omitted ? withheld : file.hunks.map(splitRows).join("");
  return `<details class="fd" open id="f-${e(file.path.replace(/[^\w.-]/g, "_"))}">
<summary><span class="fp">${e(file.path)}</span><span class="fs">${e(file.status)}</span><span class="fc"><b class="a">+${adds}</b> <b class="d">-${dels}</b></span></summary>
<table class="diff u"><tbody>${unified}</tbody></table>
<table class="diff s"><tbody>${split}</tbody></table></details>`;
}

const ORIGIN: Record<Actor, string> = { you: "You", agent: "The agent", unknown: "Origin unknown" };

export function render(record: Record_, change: FileChange[]) {
  const where = new Map<string, { file: string; hunk: Hunk }>();
  for (const file of change) for (const hunk of file.hunks) where.set(hunk.id, { file: file.path, hunk });

  const anchorFor = (p: string) => `f-${p.replace(/[^\w.-]/g, "_")}`;

  const card = (d: Decision, i: number) => {
    const cited = (d.hunks ?? []).map((id) => where.get(id)).filter(Boolean) as { file: string; hunk: Hunk }[];
    const files = [...new Set(cited.map((c) => c.file))];
    const links = files.length
      ? `<p class="cites">${files.map((f) =>
          `<a class="cite" href="#${anchorFor(f)}" data-tab="diff">${e(f)}</a>`).join("")}</p>`
      : `<p class="cites"><span class="cite none">No hunk cited</span></p>`;
    return `<article class="decision impl-${e(d.implementation)}">
<h3><span class="num">${i}</span>${e(d.title)}</h3>
<p class="tags"><span class="who ${e(d.actor)}">${e(ORIGIN[d.actor] ?? d.actor)}</span><span class="impl">${e(IMPL[d.implementation] ?? d.implementation)}</span></p>
<p class="${d.reasonSource === "none" ? "why missing" : "why"}"><span class="label">${e(WHY[d.reasonSource] ?? d.reasonSource)}</span>${
      d.reason ? e(d.reason) : "Nothing in the session or the commit says why this was done."}</p>
${d.note ? `<p class="note">${e(d.note)}</p>` : ""}
${links}
</article>`;
  };

  // Findings are the ordinary code review that sits alongside the decisions: a decision can be
  // sound and still be implemented with a bug in it. Ordered by priority, because an unordered
  // list of problems makes the reader do the triage the reviewer was supposed to do.
  const priorityRank = (p: string) => {
    const m = /^[Pp](\d+)$/.exec(p.trim());
    return m ? Number(m[1]) : 99;
  };
  const findings = [...(record.findings ?? [])].sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority));
  const findingCards = findings.map((f, i) => {
    const rank = priorityRank(f.priority);
    const place = f.file
      ? `<a class="cite" href="#${anchorFor(f.file)}" data-tab="diff">${e(f.file)}${f.line ? `:${f.line}` : ""}</a>`
      : "";
    const cited = (f.hunks ?? []).map((id) => where.get(id)).filter(Boolean) as { file: string }[];
    const extra = [...new Set(cited.map((c) => c.file))]
      .filter((path) => path !== f.file)
      .map((path) => `<a class="cite" href="#${anchorFor(path)}" data-tab="diff">${e(path)}</a>`).join("");
    return `<article class="finding p${rank <= 4 ? rank : "x"}">
<h3><span class="pri">${e(f.priority)}</span>${e(f.title)}</h3>
<p class="what">${e(f.what)}</p>
<p class="cost"><span class="label">Why it matters</span>${e(f.why)}</p>
${place || extra ? `<p class="cites">${place}${extra}</p>` : ""}
</article>`;
  }).join("");

  const numbered = record.decisions.map((d, i) => ({ d, n: i + 1 }));
  const byYou = numbered.filter((x) => x.d.actor === "you");
  const byAgent = numbered.filter((x) => x.d.actor === "agent");
  const byUnknown = numbered.filter((x) => x.d.actor === "unknown");

  const states = numbered.map(({ d, n }) => `<article class="st impl-${e(d.implementation)}">
<h3><span class="num">${n}</span>${e(d.title)}</h3>
<p class="tags"><span class="who ${e(d.actor)}">${e(ORIGIN[d.actor] ?? d.actor)}</span><span class="impl">${e(IMPL[d.implementation] ?? d.implementation)}</span></p>
<div class="states">
  <div class="state"><span class="label">Before</span><p>${e(d.before)}</p></div>
  <div class="state after"><span class="label">After</span><p>${e(d.after)}</p></div>
</div></article>`).join("");

  const empty = (what: string) => `<p class="empty">${e(what)}</p>`;
  const list = (rows: { d: Decision; n: number }[], none: string) =>
    rows.length ? rows.map(({ d, n }) => card(d, n)).join("") : empty(none);

  const left = (record.unexplained ?? []).length
    ? `<section class="left"><h3>Not accounted for</h3><p>No decision explains these files.</p><ul>${
        (record.unexplained ?? []).map((f) => `<li><code>${e(f)}</code></li>`).join("")}</ul></section>`
    : "";

  const p1 = findings.filter((f) => priorityRank(f.priority) === 1).length;

  const tabs: [string, string, string][] = [
    ["states", "States", states || empty("No decisions were recorded.")],
    ["findings", `Findings <b>${findings.length}</b>`,
      findingCards || empty("The reviewer raised no findings against this change.")],
    ["you", `Decisions by you <b>${byYou.length}</b>`, list(byYou, "You made no decisions in this change.")],
    ["agent", `Decisions by the agent <b>${byAgent.length}</b>`, list(byAgent, "The agent made no decisions of its own here.")],
    ["diff", "Diff", change.length ? change.map(fileDiff).join("") : empty("Nothing changed.")],
  ];
  // Only when something is genuinely unattributed. Dropping those would hide the very thing
  // the record exists to surface.
  if (byUnknown.length) {
    tabs.splice(3, 0, ["unknown", `Unattributed <b>${byUnknown.length}</b>`, list(byUnknown, "")]);
  }

  // A radio group, not buttons toggling an attribute. One author rule hides every panel and
  // one shows the checked one, so nothing depends on the browser's own [hidden] rule, and a
  // keyboard moves between tabs natively. The page works with scripting switched off.
  const radios = tabs.map(([id], i) =>
    `<input type="radio" name="rift-tab" id="tab-${id}" class="tabin"${i === 0 ? " checked" : ""}>`).join("");
  const nav = tabs.map(([id, label]) =>
    `<label for="tab-${id}" class="tab">${label}</label>`).join("");
  const panels = tabs.map(([id, , html]) =>
    `<section class="panel" id="p-${id}">${html}${id === "states" ? left : ""}</section>`).join("");
  // One show-rule per tab, generated beside the tabs themselves so the two cannot drift.
  const tabCss = tabs.map(([id]) =>
    `#tab-${id}:checked~.panels>#p-${id}{display:grid}\n#tab-${id}:checked~.tabs>label[for=tab-${id}]{color:var(--accent);border-bottom-color:var(--accent)}\n#tab-${id}:checked~.tabs>label[for=tab-${id}] b{background:var(--accent);color:var(--ground)}`).join("\n");

  let added = 0;
  let removed = 0;
  for (const file of change) {
    for (const hunk of file.hunks) {
      for (const line of hunk.text.split("\n")) {
        if (line.startsWith("+")) added++;
        else if (line.startsWith("-")) removed++;
      }
    }
  }

  const n = record.decisions.length;
  // "unclear" is not "diverges". Counting them together told the reader the code was wrong
  // where the reviewer had only said it could not tell.
  const diverge = record.decisions.filter((d) => d.implementation === "diverges").length;
  const unclear = record.decisions.filter((d) => d.implementation === "unclear").length;
  const unreasoned = record.decisions.filter((d) => d.reasonSource === "none").length;

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${e(record.title)} · Rift decision record</title>
<style>
:root{color-scheme:light dark;
--ground:#f4f6f3;--surface:#fff;--raised:#eef2ed;--border:#c6d0ca;--line:#dde4df;--ink:#16241f;--muted:#51655b;
--accent:#116547;--human:#2f6b57;--agent:#4a3a86;--bad:#a4352f;--warn:#9a6a1f;
--addbg:#e3f5e9;--delbg:#fbe6e4;--gutter:#f2f5f2;--p1:#a4352f;--p2:#9a6a1f;--p3:#3b6ea5;
--sans:system-ui,-apple-system,"Segoe UI",sans-serif;--serif:Georgia,"Times New Roman",serif;
--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media(prefers-color-scheme:dark){:root{--ground:#121d19;--surface:#1a2721;--raised:#223029;--border:#3c4f45;
--line:#2b3a33;--ink:#e8f1ea;--muted:#a9bfb3;--accent:#7fd3a9;--human:#7fcaa9;--agent:#a89ae0;--bad:#e78a84;
--warn:#e0b267;--addbg:#16351f;--delbg:#3a1d1b;--gutter:#18241f;--p1:#e78a84;--p2:#e0b267;--p3:#8ab6e0}}
*{box-sizing:border-box}
body{margin:0;background:var(--ground);color:var(--ink);font-family:var(--sans);line-height:1.6;font-size:15px}
.wrap{width:min(100% - 2rem,62rem);margin-inline:auto;padding-block:2.25rem 5rem}
.eyebrow{font-size:.74rem;letter-spacing:.1em;text-transform:uppercase;color:var(--accent);font-weight:600;margin:0 0 .5rem}
h1{font-size:clamp(1.7rem,4vw,2.3rem);line-height:1.14;margin:0 0 .5rem;font-weight:700;letter-spacing:-.02em}
.lede{font-family:var(--serif);margin:0 0 1.4rem;color:var(--muted);max-width:62ch;font-size:1.05rem}
.tally{display:flex;gap:1.6rem;flex-wrap:wrap;padding:.85rem 0;border-top:1px solid var(--border);border-bottom:1px solid var(--border);margin-bottom:1.4rem}
.tally div{display:flex;flex-direction:column}
.tally b{font-size:1.35rem;font-variant-numeric:tabular-nums;line-height:1.1}
.tally span{font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:600}
/* The radios drive everything and are never seen. Kept in the layout, not display:none, so
   they stay focusable and the keyboard can move between tabs. */
.tabin{position:absolute;width:1px;height:1px;opacity:0;margin:0;pointer-events:none}
.tabs{display:flex;gap:.25rem;flex-wrap:wrap;border-bottom:1px solid var(--border);margin-bottom:1.4rem}
.tab{border-bottom:2px solid transparent;margin-bottom:-1px;padding:.55rem .8rem;font-size:.9rem;
font-weight:600;color:var(--muted);cursor:pointer;border-radius:.25rem .25rem 0 0;user-select:none}
.tab:hover{color:var(--ink);background:var(--raised)}
.tab b{display:inline-block;margin-left:.35rem;padding:0 .35rem;border-radius:.6rem;background:var(--raised);
font-size:.75rem;font-variant-numeric:tabular-nums}
/* Exactly two rules decide what is visible: this one hides every panel, and the generated
   :checked rule below shows one. Nothing else sets display on a panel, and no browser
   default is involved, which is what made the previous version fail silently in a file
   while looking correct inside a viewer that injected its own [hidden] reset. */
.panel{display:none}
.panel{gap:.9rem}
/* Findings: the ordinary code review, ordered so the reader does no triage. */
.finding{background:var(--surface);border:1px solid var(--line);border-left:4px solid var(--muted);
border-radius:.35rem;padding:1.05rem 1.2rem}
.finding.p1{border-left-color:var(--p1)}
.finding.p2{border-left-color:var(--p2)}
.finding.p3{border-left-color:var(--p3)}
.pri{font-size:.7rem;font-weight:800;letter-spacing:.05em;padding:.14rem .45rem;border-radius:.25rem;
background:var(--raised);color:var(--muted)}
.p1 .pri{background:var(--p1);color:#fff}
.p2 .pri{background:var(--p2);color:#fff}
.p3 .pri{background:var(--p3);color:#fff}
@media(prefers-color-scheme:dark){.p1 .pri,.p2 .pri,.p3 .pri{color:#0f1a16}}
.what{margin:0 0 .5rem;font-family:var(--serif)}
.cost{margin:0;font-family:var(--serif);color:var(--muted)}
.cost .label{color:var(--accent)}
/* Side by side. Both tables are rendered; one checkbox decides which is on, with the same
   single-hide-rule-plus-one-show-rule shape the tabs use. */
.sbs{position:absolute;width:1px;height:1px;opacity:0;margin:0;pointer-events:none}
.sbslabel{margin-left:auto;align-self:center;font-size:.8rem;font-weight:600;color:var(--muted);
cursor:pointer;user-select:none;padding:.3rem .6rem;border:1px solid var(--border);border-radius:.3rem}
.sbslabel:hover{color:var(--ink);background:var(--raised)}
.sbs:checked~.tabs>.sbslabel{color:var(--accent);border-color:var(--accent)}
td.blank{background:var(--raised)}
.decision,.st{background:var(--surface);border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:.35rem;padding:1.05rem 1.2rem}
.impl-diverges{border-left-color:var(--bad)}
.impl-unclear{border-left-color:var(--warn)}
h3{font-size:1.05rem;margin:0 0 .5rem;letter-spacing:-.01em;display:flex;gap:.5rem;align-items:baseline}
.num{color:var(--muted);font-weight:500;font-variant-numeric:tabular-nums}
.tags{display:flex;gap:.45rem;flex-wrap:wrap;margin:0 0 .75rem}
.tags span{font-size:.68rem;text-transform:uppercase;letter-spacing:.05em;font-weight:700;padding:.14rem .45rem;border-radius:.25rem;background:var(--raised);color:var(--muted)}
.who.you{background:var(--human);color:#0f1a16}.who.agent{background:var(--agent);color:#fff}
@media(prefers-color-scheme:dark){.who.agent{color:#0f1a16}}
.impl-diverges .impl{background:var(--bad);color:#fff}.impl-unclear .impl{background:var(--warn);color:#fff}
.states{display:grid;grid-template-columns:1fr 1fr;gap:.65rem}
@media(max-width:36rem){.states{grid-template-columns:1fr}}
.state{background:var(--raised);border-radius:.3rem;padding:.6rem .75rem}
.state.after{outline:1px solid var(--accent)}
.label{display:block;font-size:.66rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:700}
.state p{margin:.2rem 0 0;font-family:var(--serif)}
.why{margin:0 0 .5rem;font-family:var(--serif)}
.why .label{color:var(--accent)}
.why.missing{border-left:3px solid var(--bad);padding-left:.7rem}
.why.missing .label{color:var(--bad)}
.note{margin:0 0 .6rem;font-family:var(--serif);color:var(--muted)}
.cites{margin:.6rem 0 0;display:flex;gap:.4rem;flex-wrap:wrap}
.cite{font-family:var(--mono);font-size:.76rem;text-decoration:none;color:var(--accent);background:var(--raised);
padding:.15rem .45rem;border-radius:.25rem;border:1px solid var(--line)}
.cite:hover{border-color:var(--accent)}
.cite.none{color:var(--muted)}
.empty{font-family:var(--serif);color:var(--muted);background:var(--surface);border:1px dashed var(--border);
border-radius:.35rem;padding:1.1rem 1.2rem;margin:0}
.left{background:var(--surface);border:1px solid var(--line);border-left:4px solid var(--warn);border-radius:.35rem;padding:1rem 1.2rem}
.left h3{margin-bottom:.2rem}
.left ul{margin:.5rem 0 0;padding-left:1.1rem}
.fd{background:var(--surface);border:1px solid var(--border);border-radius:.35rem;overflow:hidden}
.fd summary{cursor:pointer;display:flex;align-items:center;gap:.6rem;padding:.55rem .8rem;background:var(--raised);
font-size:.85rem;border-bottom:1px solid var(--border)}
.fd:not([open]) summary{border-bottom:0}
.fp{font-family:var(--mono);font-weight:600;overflow-wrap:anywhere}
.fs{font-size:.68rem;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);font-weight:700}
.fc{margin-left:auto;font-family:var(--mono);font-size:.78rem;white-space:nowrap}
.fc .a{color:var(--human)}.fc .d{color:var(--bad)}
table.diff{width:100%;border-collapse:collapse;font-family:var(--mono);font-size:.76rem;line-height:1.55;display:block;overflow-x:auto}
table.diff td{padding:0 .5rem;vertical-align:top}
/* Which of the two tables is on. Each rule carries the .diff class the base rule uses plus
   one more, so it wins on specificity rather than on where it happens to sit in the file.
   The first version of this tied with table.diff and lost, showing both at once. */
table.diff.s{display:none}
.sbs:checked~.panels table.diff.u{display:none}
.sbs:checked~.panels table.diff.s{display:block}
td.ln{width:1%;min-width:3ch;text-align:right;color:var(--muted);background:var(--gutter);user-select:none;
border-right:1px solid var(--line);font-variant-numeric:tabular-nums}
td.lc{white-space:pre;width:100%}
.r-add{background:var(--addbg)}.r-del{background:var(--delbg)}
.r-hdr td{background:var(--raised);color:var(--muted)}
.r-omit td.lc{color:var(--muted);font-style:italic}
footer{margin-top:2.25rem;padding-top:1rem;border-top:1px solid var(--border);color:var(--muted);font-size:.86rem;font-family:var(--serif)}
code{font-family:var(--mono);font-size:.88em;background:var(--raised);padding:.1rem .3rem;border-radius:.2rem}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
${tabCss}
</style></head><body>
<div class="wrap">
<p class="eyebrow">Rift · decision record</p>
<h1>${e(record.title)}</h1>
<p class="lede">${e(record.summary)}</p>
<div class="tally">
  <div><b>${change.length}</b><span>files</span></div>
  <div><b class="a">+${added}</b> <b class="d">\u2212${removed}</b><span>lines</span></div>
  <div><b>${n}</b><span>decisions</span></div>
  <div><b>${byYou.length}</b><span>you decided</span></div>
  <div><b>${byAgent.length}</b><span>agent decided</span></div>
  <div><b>${diverge}</b><span>code diverges</span></div>${
  unclear ? `\n  <div><b>${unclear}</b><span>code unclear</span></div>` : ""}
  <div><b>${unreasoned}</b><span>no reason</span></div>${
  findings.length ? `\n  <div><b${p1 ? ' class="d"' : ""}>${findings.length}</b><span>findings${p1 ? `, ${p1} P1` : ""}</span></div>` : ""}
</div>
<div class="tabwrap" role="group" aria-label="Decision record">${radios}<input type="checkbox" id="sbs" class="sbs"><div class="tabs">${nav}<label for="sbs" class="sbslabel">Side by side</label></div><div class="panels">${panels}</div></div>
<footer><p>Each decision says who made it, why, what the behaviour was before and after, and whether the code does what the decision says. A file name under a decision jumps to that file in the diff.</p></footer>
</div>
<script>
// Tabs work without this: they are radio inputs and CSS. The only thing scripting adds is the
// jump from a file named under a decision to that file in the diff. If it fails, the link
// still points at a real anchor.
document.querySelectorAll("a.cite[data-tab]").forEach(function (a) {
  a.addEventListener("click", function (ev) {
    var radio = document.getElementById("tab-" + a.dataset.tab);
    if (!radio) return;
    ev.preventDefault();
    radio.checked = true;
    var target = document.querySelector(a.getAttribute("href"));
    if (target) { target.open = true; target.scrollIntoView({ block: "start" }); }
  });
});
</script>
</body></html>
`;
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const collectPath = args.get("collect");
  const decisionsPath = args.get("decisions");
  const out = args.get("out");
  if (!collectPath || !decisionsPath || !out) {
    throw new Error("usage: render.ts --collect <file> --decisions <file> --out <file>");
  }
  const collected = JSON.parse(readFileSync(collectPath, "utf8")) as { change: FileChange[]; unexplainedFiles?: string[] };
  const record = JSON.parse(readFileSync(decisionsPath, "utf8")) as Record_;
  if (!record.unexplained) record.unexplained = collected.unexplainedFiles ?? [];
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, render(record, collected.change ?? []));
  console.log(out);
}
