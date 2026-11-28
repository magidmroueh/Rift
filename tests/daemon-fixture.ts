import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function daemonFixture() {
  const directory = await mkdtemp(join(tmpdir(), "rift-test-"));
  async function cli(...args: string[]) {
    const { stdout } = await run("bun", ["apps/cli/src/index.ts", ...args], {
      env: { ...process.env, RIFT_DATA_DIR: directory },
    });
    return stdout.trim();
  }
  return {
    cli,
    directory,
    async close() {
      await cli("daemon", "stop");
      await rm(directory, { force: true, recursive: true });
    },
  };
}
