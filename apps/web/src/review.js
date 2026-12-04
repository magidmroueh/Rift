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
  root.append(el("h2", "Frozen comparisons"));
  const list = el("ul", undefined, "targets");
  root.append(list);
  let next;
  const more = action("Load older comparisons", loadPage);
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
      const empty = el("p", "Freeze a comparison in your checkout with ");
      empty.append(el("code", "rift freeze --staged"), ". It will appear here.");
      root.append(empty);
    }
  }
  await loadPage();
  root.append(more);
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
  root.append(link("All frozen comparisons", "/"));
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
  async function show(claim) {
    selected = claim.id;
    evidence.setAttribute("aria-busy","true");
    evidence.replaceChildren(el("h2","Retained evidence"));
    try {
      const data = await request("/" + id + "/evidence/" + claim.id);
      if (selected !== claim.id) return;
      evidence.append(el("h3", data.path));
      if (data.hunk) evidence.append(el("pre", data.hunk.text, "patch"));
      else evidence.append(el("p", data.omission ? "Omitted · " + (omissionLabels[data.omission] ?? data.omission)
        : "Metadata change · " + data.oldMode + " → " + data.newMode));
      evidence.append(action("Cite in draft", () => notes.cite(claim.id)));
    } finally { if (selected === claim.id) evidence.removeAttribute("aria-busy"); }
  }
  const list = el("ul", undefined, "claims");
  for (const claim of run.claims) {
    const row = el("li");
    row.append(action(claim.statement, () => show(claim))); list.append(row);
  }
  claims.append(run.claims.length ? list : el("p", "This comparison contains no changes."));
  const left = el("div");
  left.append(claims,evidence);
  layout.append(left,notes.panel);
  root.append(layout);
}
export async function openWorkspace() {
  const id = new URLSearchParams(location.search).get("review");
  if (id !== null) await review(id);
  else await dashboard();
}
