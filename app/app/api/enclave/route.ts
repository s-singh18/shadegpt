// The enclave's attestation report (as the agent last pushed it) and, when signed in, the
// enclave-signed agent key for this account. The browser verifies both itself. This route only
// relays them, and could not forge either.
import { connection } from "next/server";
import { handle, json } from "@/lib/server/http";
import { currentAccount } from "@/lib/server/session";
import { getAgentFunctionKeys, getAgentKey, getAgentTradingKey, getEnclaveReport, getRecoveryAuthKid } from "@/lib/server/store";

export const GET = handle(async () => {
  await connection();
  const enclave = getEnclaveReport();
  const accountId = await currentAccount();
  return json({
    report: enclave?.report ?? null,
    updatedAt: enclave?.updatedAt ?? null,
    agentKey: accountId ? getAgentKey(accountId) : null,
    // Legacy: the per-contract function-call keys. Kept until nothing reads them.
    agentFunctionKeys: accountId ? getAgentFunctionKeys(accountId) : [],
    // Testnet mode: the agent's full-access key; its implicit account is the trading account.
    agentTradingKey: accountId ? getAgentTradingKey(accountId) : null,
    // Which enclave key the user's recovery authorization is sealed to (null: none yet).
    recoveryAuthKid: accountId ? getRecoveryAuthKid(accountId) : null,
  });
});
