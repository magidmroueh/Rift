import { join } from "node:path";
import { daemonIsReady } from "@rift/client";
import { discoverySchema, tokenSchema } from "@rift/contracts";
import { daemonEntrypoint, dataDirectory } from "@rift/daemon";

export async function discover() {
  try {
    const daemon = discoverySchema.parse(
      await Bun.file(join(dataDirectory, "daemon.json")).json(),
    );
    const token = tokenSchema.parse(
      await Bun.file(join(dataDirectory, daemon.credentialRef)).text(),
    );
    if (await daemonIsReady(daemon, token)) return { daemon, token };
  } catch {
    // Discovery can be absent or replaced while a daemon is starting.
  }
}

export async function ensureDaemon() {
  const current = await discover();
  if (current) return current;
  const child = Bun.spawn([process.execPath, daemonEntrypoint], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  let ownsDaemon = false;
  try {
    const deadline = Date.now() + 5000;
    do {
      const ready = await discover();
      if (ready) {
        ownsDaemon = ready.daemon.pid === child.pid;
        return ready;
      }
      await Bun.sleep(75);
    } while (Date.now() < deadline);
    throw new Error("Rift could not start or connect to the local daemon.");
  } finally {
    if (ownsDaemon) {
      child.unref();
    } else {
      // Reap our contender before returning the verified winner to the caller.
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await child.exited;
    }
  }
}
