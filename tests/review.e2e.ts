import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonFixture } from "./daemon-fixture";

function fixtureGit(cwd: string) {
  return (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Rift", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "pipe", "pipe"] },
    ).toString().trim();
}

/** Observations sit behind a disclosure now that the verdict leads the page. */
async function showObservations(page: import("@playwright/test").Page) {
  // The panel is rendered after the review loads, so wait for it before opening.
  await page.locator("details.observations").waitFor();
  await page.evaluate(() => {
    const panel = document.querySelector("details.observations");
    if (panel) (panel as HTMLDetailsElement).open = true;
  });
}

test("rift review lands on the staged changes in the browser, keeps a stale draft visible, and reopens after restart", async ({ browser }) => {
  test.setTimeout(90_000);
  const root = mkdtempSync(join(tmpdir(), "rift-review-e2e-"));
  const fixture = await daemonFixture();
  const git = fixtureGit(root);
  const context = await browser.newContext();
  try {
    git("init", "-qb", "main");
    writeFileSync(join(root, "a"), "base\n");
    git("add", "a");
    git("commit", "-qm", "base");
    git("checkout", "-qb", "side");
    writeFileSync(join(root, "side"), "side\n");
    git("add", "side");
    git("commit", "-qm", "side");
    git("checkout", "-q", "main");
    writeFileSync(join(root, "main"), "main\n");
    git("add", "main");
    git("commit", "-qm", "main");
    git("merge", "--no-ff", "--no-edit", "-q", "side");
    const linked = join(root, "linked");
    git("worktree", "add", "-qb", "feature", linked);
    const branch = fixtureGit(linked);
    writeFileSync(join(linked, "a"), "index\n");
    branch("add", "a");
    writeFileSync(join(linked, "a"), "working\n");
    const indexPath = branch("rev-parse", "--path-format=absolute", "--git-path", "index");
    const source = () => [branch("show-ref"), readFileSync(indexPath).toString("hex"), readFileSync(join(linked, "a"), "utf8")];
    const before = source();

    const staged = JSON.parse(await fixture.cli("review", "--directory", linked, "--staged", "--json"));
    expect(staged.review.targetId).toBe(staged.target.id);
    const url = new URL(await fixture.cli("review", "--directory", root, "--commit", "HEAD", "--parent", "2", "--print-url"));
    expect(url.searchParams.get("review")).not.toBe(staged.review.id);

    const page = await context.newPage();
    await page.goto(url.href);
    await expect(page).toHaveURL(`${url.origin}/?review=${url.searchParams.get("review")}`);
    await expect(page.getByRole("heading", { name: "Offline review" })).toBeVisible();
    // The verdict leads the page and nothing has been scored yet.
    const verdict = page.getByRole("region", { name: "Verdict" });
    await expect(verdict.locator(".verdict-state")).toHaveText("Waiting for scores");
    await expect(page.getByRole("region", { name: "Evals" }).getByText("correctness")).toBeVisible();
    await showObservations(page);
    await expect(page.getByRole("button", { name: "Added main · line 1" })).toBeVisible();
    await page.getByRole("link", { name: "All reviews" }).click();
    await expect(page.getByRole("heading", { name: "Reviews" })).toBeVisible();
    await expect(page.getByText("Commit · " + root.split("/").pop())).toBeVisible();
    const row = page.locator(".targets li", { hasText: staged.target.id });
    await expect(row.getByText("Staged changes", { exact: false })).toBeVisible();
    await row.getByRole("link", { name: "Open review" }).click();
    await expect(page).toHaveURL(`${url.origin}/?review=${staged.review.id}`);
    await showObservations(page);
    const reviewId = new URL(page.url()).searchParams.get("review")!;
    await expect(page.getByRole("heading", { name: "Offline review" })).toBeVisible();
    const claim = page.getByRole("button", { name: "Modified a · line 1" });
    await claim.click();
    const evidence = page.getByRole("region", { name: "Retained evidence" });
    await expect(evidence.getByRole("heading", { name: "a", level: 3 })).toBeVisible();
    await expect(evidence.locator("pre")).toContainText("+index");
    await expect(evidence.locator("pre")).not.toContainText("+working");
    const attribution = evidence.locator(".attribution");
    await expect(attribution).toContainText("no approved session source covers these lines");
    await attribution.getByRole("button", { name: "Mark manual" }).click();
    await expect(attribution).toContainText("Manual set by hand");
    await expect(page.getByRole("button", { name: "Modified a · line 1" })).toContainText("Manual");
    await evidence.getByRole("button", { name: "Cite in draft" }).click();
    await expect(page.getByText("Cited evidence · Modified a · line 1")).toBeVisible();
    await page.getByLabel("Review notes").fill("The staged change looks right.");
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Saved locally · revision 1")).toBeVisible();

    const statement = "The staged line replaces base without a test.";
    const recorded = await page.evaluate(async ({ id, statement }) => {
      const state = await (await fetch(`/api/v1/reviews/${id}`)).json();
      const response = await fetch(`/api/v1/reviews/${id}/findings`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ author: "fixture agent", findings: [{
          severity: "high", statement, suggestion: "Add a regression test for a.", citations: [state.claims[0].id],
        }] }),
      });
      return response.status;
    }, { id: reviewId, statement });
    expect(recorded).toBe(200);
    await page.reload();
    await showObservations(page);
    await expect(page.getByRole("heading", { name: "Findings · 1 open of 1" })).toBeVisible();
    const finding = page.locator(".finding", { hasText: statement });
    await expect(finding.getByText("High")).toBeVisible();
    await expect(finding.getByText("Suggested · Add a regression test for a.")).toBeVisible();
    await expect(finding.getByText("fixture agent", { exact: false })).toBeVisible();
    await finding.getByRole("button", { name: "Show evidence" }).click();
    await expect(evidence.locator("pre")).toContainText("+index");
    await expect(page.getByRole("button", { name: "Modified a · line 1" })).toHaveAttribute("aria-current", "true");
    await finding.getByRole("button", { name: "Dismiss" }).click();
    await expect(finding.getByText("dismissed")).toBeVisible();
    await expect(finding.getByRole("button", { name: "Reopen" })).toBeVisible();

    const other = await context.newPage();
    await other.goto(`${url.origin}/?review=${reviewId}`);
    await expect(other.getByLabel("Review notes")).toHaveValue("The staged change looks right.");
    await other.getByLabel("Review notes").fill("Second editor rewrote the notes.");
    await other.getByRole("button", { name: "Save draft" }).click();
    await expect(other.getByText("Saved locally · revision 2")).toBeVisible();
    await other.close();

    await page.getByLabel("Review notes").fill("First editor added a stale follow-up.");
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Another editor saved a newer revision", { exact: false })).toBeVisible();
    await expect(page.getByLabel("Review notes")).toHaveValue("First editor added a stale follow-up.");
    await expect(page.locator(".conflict pre")).toHaveText("Second editor rewrote the notes.");
    await page.getByRole("button", { name: "Use saved draft" }).click();
    await expect(page.getByLabel("Review notes")).toHaveValue("Second editor rewrote the notes.");
    expect(source()).toEqual(before);

    branch("commit", "-qam", "advance HEAD");
    await fixture.cli("daemon", "stop");
    const reopened = new URL(await fixture.cli("open", reviewId, "--print-url"));
    expect(reopened.searchParams.get("review")).toBe(reviewId);
    await page.goto(`${reopened.origin}/?review=${reviewId}`);
    await expect(page.getByText("to connect this browser", { exact: false })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Offline review" })).toHaveCount(0);
    await page.goto(reopened.href);
    await expect(page).toHaveURL(`${reopened.origin}/?review=${reviewId}`);
    await showObservations(page);
    await expect(page.getByRole("heading", { name: "Offline review" })).toBeVisible();
    await expect(page.getByLabel("Review notes")).toHaveValue("Second editor rewrote the notes.");
    await expect(page.getByText("Cited evidence · Modified a · line 1")).toBeVisible();
    await page.getByRole("button", { name: "Modified a · line 1" }).click();
    await expect(evidence.locator("pre")).toContainText("+index");
    await expect(page.getByRole("link", { name: "All reviews" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Findings · 0 open of 1" })).toBeVisible();
    await expect(page.locator(".finding", { hasText: statement }).getByText("dismissed")).toBeVisible();
    await expect(page.getByText("First review of this kind for the repository.")).toBeVisible();

    writeFileSync(join(linked, "a"), "working again\n");
    branch("add", "a");
    const next = new URL(await fixture.cli("review", "--directory", linked, "--staged", "--print-url"));
    expect(next.searchParams.get("review")).not.toBe(reviewId);
    await page.goto(next.href);
    await showObservations(page);
    const delta = page.getByRole("region", { name: "Since the previous review" });
    await expect(delta.getByText("0 unchanged · 1 new · 1 gone · 0 finding(s) carried forward · 0 stale", { exact: false })).toBeVisible();
    await expect(delta.getByRole("link", { name: "previous review" })).toHaveAttribute("href", `/?review=${reviewId}`);
    await expect(delta.getByText("Modified a · line 1")).toBeVisible();
    await expect(page.getByRole("button", { name: "Modified a · line 1" })).toContainText("new");
    // The override follows the observation identity, so the renamed-but-identical hunk keeps it.
    await expect(page.locator(".claims button", { hasText: "Added a" })).toHaveCount(0);
  } finally {
    await context.close();
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});
