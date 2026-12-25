// Thin typed fetch wrappers for our own API. Same-origin only.
import type {
  AgentKeyStatement,
  AgentSolanaDelegateStatement,
  ApprovalSignature,
  AttestationReport,
  SealedEnvelope,
  StrategyStatus,
} from "@shade/shared";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...init?.headers }, cache: "no-store" });
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!res.ok) throw new ApiError(res.status, body.error?.message ?? `Request failed (${res.status})`);
  return body as T;
}

const post = <T>(path: string, body: unknown) => call<T>(path, { method: "POST", body: JSON.stringify(body) });

export type ApprovalStatus = "pending" | "approved" | "rejected" | "executed" | "failed" | "expired";

export const api = {
  me: () => call<{ accountId: string | null; deposits: "live" | "mock" }>("/api/me"),
  challenge: () => post<{ nonce: string; message: string; recipient: string }>("/api/auth/challenge", {}),
  verify: (b: { accountId: string; publicKey: string; signature: string; nonce: string }) => post<{ accountId: string }>("/api/auth/verify", b),
  logout: () => post<{ ok: true }>("/api/auth/logout", {}),
  enclave: () =>
    call<{
      report: AttestationReport | null;
      updatedAt: number | null;
      agentKey: AgentKeyStatement | null;
      agentSolanaDelegate: AgentSolanaDelegateStatement | null;
    }>("/api/enclave"),
  strategies: () =>
    call<{ strategies: { id: string; kid: string; status: StrategyStatus; userEnvelope: SealedEnvelope; createdAt: number; updatedAt: number }[] }>("/api/strategies"),
  saveStrategy: (b: { id: string; envelope: SealedEnvelope; userEnvelope: SealedEnvelope }) => post<{ id: string }>("/api/strategies", b),
  setStrategyStatus: (id: string, status: StrategyStatus) => call<{ ok: true }>(`/api/strategies/${id}`, { method: "PATCH", body: JSON.stringify({ status }) }),
  deleteStrategy: (id: string) => call<{ ok: true }>(`/api/strategies/${id}`, { method: "DELETE" }),
  ackReceipts: (ids: string[]) => post<{ acked: number }>("/api/receipts/ack", { ids }),
  saveStrategyMemory: (id: string, envelope: SealedEnvelope) => call<{ ok: true }>(`/api/strategies/${id}/memory`, { method: "PUT", body: JSON.stringify({ envelope }) }),
  /** Forget: drops the long-term digest AND the enclave's short-term checkpoint. */
  forgetStrategyMemory: (id: string) => call<{ ok: true }>(`/api/strategies/${id}/memory`, { method: "DELETE" }),
  /** Restart: Forget, plus every approval and server-side receipt for this agent. Brief and levers stay. */
  restartStrategy: (id: string) => call<{ ok: true }>(`/api/strategies/${id}/restart`, { method: "POST" }),
  /** Clears the agent's finished approvals. Proposals still awaiting you stay. */
  clearApprovalHistory: (id: string) => call<{ ok: true; cleared: number }>(`/api/strategies/${id}/approvals`, { method: "DELETE" }),
  receipts: () => call<{ receipts: { id: string; strategyId: string; envelope: SealedEnvelope; attestationHash: string; createdAt: number }[] }>("/api/receipts"),
  snapshot: () => call<{ snapshot: { envelope: SealedEnvelope; updatedAt: number } | null }>("/api/snapshot"),
  approvals: () =>
    call<{ approvals: { id: string; strategyId: string; status: ApprovalStatus; envelope: SealedEnvelope; expiresAt: number; createdAt: number }[] }>("/api/approvals"),
  decide: (id: string, decision: "approve" | "reject", signed: ApprovalSignature | null) => post<{ ok: true }>(`/api/approvals/${id}`, { decision, signed }),
};
