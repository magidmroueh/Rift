import { bootstrapSchema, type Discovery } from "@rift/contracts";

export async function signInUrl(daemon: Discovery, token: string, reviewId?: string) {
  const origin = `http://127.0.0.1:${daemon.port}`;
  const response = await fetch(`${origin}/api/v1/daemon/bootstrap`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw new Error("Rift could not create a browser sign-in link.");
  const bootstrap = bootstrapSchema.parse(await response.json());
  return `${origin}/${reviewId ? "?review=" + reviewId : ""}#bootstrap=${bootstrap.token}`;
}

export async function launchBrowser(url: string) {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const browser = Bun.spawn([opener, url], { stdout: "ignore", stderr: "ignore" });
  if (await browser.exited)
    throw new Error("Rift could not launch a browser. Use --print-url and open the link yourself.");
}
