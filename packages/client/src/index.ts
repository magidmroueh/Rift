import {
  type Discovery,
  type CaptureRequest, captureSchema, frozenSchema, targetIdSchema,
  healthProofSchema,
  handshakeMessage,
  registerRepoSchema,
  registrationSchema,
  reviewRunSchema,
} from "@rift/contracts";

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

export async function registerRepo(directory: string, port: number, token: string) {
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/repos`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(registerRepoSchema.parse({ directory })),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 422) throw new Error("Could not find a Git repository at that path.");
  if (response.status === 404)
    throw new Error("The running daemon does not support registration. Run rift daemon stop and retry.");
  if (!response.ok) throw new Error(`Repository registration failed (HTTP ${response.status}).`);
  return registrationSchema.parse(await response.json());
}

export async function comparisonRequest(port: number, token: string, target: string | CaptureRequest) {
  const read = typeof target === "string";
  const path = read ? "/" + targetIdSchema.parse(target) : "";
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/targets${path}`, {
    method: read ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(read ? {} : { body: JSON.stringify(captureSchema.parse(target)) }),
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    const code = result && typeof result.code === "string" ? result.code : `HTTP ${response.status}`;
    throw new Error(`Comparison failed (${code}).`);
  }
  return frozenSchema.parse(await response.json());
}

export async function startReview(port: number, token: string, targetId: string) {
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/reviews`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ targetId: targetIdSchema.parse(targetId) }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    const code = result && typeof result.code === "string" ? result.code : `HTTP ${response.status}`;
    throw new Error(`Starting the review failed (${code}).`);
  }
  return reviewRunSchema.parse(await response.json());
}
