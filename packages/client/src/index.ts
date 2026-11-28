import { type Discovery, healthProofSchema, handshakeMessage } from "@rift/contracts";

export async function daemonIsReady(discovery: Discovery, token: string) {
  try {
    const challenge = crypto.randomUUID();
    const response = await fetch(`http://127.0.0.1:${discovery.port}/healthz`, {
      headers: {
        "x-rift-challenge": challenge,
        "x-rift-instance": discovery.instanceId,
      },
      redirect: "error",
      signal: AbortSignal.timeout(750),
    });
    if (!response.ok) return false;
    const health = healthProofSchema.parse(await response.json());
    if (
      health.instanceId !== discovery.instanceId ||
      health.pid !== discovery.pid
    )
      return false;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(token),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const signature = Uint8Array.from(health.proof.match(/../g) ?? [], (part) =>
      Number.parseInt(part, 16),
    );
    return crypto.subtle.verify(
      "HMAC",
      key,
      signature,
      encoder.encode(handshakeMessage(health, challenge)),
    );
  } catch {
    return false;
  }
}
