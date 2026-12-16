export type FailureCode = "CLI_NOT_FOUND" | "CLI_INCOMPATIBLE" | "AUTH_REQUIRED" | "RATE_LIMITED"
  | "QUOTA_EXCEEDED" | "MODEL_UNAVAILABLE" | "SERVICE_OVERLOADED" | "ACP_DISCONNECTED"
  | "SESSION_FAILED" | "TOOL_FAILED" | "TIMEOUT";

export class AgyError extends Error {
  constructor(readonly code: FailureCode, message: string, readonly resetAt?: string, readonly rpcCode?: number) {
    super(`[${code}] ${message}${resetAt ? ` Reset: ${resetAt}` : ""}`);
    this.name = "AgyError";
  }
}

export function rpcError(error: any, method: string) {
  const { code, data } = error;
  const status = data?.status ?? code;
  const message = String(error.message ?? "Request failed");
  const detail = `${status} ${data?.code ?? ""} ${message}`.replaceAll("_", " ");
  let kind: FailureCode = method === "call" ? "TOOL_FAILED" : "SESSION_FAILED";
  if ((code === -32000 && method !== "call") || /\b401\b|unauthenticated|not (signed|logged) in|login required|auth(entication)? required/i.test(detail)) kind = "AUTH_REQUIRED";
  else if (/quota|usage limit/i.test(detail)) kind = "QUOTA_EXCEEDED";
  else if (/\b429\b|rate limit|resource exhausted/i.test(detail)) kind = "RATE_LIMITED";
  else if (/\b(503|529)\b|overloaded|service unavailable/i.test(detail)) kind = "SERVICE_OVERLOADED";
  else if (/model.*(unavailable|not found|unsupported)|unknown model/i.test(detail)) kind = "MODEL_UNAVAILABLE";
  const reset = data?.resetAt ?? data?.resetsAt;
  const resetAt = typeof reset === "string" && Number.isFinite(Date.parse(reset))
    ? new Date(reset).toISOString().replace(".000Z", "Z") : undefined;
  return new AgyError(kind, `${method}: ${message}${kind === "AUTH_REQUIRED" ? " Run agy login." : ""}`, resetAt, code);
}

export function spawnError(e: NodeJS.ErrnoException) {
  return e.code === "ENOENT" ? new AgyError("CLI_NOT_FOUND", "Install agy or check agyPath.") : e;
}
