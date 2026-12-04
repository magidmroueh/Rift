import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "../skills/decision-record/scripts/render.ts";

/**
 * The string assertions in render.test.ts cannot tell whether anything is actually visible.
 * That is exactly how the tabs shipped broken: `hidden` on a panel loses to an author
 * `display:` rule, every markup assertion still passed, and the published artifact looked
 * right because the artifact viewer injects its own [hidden] reset. Only a browser computing
 * the real cascade can settle it, so this asks one.
 */
function findChrome() {
  const candidates = [
    process.env.CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean) as string[];
  return candidates.find((c) => existsSync(c)) ?? null;
}

const chrome = findChrome();

const change = [{
  path: "a.js", status: "modified", omitted: null,
  hunks: [{ id: "h1", header: "@@ -1 +1 @@", text: "@@ -1 +1 @@\n-a\n+b\n", omitted: null }],
}];

const record = {
  title: "T", summary: "S", unexplained: [],
  decisions: [
    { title: "One", actor: "you" as const, reason: "r", reasonSource: "prompt" as const,
      before: "a", after: "b", implementation: "matches" as const, hunks: ["h1"] },
    { title: "Two", actor: "agent" as const, reason: null, reasonSource: "none" as const,
      before: "a", after: "b", implementation: "diverges" as const, hunks: [] },
  ],
};

const PROBE = `
<div id="VERDICT"></div>
<script>
(function () {
  var panels = [].slice.call(document.querySelectorAll('.panel')).map(function (p) { return p.id; });
  function visible() {
    return panels.filter(function (id) {
      return getComputedStyle(document.getElementById(id)).display !== 'none';
    });
  }
  var lines = ['load=' + visible().join(',')];
  panels.forEach(function (id) {
    document.getElementById('tab-' + id.replace(/^p-/, '')).checked = true;
    lines.push(id + '=' + visible().join(','));
  });
  document.getElementById('VERDICT').textContent = lines.join(';');
})();
</script>`;

test.skipIf(!chrome)("a browser agrees that one tab means one visible panel", () => {
  const dir = mkdtempSync(join(tmpdir(), "rift-browser-"));
  try {
    const page = render(record, change).replace("</body>", `${PROBE}</body>`);
    const file = join(dir, "record.html");
    writeFileSync(file, page);

    const proc = spawnSync(chrome!, [
      "--headless", "--disable-gpu", "--no-sandbox", "--virtual-time-budget=4000",
      "--dump-dom", `file://${file}`,
    ], { encoding: "utf8", timeout: 90_000, maxBuffer: 1 << 28 });

    const verdict = /<div id="VERDICT">([^<]*)</.exec(proc.stdout ?? "")?.[1];
    expect(verdict).toBeTruthy();

    const seen = new Map(verdict!.split(";").map((pair) => {
      const at = pair.indexOf("=");
      return [pair.slice(0, at), pair.slice(at + 1)] as const;
    }));

    // One panel at rest, and selecting a tab shows that panel and no other.
    expect(seen.get("load")).toBe("p-states");
    for (const id of ["p-states", "p-you", "p-agent", "p-diff"]) {
      expect(seen.get(id)).toBe(id);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

test.skipIf(!chrome)("the browser also reproduces the bug this replaced", () => {
  // Without this, the test above could pass for the wrong reason. `hidden` really does lose
  // to an author display rule, and proving it keeps the check above honest.
  const dir = mkdtempSync(join(tmpdir(), "rift-browser-old-"));
  try {
    const file = join(dir, "old.html");
    writeFileSync(file, `<!doctype html><meta charset="utf-8">
<style>[role=tabpanel]{display:grid}</style>
<section role="tabpanel" id="p-a">A</section>
<section role="tabpanel" id="p-b" hidden>B</section>
<div id="VERDICT"></div>
<script>document.getElementById('VERDICT').textContent =
  ['p-a','p-b'].filter(function (i) {
    return getComputedStyle(document.getElementById(i)).display !== 'none';
  }).join(',');</script>`);

    const proc = spawnSync(chrome!, [
      "--headless", "--disable-gpu", "--no-sandbox", "--virtual-time-budget=3000",
      "--dump-dom", `file://${file}`,
    ], { encoding: "utf8", timeout: 90_000, maxBuffer: 1 << 28 });

    const verdict = /<div id="VERDICT">([^<]*)</.exec(proc.stdout ?? "")?.[1];
    expect(verdict).toBe("p-a,p-b");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
