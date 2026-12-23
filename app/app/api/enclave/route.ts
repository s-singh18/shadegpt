// The enclave's attestation report (as the agent last pushed it) and, when signed in, the
// enclave-signed statements for this account. The browser verifies them itself. This route only
// relays them, and could not forge any of them.
import { connection } from "next/server";
import { handle, json } from "@/lib/server/http";
import { currentAccount } from "@/lib/server/session";
import { getAgentKey, getAgentSolanaDelegate, getEnclaveReport } from "@/lib/server/store";

export const GET = handle(async () => {
  await connection();
  const enclave = getEnclaveReport();
  const accountId = await currentAccount();
  return json({
    report: enclave?.report ?? null,
    updatedAt: enclave?.updatedAt ?? null,
    agentKey: accountId ? getAgentKey(accountId) : null,
    // The enclave's delegate key for this account's vault: what the owner names on chain.
    agentSolanaDelegate: accountId ? getAgentSolanaDelegate(accountId) : null,
  });
});
