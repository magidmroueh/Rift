const root = document.querySelector("#workspace");
const endpoint = "/api/v1/reviews";
const labels = {
  index: "Staged changes", worktree: "Working changes", root: "Root commit", parent: "Commit",
  direct: "Branch tips", "merge-base": "Branch comparison", unavailable: "Evidence unavailable",
};
const omissionLabels = {
  sensitive_path: "Sensitive path", sensitive_text: "Sensitive content", size_limit: "Size limit",
  binary: "Binary content", non_utf8: "Non-UTF-8 content", gitlink: "Git submodule", inaccessible: "File unavailable",
};

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function action(label, handler) {
  const button = el("button", label);
  button.type = "button";
  button.addEventListener("click", async () => {
    button.disabled = true;
    try { await handler(); }
    catch (error) { document.querySelector("#connection").textContent = error.message; }
    finally { button.disabled = false; }
  });
  return button;
}
function link(label, href) {
  const anchor = el("a", label);
  anchor.href = href;
  return anchor;
}
const reviewUrl = id => "/?review=" + encodeURIComponent(id);

async function request(path, method = "GET", body) {
  const response = await fetch(endpoint + path, { method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const data = await response.json();
  if (response.ok) return data;
  if (response.status === 409 && data.code === "revision_conflict") return { conflict: data.draft };
  if (response.status === 401) throw new Error("Session expired. Run rift open to sign in again.");
  if (response.status === 404) throw new Error("This review or citation is unavailable on this installation.");
  throw new Error("Could not complete the request. " + (data.code ?? response.status));
}

async function dashboard() {
  root.append(el("h2", "Reviews"));
  const list = el("ul", undefined, "targets");
  root.append(list);
  let next;
  const more = action("Load older reviews", loadPage);
  async function loadPage() {
    const page = await request("/targets" + (next ? "?before=" + encodeURIComponent(next) : ""));
    for (const item of page.targets) {
      const row = el("li");
      const info = el("div");
      const repository = item.repository.replace(/\/\.git$/, "").split("/").pop();
      info.append(el("strong", (labels[item.mode] ?? item.mode) + " · " + repository),
        el("small", item.targetId + " · " + new Date(item.createdAt).toLocaleString()));
      row.append(info);
      if (item.runId) row.append(link("Open review", reviewUrl(item.runId)));
      else row.append(action("Start review", async () => {
        const run = await request("", "POST", { targetId: item.targetId });
        location.assign(reviewUrl(run.id));
      }));
      list.append(row);
    }
    next = page.next;
    more.hidden = !next;
    if (!list.children.length) {
      const empty = el("p", "Start a review from your checkout with ");
      empty.append(el("code", "rift review --staged"), ". It will appear here.");
      root.append(empty);
    }
  }
  await loadPage();
  root.append(more);
}

const severities = { high: "High", medium: "Medium", low: "Low", note: "Note" };
const verdictWords = {
  ready: "Ready to merge", human_required: "A human is required", blocked: "Blocked", pending: "Waiting for scores",
};
const movementWords = {
  first: "first run", improving: "improving", regressing: "regressing", stable: "stable", unsettled: "unsettled",
};

function verdictPanel(run) {
  const panel = el("section", undefined, "panel verdict " + run.verdict.state);
  panel.setAttribute("aria-label", "Verdict");
  const head = el("div", undefined, "verdict-head");
  head.append(el("span", verdictWords[run.verdict.state] ?? run.verdict.state, "verdict-state"),
    el("span", run.verdict.stabilised ? "scores settled" : "scores still moving", "verdict-stability"));
  panel.append(head, el("p", run.verdict.headline, "verdict-line"));
  if (run.verdict.reasons.length) {
    const list = el("ul", undefined, "gates");
    for (const reason of run.verdict.reasons) list.append(el("li", reason.detail));
    panel.append(list);
  }
  return panel;
}

function evalsPanel(run) {
  const panel = el("section", undefined, "panel");
  panel.setAttribute("aria-label", "Evals");
  panel.append(el("h2", "Evals"));
  if (!run.evals.length) {
    panel.append(el("p", "No evals are defined for this repository.", "detail"));
    return panel;
  }
  const list = el("ul", undefined, "evals");
  for (const item of run.evals) {
    const row = el("li", undefined, "eval " + item.movement);
    const head = el("div", undefined, "eval-head");
    head.append(el("span", item.score === null ? "—" : String(item.score), "eval-score"),
      el("strong", item.name),
      el("span", movementWords[item.movement] ?? item.movement, "eval-move"));
    if (item.outOfDate) head.append(el("span", "rubric changed", "badge"));
    row.append(head);
    const history = item.series.map(point => point.score === null ? "—" : point.score);
    if (history.length) row.append(el("p", "Runs · " + history.join(" → "), "detail"));
    row.append(el("p", item.rationale ?? item.description, item.rationale ? "eval-why" : "detail"));
    list.append(row);
  }
  panel.append(list);
  return panel;
}
const attributions = { agent: "Agent", manual: "Manual", mixed: "Mixed", unknown: "Unattributed" };

function attributionControl(run, claim, refresh) {
  const panel = el("div", undefined, "attribution");
  const detail = claim.attribution;
  const label = el("p");
  label.append(el("span", attributions[detail.attribution] ?? detail.attribution, "badge attribution-" + detail.attribution));
  if (detail.source === "override") label.append(" set by hand");
  else if (detail.sessions.length) label.append(" from session " + detail.sessions.join(", "));
  else if (detail.attribution === "unknown") label.append(" no approved session source covers these lines");
  if (detail.note) label.append(el("small", detail.note));
  panel.append(label);
  const actions = el("div", undefined, "finding-actions");
  for (const value of ["agent", "manual", "mixed"]) {
    if (value === detail.attribution && detail.source === "override") continue;
    actions.append(action("Mark " + attributions[value].toLowerCase(), async () => {
      claim.attribution = await request("/" + run.id + "/attribution/" + claim.id, "PATCH", { attribution: value, note: null });
      refresh();
    }));
  }
  panel.append(actions);
  return panel;
}

function findingRow(run, finding, show) {
  const row = el("li", undefined, "finding " + finding.status);
  const head = el("div", undefined, "finding-head");
  head.append(el("span", severities[finding.severity] ?? finding.severity, "severity " + finding.severity),
    el("strong", finding.statement));
  row.append(head);
  if (finding.suggestion) row.append(el("p", "Suggested · " + finding.suggestion, "detail"));
  const meta = el("small");
  const state = el("span", finding.status);
  meta.append(finding.author + " · ", state);
  if (finding.carriedFrom) meta.append(" · carried from the previous review");
  row.append(meta);
  const actions = el("div", undefined, "finding-actions");
  const cited = finding.citations.map(id => run.claims.find(claim => claim.id === id)).filter(Boolean);
  cited.forEach((claim, index) =>
    actions.append(action(cited.length > 1 ? "Evidence " + (index + 1) : "Show evidence", () => show(claim))));
  const transitions = el("span");
  const setStatus = async status => {
    const updated = await request("/" + run.id + "/findings/" + finding.id, "PATCH", { status });
    finding.status = updated.status;
    state.textContent = updated.status;
    row.className = "finding " + updated.status;
    render();
  };
  function render() {
    transitions.replaceChildren();
    if (finding.status === "open")
      transitions.append(action("Resolve", () => setStatus("resolved")), action("Dismiss", () => setStatus("dismissed")));
    else transitions.append(action("Reopen", () => setStatus("open")));
  }
  render();
  actions.append(transitions);
  row.append(actions);
  return row;
}

function deltaPanel(run) {
  const panel = el("section", undefined, "panel delta");
  panel.setAttribute("aria-label", "Since the previous review");
  panel.append(el("h2", "Since the previous review"));
  if (!run.delta) {
    panel.append(el("p", "First review of this kind for the repository.", "detail"));
    return panel;
  }
  const { unchanged, gone, carried, stale } = run.delta;
  const summary = el("p");
  summary.append(`${unchanged} unchanged · ${run.delta.new} new · ${gone.length} gone · ${carried} finding(s) carried forward · ${stale.length} stale · `,
    link("previous review", reviewUrl(run.delta.previousRunId)),
    el("small", new Date(run.delta.previousCreatedAt).toLocaleString()));
  panel.append(summary);
  if (gone.length) {
    panel.append(el("h3", "No longer present"));
    const list = el("ul", undefined, "gone");
    for (const item of gone) list.append(el("li", item.statement));
    panel.append(list);
  }
  if (stale.length) {
    panel.append(el("h3", "Stale findings on the previous review"));
    const list = el("ul", undefined, "findings");
    for (const finding of stale) {
      const row = el("li", undefined, "finding stale");
      const head = el("div", undefined, "finding-head");
      head.append(el("span", severities[finding.severity] ?? finding.severity, "severity " + finding.severity), el("strong", finding.statement));
      row.append(head, el("small", finding.author + " · cited evidence changed or disappeared"));
      list.append(row);
    }
    panel.append(list);
  }
  return panel;
}

function findingsPanel(run, show) {
  const panel = el("section", undefined, "panel");
  panel.setAttribute("aria-label", "Findings");
  const open = run.findings.filter(finding => finding.status === "open").length;
  panel.append(el("h2", run.findings.length ? `Findings · ${open} open of ${run.findings.length}` : "Findings"));
  if (!run.findings.length) {
    const empty = el("p", "No findings recorded. A reviewer or agent records them against observations with ");
    empty.append(el("code", "add_findings"), ".");
    panel.append(empty);
    return panel;
  }
  const list = el("ul", undefined, "findings");
  for (const finding of run.findings) list.append(findingRow(run, finding, show));
  panel.append(list);
  return panel;
}

function draftEditor(run) {
  const panel = el("section", undefined, "panel");
  panel.append(el("h2", "Local draft"));
  const label = el("label", "Review notes");
  const input = el("textarea");
  input.id = "notes"; label.htmlFor = input.id;
  input.maxLength = 16384; input.rows = 6;
  input.value = run.draft?.body ?? "";
  let revision = run.draft?.revision ?? 0;
  let citationId = run.draft?.citationId ?? null;
  const citation = el("p", undefined, "detail");
  function showCitation() {
    const claim = run.claims.find(item => item.id === citationId);
    citation.textContent = claim ? "Cited evidence · " + claim.statement : "No citation selected.";
  }
  showCitation();
  const message = el("p", undefined, "detail");
  message.setAttribute("role", "status");
  const conflict = el("div", undefined, "conflict");
  conflict.hidden = true;
  const save = action("Save draft", async () => {
    const saved = await request("/" + run.id + "/draft", "PUT", {
      body: input.value, expectedRevision: revision, citationId,
    });
    if ("conflict" in saved) {
      const latest = saved.conflict;
      message.textContent = "Another editor saved a newer revision. Your edits are still here.";
      conflict.hidden = false;
      conflict.replaceChildren(el("strong", "Saved draft · revision " + latest.revision),
        el("pre", latest.body), el("p", "Citation · " +
          (run.claims.find(claim => claim.id === latest.citationId)?.statement ?? "None")),
        action("Use saved draft", () => {
          input.value = latest.body; citationId = latest.citationId; showCitation();
          revision = latest.revision; conflict.hidden = true; message.textContent = "Saved version loaded.";
        }),
        action("Keep my edits", () => {
          revision = latest.revision; conflict.hidden = true; message.textContent = "Your edits are ready to save.";
        }));
      return;
    }
    revision = saved.draft.revision;
    conflict.hidden = true;
    message.textContent = "Saved locally · revision " + revision;
  });
  panel.append(label,input,citation,save,message,conflict);
  return { panel, cite(id) { citationId = id; showCitation(); message.textContent = "Citation selected. Save to retain it."; } };
}

async function review(id) {
  document.querySelector("h1").textContent = "Offline review";
  const status = document.querySelector("#connection");
  root.append(link("All reviews", "/"));
  let run = await request("/" + encodeURIComponent(id));
  while (run.state === "queued") {
    status.textContent = "Preparing observations from retained evidence…";
    await new Promise(resolve => setTimeout(resolve, 200));
    run = await request("/" + encodeURIComponent(id));
  }
  if (run.state === "failed") {
    status.textContent = "Frozen evidence is unavailable. Restore the artifact to retry.";
    root.append(action("Retry review", async () => {
      await request("", "POST", { targetId: run.targetId });
      location.reload();
    }));
    return;
  }
  status.textContent = "Review " + run.id;
  const layout = el("div", undefined, "layout");
  const notes = draftEditor(run);
  const claims = el("section", undefined, "panel");
  claims.append(el("h2", "Observed changes"));
  const evidence = el("section", undefined, "panel evidence");
  evidence.setAttribute("aria-label", "Retained evidence");
  evidence.append(el("h2","Retained evidence"),el("p","Choose an observation to inspect its source."));
  let selected;
  let observationsPanel;
  const buttons = new Map();
  const repaint = new Map();
  async function show(claim) {
    selected = claim.id;
    // Following evidence from a finding or the delta reveals the observations it lives in.
    if (observationsPanel) observationsPanel.open = true;
    for (const button of buttons.values()) button.removeAttribute("aria-current");
    buttons.get(claim.id)?.setAttribute("aria-current", "true");
    evidence.setAttribute("aria-busy","true");
    evidence.replaceChildren(el("h2","Retained evidence"));
    try {
      const data = await request("/" + id + "/evidence/" + claim.id);
      if (selected !== claim.id) return;
      evidence.append(el("h3", data.path));
      if (data.hunk?.omission)
        evidence.append(el("p", "Hunk omitted · " + (omissionLabels[data.hunk.omission] ?? data.hunk.omission)),
          el("p", "The surrounding hunks of this file are still readable.", "detail"));
      else if (data.hunk) evidence.append(el("pre", data.hunk.text, "patch"));
      else evidence.append(el("p", data.omission ? "Omitted · " + (omissionLabels[data.omission] ?? data.omission)
        : "Metadata change · " + data.oldMode + " → " + data.newMode));
      evidence.append(attributionControl(run, claim, () => {
        repaint.get(claim.id)?.();
        return show(claim);
      }), action("Cite in draft", () => notes.cite(claim.id)));
    } finally { if (selected === claim.id) evidence.removeAttribute("aria-busy"); }
  }
  const list = el("ul", undefined, "claims");
  for (const claim of run.claims) {
    const row = el("li");
    const button = action(claim.statement, () => show(claim));
    const badges = el("span");
    const paint = () => {
      badges.replaceChildren();
      if (claim.change) badges.append(el("span", claim.change, "badge " + claim.change));
      if (claim.attribution.attribution !== "unknown")
        badges.append(el("span", attributions[claim.attribution.attribution], "badge attribution-" + claim.attribution.attribution));
    };
    paint();
    repaint.set(claim.id, paint);
    button.append(badges);
    buttons.set(claim.id, button);
    row.append(button); list.append(row);
  }
  claims.append(run.claims.length ? list : el("p", "This comparison contains no changes."));
  const left = el("div");
  const observations = el("details", undefined, "observations");
  observationsPanel = observations;
  const summaryRow = el("summary");
  summaryRow.append(el("span", `Observations · ${run.claims.length} hunk${run.claims.length === 1 ? "" : "s"}`));
  observations.append(summaryRow, claims, evidence);
  left.append(...(run.verdict ? [verdictPanel(run), evalsPanel(run)] : []),
    deltaPanel(run), findingsPanel(run, show), observations);
  layout.append(left,notes.panel);
  root.append(layout);
}
export async function openWorkspace() {
  const id = new URLSearchParams(location.search).get("review");
  if (id !== null) await review(id);
  else await dashboard();
}
