import {
  type Discovery,
  type CaptureRequest, captureSchema, frozenSchema, targetIdSchema,
  type AddFindingsInput,
  addFindingsSchema,
  evidenceListSchema,
  evidenceSchema,
  type FindingStatus,
  findingSchema,
  findingsResultSchema,
  attributionDetailSchema,
  type AttributionOverride,
  attributionOverrideSchema,
  evalListSchema,
  evalStateSchema,
  type SubmitScores,
  submitScoresSchema,
  type SessionAdapter,
  importResultSchema,
  importSessionSchema,
  sessionSourceListSchema,
  healthProofSchema,
  handshakeMessage,
  registerRepoSchema,
  registrationSchema,
  reviewRunSchema,
  reviewStateSchema,
  targetPageSchema,
} from "@rift/contracts";

export class RiftError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RiftError";
  }
}

async function failureCode(response: Response) {
  const result = await response.json().catch(() => null);
  return result && typeof result.code === "string" ? result.code : `http_${response.status}`;
}

async function reviewRequest(port: number, token: string, path: string, failure: string, init: RequestInit = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/reviews${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const code = await failureCode(response);
    throw new RiftError(code, `${failure} (${code}).`);
  }
  return response.json();
}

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
  if (response.status === 422) throw new RiftError("repository_unavailable", "Could not find a Git repository at that path.");
  if (response.status === 404)
    throw new RiftError("unsupported_daemon", "The running daemon does not support registration. Run rift daemon stop and retry.");
  if (!response.ok) throw new RiftError(`http_${response.status}`, `Repository registration failed (HTTP ${response.status}).`);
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
    const code = await failureCode(response);
    throw new RiftError(code, `Comparison failed (${code}).`);
  }
  return frozenSchema.parse(await response.json());
}

export async function startReview(port: number, token: string, targetId: string) {
  return reviewRunSchema.parse(await reviewRequest(port, token, "", "Starting the review failed", {
    method: "POST", body: JSON.stringify({ targetId: targetIdSchema.parse(targetId) }),
  }));
}

export async function getReview(port: number, token: string, reviewId: string) {
  return reviewStateSchema.parse(await reviewRequest(port, token, `/${targetIdSchema.parse(reviewId)}`, "Reading the review failed"));
}

export async function getReviewEvidence(port: number, token: string, reviewId: string) {
  return evidenceListSchema.parse(
    await reviewRequest(port, token, `/${targetIdSchema.parse(reviewId)}/evidence`, "Reading the retained evidence failed"));
}

export async function getEvidence(port: number, token: string, reviewId: string, citationId: string) {
  return evidenceSchema.parse(await reviewRequest(port, token,
    `/${targetIdSchema.parse(reviewId)}/evidence/${targetIdSchema.parse(citationId)}`, "Reading the citation failed"));
}

export async function listEvals(port: number, token: string, reviewId: string) {
  return evalListSchema.parse(
    await reviewRequest(port, token, `/${targetIdSchema.parse(reviewId)}/evals`, "Listing evals failed"));
}

export async function submitScores(port: number, token: string, reviewId: string, input: SubmitScores) {
  return evalStateSchema.parse(await reviewRequest(port, token, `/${targetIdSchema.parse(reviewId)}/scores`,
    "Submitting scores failed", { method: "POST", body: JSON.stringify(submitScoresSchema.parse(input)) }));
}

export async function addFindings(port: number, token: string, reviewId: string, input: AddFindingsInput) {
  return findingsResultSchema.parse(await reviewRequest(port, token, `/${targetIdSchema.parse(reviewId)}/findings`,
    "Recording findings failed", { method: "POST", body: JSON.stringify(addFindingsSchema.parse(input)) }));
}

export async function updateFinding(port: number, token: string, reviewId: string, findingId: string, status: FindingStatus) {
  return findingSchema.parse(await reviewRequest(port, token,
    `/${targetIdSchema.parse(reviewId)}/findings/${targetIdSchema.parse(findingId)}`, "Updating the finding failed",
    { method: "PATCH", body: JSON.stringify({ status }) }));
}

export async function setAttribution(port: number, token: string, reviewId: string, claimId: string, override: AttributionOverride) {
  return attributionDetailSchema.parse(await reviewRequest(port, token,
    `/${targetIdSchema.parse(reviewId)}/attribution/${targetIdSchema.parse(claimId)}`, "Setting the attribution failed",
    { method: "PATCH", body: JSON.stringify(attributionOverrideSchema.parse(override)) }));
}

async function sessionRequest(port: number, token: string, path: string, failure: string, init: RequestInit = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/sessions${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    const code = await failureCode(response);
    throw new RiftError(code, `${failure} (${code}).`);
  }
  return response.json();
}

export async function importSource(port: number, token: string,
  input: { repositoryId: string; root: string; path: string; adapter: SessionAdapter }) {
  return importResultSchema.parse(await sessionRequest(port, token, "", "Importing the session source failed", {
    method: "POST", body: JSON.stringify(importSessionSchema.parse(input)),
  }));
}

export async function listSources(port: number, token: string, repositoryId: string) {
  return sessionSourceListSchema.parse(await sessionRequest(port, token,
    `?repository=${targetIdSchema.parse(repositoryId)}`, "Listing session sources failed"));
}

export async function forgetSource(port: number, token: string, repositoryId: string, id: string) {
  return sessionRequest(port, token,
    `/${targetIdSchema.parse(id)}?repository=${targetIdSchema.parse(repositoryId)}`, "Forgetting the source failed",
    { method: "DELETE" });
}

export async function listTargets(port: number, token: string, filter: { before?: string; repository?: string } = {}) {
  const query = new URLSearchParams();
  if (filter.before) query.set("before", targetIdSchema.parse(filter.before));
  if (filter.repository) query.set("repository", targetIdSchema.parse(filter.repository));
  const suffix = query.size ? `?${query}` : "";
  return targetPageSchema.parse(await reviewRequest(port, token, `/targets${suffix}`, "Listing reviews failed"));
}
