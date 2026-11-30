import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { objectFormatSchema, type RepositoryProbe } from "@rift/contracts";

const git = Bun.which("git");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function probe(cwd: string, option: string) {
  if (!git) throw new Error("Git is unavailable.");
  const proc = Bun.spawn(
    [git, "--no-pager", "--no-optional-locks", "rev-parse", option],
    {
      cwd,
      env: {
        LC_ALL: "C",
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 3000,
    },
  );
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of proc.stdout) {
    length += chunk.length;
    if (length > 8192) {
      proc.kill();
      await proc.exited;
      throw new Error("Git response exceeded the discovery limit.");
    }
    chunks.push(chunk);
  }
  if ((await proc.exited) !== 0)
    throw new Error("Git repository discovery failed.");
  return decoder.decode(Buffer.concat(chunks)).replace(/\n$/, "");
}

export async function directoryIdentity(path: string) {
  const info = await stat(path, { bigint: true });
  if (!info.isDirectory()) throw new Error("Git directory is unavailable.");
  return `${info.dev}:${info.ino}`;
}

export async function inspectRepository(
  directory: string,
): Promise<RepositoryProbe> {
  if (!isAbsolute(directory))
    throw new Error("Repository registration requires an absolute path.");
  const cwd = await realpath(directory);
  const [common, format, bare] = await Promise.all([
    probe(cwd, "--git-common-dir"),
    probe(cwd, "--show-object-format"),
    probe(cwd, "--is-bare-repository"),
  ]);
  const commonDir = await realpath(
    isAbsolute(common) ? common : `${cwd}/${common}`,
  );
  const commonIdentity = await directoryIdentity(commonDir);
  const objectFormat = objectFormatSchema.parse(format);
  const repository = { commonDir, commonIdentity, objectFormat };
  if (bare === "true") return { ...repository, worktree: null };
  const [root, gitDir] = await Promise.all([
    probe(cwd, "--show-toplevel"),
    probe(cwd, "--absolute-git-dir"),
  ]);
  return {
    ...repository,
    worktree: {
      root: await realpath(root),
      gitDirIdentity: await directoryIdentity(gitDir),
    },
  };
}

export { freezeCommitted } from "./committed";

export { freezeMutable } from "./mutable";
