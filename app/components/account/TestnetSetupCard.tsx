"use client";
// One-time setup of the agent's trading account on NEAR testnet.
//
// The agent trades from an account you fund, never from your own: the NEAR-implicit account of
// the enclave's trading key for you. Funding it creates it, so your wallet only ever signs a
// Transfer, storage_deposit calls, and one message — no CreateAccount or AddKey, which wallets
// refuse for a website. The agent then adds the key that signed that message as your recovery
// key, so you can always recover the funds without it. Only after that key is verified on chain does this
// card offer to fund the account with trading capital. See lib/client/testnetSetup.ts.
//
// We only show an account whose enclave statement verified against an attested report
// (Providers / acceptTradingKey). Without that, our server could name an account of its own.
import { type ReactNode, useState } from "react";
import { TESTNET_ASSETS, TESTNET_TOKENS, type TestnetAsset, fromUnits } from "@shade/shared";
import { useSharedTestnetSetup } from "./TestnetSetupProvider";
import { authorizeRecovery } from "@/lib/client/recovery";
import {
  ACTIVATION_NEAR,
  DEFAULT_FUNDING_NEAR,
  MIN_FUNDING_NEAR,
  type SetupStatus,
  planActivation,
  explorerAccountUrl,
  planAssetFunding,
  planSwapNearForUsdc,
  readOwnUsdc,
  quoteNearForUsdc,
  readSetupStatus,
  waitForAccount,
  RPC_URL,
} from "@/lib/client/testnetSetup";
import { NEAR_NETWORK } from "@/lib/client/wallet";
import { useApp } from "../Providers";
import { MASK } from "./Holdings";
import { TradingHoldings } from "./TradingHoldings";
import { Button, Card, ErrorNote, InfoTip, Mono, Pill, fmtUnits } from "../ui";

export { RPC_URL };

const LABELS: Record<string, string> = {
  [TESTNET_TOKENS.NEAR.tokenId]: "wNEAR token",
  [TESTNET_TOKENS.USDC.tokenId]: "testnet USDC token",
};

/** After sending the activation transfer, don't offer it again for this long: finality lags. */
const RESEND_GUARD_MS = 90_000;

function Step({
  done,
  active,
  children,
}: {
  done: boolean;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <li className="relative flex flex-wrap items-center gap-2">
      {done ? (
        <Pill tone="good">✓</Pill>
      ) : active ? (
        <Pill tone="warn">now</Pill>
      ) : (
        <Pill tone="dim">later</Pill>
      )}
      {children}
    </li>
  );
}

export function TestnetSetupCard({ flat, hidden = false }: { flat?: boolean; hidden?: boolean }) {
  const {
    accountId,
    enclave,
    enclaveOk,
    enclavePubKey,
    requireWallet,
    refreshEnclave,
  } = useApp();
  const { data: status, error: loadError, reload } = useSharedTestnetSetup();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fundAsset, setFundAsset] = useState<TestnetAsset>("NEAR");
  const [funding, setFunding] = useState(String(DEFAULT_FUNDING_NEAR));
  // Set when the activation transfer goes out, cleared by a timer: finality lags the wallet.
  const [recentlySent, setRecentlySent] = useState(false);
  const [copied, setCopied] = useState(false);
  const [swapNear, setSwapNear] = useState("1");
  const [swapNote, setSwapNote] = useState<string | null>(null);
  const [swapError, setSwapError] = useState<string | null>(null);
  const tradingKey = enclave?.agentTradingKey ?? null;

  // Only relevant on testnet.
  if (NEAR_NETWORK !== "testnet") return null;

  const amount = Number(funding);
  const amountOk = Number.isFinite(amount) && amount > 0;
  // An authorization sealed to a previous enclave key can't be opened by this one: sign again.
  const authorized =
    !!enclave?.recoveryAuthKid &&
    enclave.recoveryAuthKid === enclave.report.kid;

  // `show` is where this step's failure is reported: the swap box keeps its own, so an error
  // there is visible next to the button that caused it rather than at the foot of the card.
  async function step(fn: () => Promise<void>, show: (m: string | null) => void = setError) {
    setBusy(true);
    show(null);
    try {
      await fn();
    } catch (e) {
      show((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const authorize = (s: SetupStatus) =>
    step(async () => {
      const w = await requireWallet();
      if (!accountId || !enclavePubKey)
        throw new Error("The enclave isn't verified. Reload and try again.");
      await authorizeRecovery({
        wallet: w,
        accountId,
        tradingAccountId: s.tradingAccountId,
        enclavePubKey,
        ownerFullAccessKeys: s.ownerFullAccessKeys,
      });
      await refreshEnclave();
    });

  const activate = (s: SetupStatus) =>
    step(async () => {
      if (!accountId || !enclavePubKey || !tradingKey) return;
      const w = await requireWallet();
      if (w.accountId !== tradingKey.accountId)
        throw new Error(
          `Your wallet is ${w.accountId}, but this trading account is for ${tradingKey.accountId}.`,
        );
      const plan = planActivation(accountId, s);
      // Authorize first: if the wallet's key can't be added, nothing should be sent.
      if (!authorized && s.phase !== "active") {
        await authorizeRecovery({
          wallet: w,
          accountId,
          tradingAccountId: s.tradingAccountId,
          enclavePubKey,
          ownerFullAccessKeys: s.ownerFullAccessKeys,
        });
        await refreshEnclave();
      }
      if (plan.length) {
        await w.runSetup(plan);
        if (!s.exists) {
          setRecentlySent(true);
          setTimeout(() => setRecentlySent(false), RESEND_GUARD_MS);
        }
        await waitForAccount(() =>
          readSetupStatus(RPC_URL, accountId, tradingKey),
        );
      }
      await reload();
    });

  const topUp = (s: SetupStatus) =>
    step(async () => {
      if (!amountOk) return;
      const w = await requireWallet();
      await w.runSetup(planAssetFunding(s, fundAsset, amount));
      await reload();
    });

  const buyUsdc = (s: SetupStatus) =>
    step(async () => {
      const near = Number(swapNear);
      if (!(near > 0) || !accountId || !tradingKey) return;
      setSwapNote(null);
      // Quote and build first: both are reads, and a failure here must not open the wallet with
      // nothing to sign.
      const quote = await quoteNearForUsdc(RPC_URL, near);
      const plan = planSwapNearForUsdc(s, near, quote.minAmountOut);
      const w = await requireWallet();
      await w.runSetup(plan);
      // Finality lags the wallet, and a refunded swap looks like a success, so watch the
      // balance. One balance read per poll, not the whole status: public RPCs rate-limit, and a
      // 429 comes back without CORS headers, which the browser reports as "Failed to fetch".
      let after = s.ownerUsdcUnits;
      for (let i = 0; i < 5 && after === s.ownerUsdcUnits; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        after = await readOwnUsdc(RPC_URL, accountId);
      }
      setSwapNote(
        after === null
          ? "Sent. Couldn't read your balance back just now; reload in a moment to see it."
          : after === s.ownerUsdcUnits
            ? "Sent, but your USDC balance hasn't changed yet. Reload in a moment; if it stays put, check the transaction on NearBlocks."
            : `Swapped. You hold ${fmtUnits(fromUnits(after, TESTNET_TOKENS.USDC.decimals))} USDC — add it to the trading account above.`,
      );
      await reload();
    }, setSwapError);

  const copy = (id: string) => {
    void navigator.clipboard.writeText(id).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const storageDone = !!status && status.storage.every((s) => s.registered);

  return (
    <Card
      title={flat ? undefined : "Agent trading account"}
      flat={flat}
      action={
        status?.ready ? (
          <Pill tone="good">✓ ready</Pill>
        ) : (
          <Pill tone="warn">setup needed</Pill>
        )
      }
    >
      {!accountId ? (
        <p className="text-sm text-dim">
          Connect your testnet wallet to set up the agent&apos;s trading
          account.
        </p>
      ) : !enclaveOk ? (
        <p className="text-sm text-bad">
          The enclave did not verify. Don&apos;t fund a trading account.
        </p>
      ) : !tradingKey ? (
        <p className="text-sm text-dim">
          The enclave derives your trading account on its next run after your
          first strategy. Save a strategy, then come back.
        </p>
      ) : (
        <div className="space-y-3 text-sm">
          {(status?.warnings ?? []).map((w) => (
            <p key={w} className="text-bad">
              {w}
            </p>
          ))}

          <div className="space-y-1">
            <div className="relative flex items-center gap-2">
              <span className="text-dim">Trading account</span>
              <InfoTip label="About this trading account">
                <span className="block">
                  This account is public on NEAR, not shielded: anyone can see its balance and trades.{" "}
                  <a
                    href={explorerAccountUrl(tradingKey.tradingAccountId)}
                    target="_blank"
                    rel="noreferrer"
                    className="text-accent hover:underline"
                  >
                    View on NearBlocks ↗
                  </a>
                </span>
                <span className="block">
                  The agent holds a full-access key on this account and on nothing else, so its balance is the most
                  the agent could ever lose or move.
                </span>
                {status?.exists && (
                  <span className="block">
                    Your own account holds {hidden ? MASK : fmtUnits(status.ownerBalanceNear)} NEAR, which the agent
                    has no key for and cannot touch.
                  </span>
                )}
              </InfoTip>
            </div>
            <button
              type="button"
              onClick={() => copy(tradingKey.tradingAccountId)}
              title="Click to copy"
              className="block text-left font-mono text-xs break-all text-accent hover:underline"
            >
              {copied ? "copied to clipboard" : tradingKey.tradingAccountId}
            </button>
          </div>

          {status?.exists && (
            <TradingHoldings
              key={status.tradingAccountId}
              rpcUrl={RPC_URL}
              tradingAccountId={status.tradingAccountId}
              activating={status.phase === "activating"}
              hidden={hidden}
            />
          )}

          <ul className="space-y-2">
            <Step
              done={
                !!status?.exists &&
                storageDone &&
                (authorized || status.phase === "active")
              }
              active={status?.phase === "unfunded" || !storageDone}
            >
              <span>
                Authorize your recovery key and activate ({ACTIVATION_NEAR}{" "}
                NEAR)
              </span>
            </Step>
            <Step
              done={!!status?.recoveryKeyOnAccount}
              active={status?.phase === "activating"}
            >
              <span>Agent adds your recovery key</span>
              <InfoTip label="About your recovery key">
                <span className="block">
                  Day to day you withdraw from the Withdraw section below, which asks the agent to send everything back
                  to you. Your recovery key is the fallback: it lets you move the funds yourself, without the agent
                  (for example with near-cli), and removing the agent&apos;s key revokes it.
                </span>
                <span className="block">
                  Your recovery key is only useful if you can use it outside this wallet: if your wallet keeps its
                  keys internal, keep using that wallet to recover.
                </span>
              </InfoTip>
              {status?.recoveryKeys.map((k) => (
                <Mono key={k} className="text-xs text-faint">
                  {k.slice(0, 20)}…
                </Mono>
              ))}
            </Step>
            <Step
              done={!!status?.funded && status.phase === "active"}
              active={status?.phase === "active" && !status.funded}
            >
              <a
                href="#fund-trading-account"
                className="font-mono text-xs text-accent hover:underline"
              >
                $ fund trading account →
              </a>
            </Step>
            {(status?.storage ?? []).map((s) => (
              <li
                key={s.tokenId}
                className="flex flex-wrap items-center gap-2 pl-4 text-xs text-faint"
              >
                {s.registered ? "✓" : "·"} Storage registration{" "}
                <Mono className="text-xs">
                  {LABELS[s.tokenId] ?? s.tokenId}
                </Mono>
              </li>
            ))}
          </ul>

          <div id="fund-trading-account" className="scroll-mt-4">
            {!status ? (
              <p className="text-dim">Checking your account…</p>
            ) : status.phase === "unfunded" || !storageDone ? (
              <div className="space-y-2">
                <div className="relative flex items-center gap-2 text-xs">
                  <span className="text-warn">Don&apos;t send anything else to this account yet.</span>
                  <InfoTip label="What activation does">
                    <span className="block">
                      Your wallet will ask you to sign a message, and the key that signs it becomes your recovery key.
                    </span>
                    <span className="block">
                      It then asks you to approve {ACTIVATION_NEAR} NEAR to create the account, plus about 0.00125 NEAR
                      per token for storage registration, paid from your own account.
                    </span>
                    <span className="block">Until the agent adds your key, the enclave is its only key holder.</span>
                  </InfoTip>
                </div>
                <Button
                  onClick={() => void activate(status)}
                  disabled={
                    busy || (status.phase === "unfunded" && recentlySent)
                  }
                >
                  {busy
                    ? "Confirm in wallet…"
                    : recentlySent && status.phase === "unfunded"
                      ? "Waiting for the network…"
                      : status.exists
                        ? "Finish activation"
                        : "Authorize and activate"}
                </Button>
              </div>
            ) : status.phase === "activating" ? (
              <div className="space-y-2">
                {authorized ? (
                  <p className="text-dim">
                    Waiting for the agent&apos;s next run (about a minute) to
                    add your recovery key. Don&apos;t send funds until it shows
                    here.
                  </p>
                ) : (
                  <>
                    <p className="text-dim">
                      The agent needs your signed authorization before it adds a
                      key
                      {enclave?.recoveryAuthKid
                        ? " (the enclave changed since you signed)"
                        : ""}
                      .
                    </p>
                    <Button
                      onClick={() => void authorize(status)}
                      disabled={busy}
                    >
                      {busy
                        ? "Confirm in wallet…"
                        : "Authorize your recovery key"}
                    </Button>
                  </>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="relative flex items-center gap-2">
                  <label className="flex flex-wrap items-center gap-2">
                    <span className="text-dim">Add</span>
                    <input
                      type="number"
                      min={fundAsset === "NEAR" ? MIN_FUNDING_NEAR : 0}
                      step="0.1"
                      value={funding}
                      onChange={(e) => setFunding(e.target.value)}
                      className="w-24 rounded border border-line bg-transparent px-2 py-1 font-mono text-sm"
                    />
                    <select
                      aria-label="Asset to fund with"
                      value={fundAsset}
                      onChange={(e) => setFundAsset(e.target.value as TestnetAsset)}
                      className="rounded border border-line bg-panel-2 px-2 py-1 text-sm"
                    >
                      {TESTNET_ASSETS.map((a) => (
                        <option key={a} value={a}>
                          {a}
                        </option>
                      ))}
                    </select>
                  </label>
                  <InfoTip label="Which assets you can add">
                    <span className="block">Testnet trades NEAR and USDC only (ETH and SOL have no testnet market).</span>
                    <span className="block">USDC is sent from your own account, so you need it there first.</span>
                    <span className="block">
                      Only usdc.itachicara.testnet works: other testnet tokens named USDC, including Circle&apos;s,
                      don&apos;t.
                    </span>
                  </InfoTip>
                </div>
                {status.ownerUsdcUnits !== null && (
                  <p className="text-xs text-faint">
                    Your account holds {fmtUnits(fromUnits(status.ownerUsdcUnits, TESTNET_TOKENS.USDC.decimals))}{" "}
                    testnet USDC.
                  </p>
                )}
                {fundAsset === "USDC" && (
                  <div className="space-y-2 rounded border border-line p-2">
                    <label className="flex flex-wrap items-center gap-2">
                      <span className="text-dim">Need some? Swap</span>
                      <input
                        type="number"
                        min={0}
                        step="0.1"
                        aria-label="NEAR to swap for USDC"
                        value={swapNear}
                        onChange={(e) => setSwapNear(e.target.value)}
                        className="w-24 rounded border border-line bg-transparent px-2 py-1 font-mono text-sm"
                      />
                      <span className="text-dim">NEAR from your account</span>
                    </label>
                    <Button variant="ghost" onClick={() => void buyUsdc(status)} disabled={busy || !(Number(swapNear) > 0)}>
                      {busy ? "Working…" : "Swap to USDC"}
                    </Button>
                    {swapNote && <p className="text-xs text-dim">{swapNote}</p>}
                    <ErrorNote error={swapError} />
                  </div>
                )}
                {status.ready ? (
                  <p className="text-good">
                    Ready. The agent can trade this balance once you approve a
                    proposal.
                  </p>
                ) : (
                  <p className="text-dim">
                    Your key is on the account. Fund it with at least{" "}
                    {MIN_FUNDING_NEAR} NEAR to start trading.
                  </p>
                )}
                <Button
                  variant={status.ready ? "ghost" : "primary"}
                  onClick={() => void topUp(status)}
                  disabled={busy || !amountOk || status.foreignKeys.length > 0}
                >
                  {busy ? "Confirm in wallet…" : "Add funds"}
                </Button>
              </div>
            )}
          </div>

          <ErrorNote error={error ?? loadError} />
        </div>
      )}
    </Card>
  );
}
