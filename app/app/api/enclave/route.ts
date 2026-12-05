// The enclave's attestation report (as the agent last pushed it) and, when signed in, the
// enclave-signed agent key for this account. The browser verifies both itself. This route only
// relays them, and could not forge either.
import { connection } from "next/server";
import { handle, json } from "@/lib/server/http";
import { currentAccount } from "@/lib/server/session";
import { getAgentFunctionKeys, getAgentKey, getEnclaveReport } from "@/lib/server/store";

export const GET = handle(async () => {
  await connection();
  const enclave = getEnclaveReport();
  const accountId = await currentAccount();
  return json({
    report: enclave?.report ?? null,
    updatedAt: enclave?.updatedAt ?? null,
    agentKey: accountId ? getAgentKey(accountId) : null,
    // Testnet mode: scoped per-contract keys, for the setup step that registers them.
    agentFunctionKeys: accountId ? getAgentFunctionKeys(accountId) : [],
  });
});
