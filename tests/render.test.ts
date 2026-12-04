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
  { path: ".env", status: "modified", omitted: "sensitive path", hunks: [] },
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

const styleOf = (html: string) => /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;

test("the page carries the four tabs, and only those when nothing is unattributed", () => {
  const html = render(base, change);
  for (const id of ["states", "you", "agent", "diff"]) {
    expect(html).toContain(`id="tab-${id}"`);
    expect(html).toContain(`id="p-${id}"`);
  }
  expect(html).not.toContain('id="tab-unknown"');
  expect([...html.matchAll(/type="radio"/g)]).toHaveLength(4);
  expect([...html.matchAll(/class="panel"/g)]).toHaveLength(4);
  expect([...html.matchAll(/ checked>/g)]).toHaveLength(1);
});

test("exactly two kinds of rule decide what is visible", () => {
  // This is the test that was missing when the tabs shipped broken. The page used to hide
  // panels with the `hidden` attribute, which any author `display:` rule silently outranks,
  // and every assertion only checked that markup strings were present. None could tell
  // whether a panel was visible. Visibility is now settled by one hide rule plus one show
  // rule per tab, and this fails the moment a third rule starts setting display on a panel.
  const css = styleOf(render(base, change));
  const rules = [...css.matchAll(/([^{}\n]*)\{([^}]*display\s*:[^}]*)\}/g)]
    .map((m) => ({ selector: m[1]!.trim(), body: m[2]! }))
    .filter((r) => /\.panel|#p-/.test(r.selector));

  const hide = rules.filter((r) => /display\s*:\s*none/.test(r.body));
  const show = rules.filter((r) => !/display\s*:\s*none/.test(r.body));

  expect(hide).toHaveLength(1);
  expect(hide[0]!.selector).toBe(".panel");
  expect(show).toHaveLength(4);
  for (const rule of show) {
    // Each show rule is gated on its own radio, and far outranks the bare `.panel` hide rule.
    expect(rule.selector).toMatch(/^#tab-[a-z]+:checked~\.panels>#p-[a-z]+$/);
  }
  // The browser's own [hidden] rule is no longer part of the mechanism at all.
  expect(render(base, change)).not.toMatch(/\shidden[\s>]/);
});

test("the tabs work with scripting switched off", () => {
  // Radios and CSS do the whole job. Script only adds the jump from a decision to its file.
  const script = /<script>([\s\S]*?)<\/script>/.exec(render(base, change))![1]!;
  expect(script).toContain("a.cite[data-tab]");
  expect(script).not.toContain(".hidden");
  expect(script).not.toContain("aria-selected");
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
  expect(html).toContain('id="tab-unknown"');
  expect(html).toContain("Mystery");
  expect([...html.matchAll(/type="radio"/g)]).toHaveLength(5);
  // The generated rules keep pace with the generated tabs.
  expect(styleOf(html)).toContain("#tab-unknown:checked~.panels>#p-unknown{display:grid}");
});

test("the diff numbers both sides the way a diff viewer does", () => {
  const html = render(base, change);
  expect(html).toContain('<tr class="r-ctx"><td class="ln">10</td><td class="ln">10</td>');
  expect(html).toContain('<tr class="r-del"><td class="ln">11</td><td class="ln"></td>');
  expect(html).toContain('<tr class="r-add"><td class="ln"></td><td class="ln">11</td>');
  expect(html).toContain('<tr class="r-ctx"><td class="ln">12</td><td class="ln">12</td>');
});

test("unclear is counted apart from diverges", () => {
  // Lumping them together told the reader the code was wrong where the reviewer had only
  // said it could not tell.
  const html = render(base, change);
  expect(html).toContain("<b>1</b><span>code diverges</span>");
  expect(html).not.toContain("code unclear");

  const withUnclear = {
    ...base,
    decisions: [...base.decisions, {
      title: "Unsure", actor: "you" as const, reason: "x", reasonSource: "prompt" as const,
      before: "a", after: "b", implementation: "unclear" as const, hunks: [],
    }],
  };
  const two = render(withUnclear, change);
  expect(two).toContain("<b>1</b><span>code diverges</span>");
  expect(two).toContain("<b>1</b><span>code unclear</span>");
});

test("a withheld file stays visibly withheld instead of silently empty", () => {
  expect(render(base, change)).toContain("Withheld: sensitive path");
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
    path: "x.html", status: "modified", omitted: null,
    hunks: [hunk("h9", "@@ -1 +1 @@", '@@ -1 +1 @@\n+<script>alert("x")</script>\n')],
  }];
  const html = render({ ...base, title: "<img src=x onerror=1>", decisions: [] }, nasty);
  expect(html).not.toContain("<script>alert");
  expect(html).not.toContain("<img src=x");
  expect(html).toContain("&lt;script&gt;");
});
