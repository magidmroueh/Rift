import { expect, test } from "@playwright/test";
import { daemonFixture } from "./daemon-fixture";

test("opens an authenticated local dashboard and clears the token from the URL", async ({
  page,
}) => {
  const { cli, close } = await daemonFixture();
  try {
    const url = new URL(await cli("open", "--print-url"));
    await page.goto(url.origin);
    await expect(
      page.getByText("to connect this browser", { exact: false }),
    ).toBeVisible();
    await page.goto("about:blank");

    await page.goto(url.href);
    await expect(
      page.getByRole("heading", { name: "Local daemon connected" }),
    ).toBeVisible();
    await expect(page).toHaveURL(`${url.origin}/`);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Local daemon connected" }),
    ).toBeVisible();
  } finally {
    await close();
  }
});
