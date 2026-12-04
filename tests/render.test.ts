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

test("the page carries its tabs, and no Unattributed tab when nothing is", () => {
  const html = render(base, change);
  for (const id of ["states", "findings", "you", "agent", "diff"]) {
    expect(html).toContain(`id="tab-${id}"`);
    expect(html).toContain(`id="p-${id}"`);
  }
  expect(html).not.toContain('id="tab-unknown"');
  expect([...html.matchAll(/type="radio"/g)]).toHaveLength(5);
  expect([...html.matchAll(/class="panel"/g)]).toHaveLength(5);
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
    .filter((r) => /(^|[\s>~+])\.panel\b(?!s)|#p-/.test(r.selector));

  const hide = rules.filter((r) => /display\s*:\s*none/.test(r.body));
  const show = rules.filter((r) => !/display\s*:\s*none/.test(r.body));

  expect(hide).toHaveLength(1);
  expect(hide[0]!.selector).toBe(".panel");
  expect(show).toHaveLength(5);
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
  expect([...html.matchAll(/type="radio"/g)]).toHaveLength(6);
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

test("exactly two kinds of rule decide which diff table is on", () => {
  // The same failure as the tabs, found again while adding side by side: `table.s{display:none}`
  // tied with `table.diff{display:block}` on specificity and lost on source order, so both
  // tables rendered at once. Every rule that switches the tables now carries .diff plus one
  // more class, so it wins on specificity rather than on where it sits in the file.
  const css = styleOf(render(base, change));
  const rules = [...css.matchAll(/([^{}\n]*)\{([^}]*display\s*:[^}]*)\}/g)]
    .map((m) => ({ selector: m[1]!.trim(), body: m[2]! }))
    .filter((r) => /table\.diff/.test(r.selector));

  const base_ = rules.filter((r) => r.selector === "table.diff");
  const rest = rules.filter((r) => r.selector !== "table.diff");
  expect(base_).toHaveLength(1);
  expect(rest).toHaveLength(3);
  for (const rule of rest) {
    // Carries the base rule's own class plus at least one more, so order cannot decide it.
    expect(rule.selector).toMatch(/table\.diff\.[su]$/);
  }
  expect(rest.map((r) => r.selector).sort()).toEqual([
    ".sbs:checked~.panels table.diff.s",
    ".sbs:checked~.panels table.diff.u",
    "table.diff.s",
  ]);
});

test("every file renders both a unified and a side-by-side table", () => {
  const html = render(base, change);
  expect([...html.matchAll(/class="diff u"/g)]).toHaveLength(2);
  expect([...html.matchAll(/class="diff s"/g)]).toHaveLength(2);
  expect(html).toContain('id="sbs"');
  expect(html).toContain("Side by side");
});

test("the split view puts a removal opposite the line that replaced it", () => {
  const html = render(base, change);
  // -gone at old line 11 sits across from +added at new line 11.
  expect(html).toContain(
    '<tr><td class="ln">11</td><td class="lc del">-gone</td><td class="ln">11</td><td class="lc add">+added</td></tr>');
  // Context appears on both sides with its own numbering.
  expect(html).toContain(
    '<tr><td class="ln">10</td><td class="lc ctx"> context</td><td class="ln">10</td><td class="lc ctx"> context</td></tr>');
});

test("findings are ordered by priority and carry what it costs", () => {
  const withFindings = {
    ...base,
    findings: [
      { priority: "P3", title: "Nit", what: "small", why: "minor", hunks: [] },
      { priority: "P1", title: "Serious", what: "big", why: "breaks things", file: "src/auth.js", line: 12, hunks: ["h1"] },
      { priority: "P2", title: "Middling", what: "medium", why: "annoying", hunks: [] },
    ],
  };
  const html = render(withFindings, change);
  expect(html).toContain('id="tab-findings"');
  // Sorted, so the reader does not triage a list the reviewer already could have.
  const order = [...html.matchAll(/<span class="pri">(P\d)<\/span>/g)].map((m) => m[1]);
  expect(order).toEqual(["P1", "P2", "P3"]);
  expect(html).toContain('class="finding p1"');
  expect(html).toContain("breaks things");
  expect(html).toContain("src/auth.js:12");
  // The tally calls out P1s rather than burying them in a total.
  expect(html).toContain("<span>findings, 1 P1</span>");
});

test("the tally reports the size of the change from the evidence", () => {
  // Counted from the hunks, not taken from anything the reviewer wrote, so it cannot be wrong
  // about the diff it is describing.
  const html = render(base, change);
  expect(html).toContain("<b>2</b><span>files</span>");
  expect(html).toContain('<b class="a">+1</b> <b class="d">\u22121</b><span>lines</span>');
});

test("a record with no findings says so rather than showing an empty tab", () => {
  const html = render(base, change);
  expect(html).toContain("The reviewer raised no findings against this change.");
  expect(html).not.toContain("<span>findings");
});
