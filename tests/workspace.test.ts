import { expect, test } from "bun:test";

test("the runtime, package manager, and CI use the same Bun version", async () => {
  const pinned = (await Bun.file(".bun-version").text()).trim();
  const manifest = await Bun.file("package.json").json();
  expect(Bun.version).toBe(pinned);
  expect(manifest.packageManager).toBe(`bun@${pinned}`);
});
