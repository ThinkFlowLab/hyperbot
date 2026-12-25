export type HealthProbeBody = { status: "ok" } | { status: "ready" } | { status: "not_ready" };

/** Probe responses carry only a status word, so unauthenticated callers learn nothing about the deployment. */
export function livenessBody(): { status: "ok" } {
  return { status: "ok" };
}

export function readinessResponse(ready: boolean): { code: 200 | 503; body: { status: "ready" | "not_ready" } } {
  return ready ? { code: 200, body: { status: "ready" } } : { code: 503, body: { status: "not_ready" } };
}
