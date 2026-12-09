"use client";
// Sending the agent's trading account back to you.
//
// Your wallet cannot sign for the trading account — it is an implicit account whose keys are the
// enclave's and your recovery key, and a website cannot ask a wallet to use the latter. So the
// agent does it, on a NEP-413 request you sign here. See lib/client/withdraw.ts.
//
// The destination is inside the message you sign, so there is no "withdraw to" field here. It is
// your account or nothing.
//
// The sweep takes two or three of the agent's runs: unwrap wrapped NEAR, send USDC, send native
// NEAR. Each step is read from the chain first, so a stalled withdrawal resumes rather than
// restarting, and that is why this shows progress rather than one spinner.
import { useEffect, useState } from "react";
import { TESTNET_TOKENS, WITHDRAW_NEAR_FLOOR } from "@shade/shared";
import { api } from "@/lib/client/api";
import { useAccountHoldings } from "@/lib/client/hooks";
import { RPC_URL, type SetupStatus, planOwnerUsdcRegistration } from "@/lib/client/testnetSetup";
import { requestWithdraw } from "@/lib/client/withdraw";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, InfoTip, Modal, Pill, fmtUnits } from "../ui";
import { MASK } from "./Holdings";
import { chainAmounts } from "./ChainHoldings";
import { useSharedTestnetSetup } from "./TestnetSetupProvider";

type Status = { requestId: string; status: string; note: string; updatedAt: number } | null;

export function WithdrawCard({ flat, hidden = false }: { flat?: boolean; hidden?: boolean }) {
  const { accountId, enclavePubKey, requireWallet } = useApp();
  const { data: status, reload } = useSharedTestnetSetup();
  const { data: holdings } = useAccountHoldings(RPC_URL, status?.exists ? status.tradingAccountId : null);
  const [withdrawal, setWithdrawal] = useState<Status>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Poll the agent's progress while a withdrawal is open. The row is deleted once it is done, so
  // null after a pending one means finished, not "never asked".
  useEffect(() => {
    let live = true;
    const read = () =>
      api
        .withdrawStatus()
        .then((r) => live && setWithdrawal(r.withdrawal))
        .catch(() => {});
    read();
    const t = setInterval(read, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  if (!status) return null;

  const amounts = chainAmounts(holdings);
  const near = amounts.NEAR;
  const usdc = amounts.USDC;
  const sweepable = near === null || usdc === null ? null : Math.max(0, near - WITHDRAW_NEAR_FLOOR);
  const empty = near !== null && usdc !== null && near <= WITHDRAW_NEAR_FLOOR && usdc <= 0;
  const needsUsdcRegistration = (usdc ?? 0) > 0 && !status.ownerUsdcRegistered;
  const pending = withdrawal?.status === "pending";

  async function step(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const register = () =>
    step(async () => {
      if (!accountId) return;
      const w = await requireWallet();
      await w.runSetup(planOwnerUsdcRegistration(accountId));
      await reload();
    });

  const withdraw = (s: SetupStatus) =>
    step(async () => {
      const w = await requireWallet();
      if (!accountId || !enclavePubKey) throw new Error("The enclave isn't verified. Reload and try again.");
      await requestWithdraw({
        wallet: w,
        accountId,
        tradingAccountId: s.tradingAccountId,
        enclavePubKey,
        ownerFullAccessKeys: s.ownerFullAccessKeys,
      });
      setConfirming(false);
      const r = await api.withdrawStatus();
      setWithdrawal(r.withdrawal);
    });

  const body = (
    <div className="space-y-3">
      <p className="text-xs text-dim">
        The agent sends everything in the trading account back to <span className="font-mono text-accent">{accountId}</span> and nowhere else — the destination is inside the
        message you sign.
        <InfoTip label="About withdrawing">
          <span className="block">
            Your wallet can&apos;t sign for the trading account, so the agent does it on your signed request. It takes two or three of the agent&apos;s runs: wrapped NEAR is
            unwrapped, then USDC is sent, then NEAR.
          </span>
          <span className="block">
            About {WITHDRAW_NEAR_FLOOR} NEAR stays behind to keep the account alive and pay the gas for the sweep, so you can fund it again later without setting it up from
            scratch.
          </span>
          <span className="block">
            Your agents keep running. They&apos;ll find a near-zero balance and hold until you fund the account again — withdrawing doesn&apos;t pause them.
          </span>
          <span className="block">
            If the agent never runs (a lost or upgraded enclave), your recovery key is still on the account: you can move the funds yourself with near-cli-rs, without us.
          </span>
        </InfoTip>
      </p>

      {status.exists && (
        <ul className="divide-y divide-line text-xs">
          <li className="flex justify-between py-1">
            <span className="text-faint">NEAR to send</span>
            <span>{hidden ? MASK : sweepable === null ? "—" : `${fmtUnits(sweepable)} NEAR`}</span>
          </li>
          <li className="flex justify-between py-1">
            <span className="text-faint">USDC to send</span>
            <span>{hidden ? MASK : usdc === null ? "—" : `${fmtUnits(usdc)} USDC`}</span>
          </li>
          <li className="flex justify-between py-1">
            <span className="text-faint">Stays behind</span>
            <span className="text-dim">{WITHDRAW_NEAR_FLOOR} NEAR</span>
          </li>
        </ul>
      )}

      {withdrawal && (
        <p className="text-xs" data-testid="withdraw-status">
          <Pill tone={withdrawal.status === "failed" ? "warn" : "dim"}>{withdrawal.status}</Pill> <span className="text-dim">{withdrawal.note || "Waiting for the agent."}</span>
        </p>
      )}

      {needsUsdcRegistration && (
        <div className="space-y-2">
          <p className="text-xs text-dim">
            Your account isn&apos;t registered on the {LABEL_USDC}, so it can&apos;t receive USDC yet. Registering is a one-off storage deposit you pay, on your own account.
          </p>
          <Button variant="ghost" disabled={busy} onClick={register}>
            {busy ? "…" : "Register my account for USDC"}
          </Button>
        </div>
      )}

      {!status.exists ? (
        <p className="text-xs text-faint">There is no trading account yet, so there is nothing to withdraw.</p>
      ) : empty && !pending ? (
        <p className="text-xs text-faint">Nothing to withdraw: the account holds only the {WITHDRAW_NEAR_FLOOR} NEAR kept back to keep it alive.</p>
      ) : (
        <Button variant="primary" disabled={busy || pending || needsUsdcRegistration} onClick={() => setConfirming(true)} data-testid="withdraw-button">
          {pending ? "Withdrawal in progress…" : "Withdraw everything"}
        </Button>
      )}

      <ErrorNote error={error} />
    </div>
  );

  return (
    <>
      {flat ? body : <Card title="Withdraw">{body}</Card>}
      <Modal open={confirming} title="Withdraw everything?" onClose={() => setConfirming(false)}>
          <div className="space-y-3 text-xs">
            <p>
              Everything in the trading account goes back to <span className="font-mono text-accent">{accountId}</span>:{" "}
              {hidden ? MASK : `${sweepable === null ? "—" : fmtUnits(sweepable)} NEAR and ${usdc === null ? "—" : fmtUnits(usdc)} USDC`}.
            </p>
            <p className="text-dim">
              About {WITHDRAW_NEAR_FLOOR} NEAR stays behind so the account survives and can be funded again. The agent does this over its next two or three runs, so the money
              arrives in stages.
            </p>
            <p className="text-dim">Your agents keep running and will hold on a near-zero balance until you fund the account again.</p>
            <div className="flex gap-2">
              <Button variant="primary" disabled={busy} onClick={() => withdraw(status)} data-testid="withdraw-confirm">
                {busy ? "Signing…" : "Sign the request"}
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
            <ErrorNote error={error} />
          </div>
      </Modal>
    </>
  );
}

const LABEL_USDC = `testnet USDC token (${TESTNET_TOKENS.USDC.tokenId})`;
