import { expect, test } from "bun:test";
import { render } from "../skills/decision-record/scripts/render.ts";

const hunk = (id: string, header: string, text: string) => ({ id, header, text, omitted: null });

const change = [
  {
    path: "src/auth.js",
    status: "modified",
    omitted: null,
    hunks: [hunk("h1", "@@ -10,4 +10,5 @@", "@@ -10,4 +10,5 @@\n context\n-gone\n+added\n kept\n")],
  },
  {
    path: ".env",
    status: "modified",
    omitted: "sensitive path",
    hunks: [],
  },
];

const base = {
  title: "Login hardening",
  summary: "One sentence.",
  decisions: [
    {
      title: "Hash passwords", actor: "you" as const, reason: "You asked for it.",
      reasonSource: "prompt" as const, before: "Plaintext.", after: "Hashed.",
      implementation: "matches" as const, hunks: ["h1"],
    },
    {
      title: "Add a helper", actor: "agent" as const, reason: null,
      reasonSource: "none" as const, before: "No helper.", after: "A helper.",
      implementation: "diverges" as const, hunks: [],
    },
  ],
  unexplained: ["bun.lock"],
};

test("the page carries the four tabs, and only those when nothing is unattributed", () => {
  const html = render(base, change);
  for (const id of ["states", "you", "agent", "diff"]) {
    expect(html).toContain(`data-tab="${id}"`);
  }
  expect(html).not.toContain('data-tab="unknown"');
  expect([...html.matchAll(/role="tab"/g)]).toHaveLength(4);
  expect([...html.matchAll(/role="tabpanel"/g)]).toHaveLength(4);
  // Exactly one panel is visible on load.
  expect([...html.matchAll(/role="tabpanel"[^>]*hidden/g)]).toHaveLength(3);
});

test("hidden panels are actually hidden in a standalone file", () => {
  // [role=tabpanel]{display:grid} outranks the browser's own [hidden]{display:none}, so
  // without an explicit rule every panel renders at once and clicking a tab does nothing.
  // This passed unnoticed for one release because the artifact viewer injects its own
  // [hidden] reset, so the published copy worked while the file on disk did not.
  const html = render(base, change);
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
  expect(css).toContain("[hidden]{display:none!important}");
  expect(css.indexOf("[hidden]")).toBeLessThan(css.indexOf("[role=tabpanel]{display:grid"));
});

test("a decision nobody can attribute gets its own tab rather than vanishing", () => {
  const withUnknown = {
    ...base,
    decisions: [...base.decisions, {
      title: "Mystery", actor: "unknown" as const, reason: null, reasonSource: "none" as const,
      before: "a", after: "b", implementation: "unclear" as const, hunks: [],
    }],
  };
  const html = render(withUnknown, change);
  expect(html).toContain('data-tab="unknown"');
  expect(html).toContain("Mystery");
  expect([...html.matchAll(/role="tab"/g)]).toHaveLength(5);
});

test("the diff numbers both sides the way a diff viewer does", () => {
  const html = render(base, change);
  // One context line, one removal, one addition, one context: old runs 10,11,_,12; new 10,_,11,12.
  expect(html).toContain('<tr class="r-ctx"><td class="ln">10</td><td class="ln">10</td>');
  expect(html).toContain('<tr class="r-del"><td class="ln">11</td><td class="ln"></td>');
  expect(html).toContain('<tr class="r-add"><td class="ln"></td><td class="ln">11</td>');
  expect(html).toContain('<tr class="r-ctx"><td class="ln">12</td><td class="ln">12</td>');
});

test("a withheld file stays visibly withheld instead of silently empty", () => {
  const html = render(base, change);
  expect(html).toContain("Withheld: sensitive path");
});

test("a decision with no recorded reason says so rather than reading as explained", () => {
  const html = render(base, change);
  expect(html).toContain("No reason recorded");
  expect(html).toContain("Nothing in the session or the commit says why this was done.");
  expect(html).toContain("why missing");
});

test("files no decision explains are surfaced, not dropped", () => {
  expect(render(base, change)).toContain("bun.lock");
});

test("everything from the record is escaped, so a diff cannot inject markup", () => {
  const nasty = [{
    path: "x.html",
    status: "modified",
    omitted: null,
    hunks: [hunk("h9", "@@ -1 +1 @@", '@@ -1 +1 @@\n+<script>alert("x")</script>\n')],
  }];
  const html = render({ ...base, title: '<img src=x onerror=1>', decisions: [] }, nasty);
  expect(html).not.toContain("<script>alert");
  expect(html).not.toContain("<img src=x");
  expect(html).toContain("&lt;script&gt;");
});
