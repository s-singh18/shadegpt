"use client";
// Let your agents trade your private balance. You name the enclave's delegate key and its ledger
// key (both signed by the attested enclave); the program then lets that key queue swaps on your
// balance, never withdraw, under caps it enforces: a maximum per trade (checked inside the circuit,
// since the order is encrypted) and a number of trades per day (checked on chain). Each agent's own
// levers sit on top, checked in the enclave before it signs anything.
import { nameDelegateIxs, revokeDelegateIx } from "@shade/shared/privateAccount";
import { LEDGER_DELEGATE_FEE_TOPUP_LAMPORTS } from "@shade/shared/shadePool";
import { address, createNoopSigner } from "@solana/kit";
import { useState } from "react";
import { SHADE_POOL } from "@/lib/client/shadePool";
import { explorerUrl, lamportsOf } from "@/lib/client/solana";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Mono, Pill, fmtUnits } from "../ui";
import { decimalsOf, human, parseAmount, type Side, usePrivateBalance, useShadeAction } from "./common";

const input = "w-28 rounded-sm border border-line-bright bg-panel-2 px-2 py-1.5 font-mono";
const hexBytes = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** Base units as an exact, editable decimal ("0.001", "50"): no exponent, no thousands separator. */
export function unitsText(n: bigint, a: Side): string {
  const d = decimalsOf(a);
  const s = n.toString().padStart(d + 1, "0");
  const frac = s.slice(-d).replace(/0+$/, "");
  return frac ? `${s.slice(0, -d)}.${frac}` : s.slice(0, -d);
}

export function AgentLedgerCard() {
  const { accountId, enclave } = useApp();
  const { pool, ledger, agentCopyPending } = usePrivateBalance();
  const { send, busy, error } = useShadeAction();
  const [maxUsdc, setMaxUsdc] = useState("50");
  const [maxSol, setMaxSol] = useState("0.25");
  const [perDay, setPerDay] = useState("10");
  // Start the fields from the caps on chain, and follow them when they change (after an update,
  // or a reload), so "Update caps" never quietly puts the defaults back.
  const liveCaps = ledger && ledger.maxTradesPerDay > 0 ? `${ledger.maxInQuote}:${ledger.maxInBase}:${ledger.maxTradesPerDay}` : null;
  const [seededFrom, setSeededFrom] = useState<string | null>(null);
  if (ledger && liveCaps && liveCaps !== seededFrom) {
    setSeededFrom(liveCaps);
    setMaxUsdc(unitsText(ledger.maxInQuote, "USDC"));
    setMaxSol(unitsText(ledger.maxInBase, "SOL"));
    setPerDay(String(ledger.maxTradesPerDay));
  }
  if (!SHADE_POOL || !accountId || !pool?.state || !ledger) return null;
  const cfg = SHADE_POOL;
  const stmt = enclave?.agentSolanaDelegate ?? null;
  const agentLedgerKey = stmt?.ledgerX25519 ?? null;
  const current = ledger.delegate;
  const isAgent = !!stmt && !!agentLedgerKey && current === stmt.delegate && toHex(ledger.delegateX25519) === agentLedgerKey;
  const owner = createNoopSigner(address(accountId));
  const poolRef = { address: pool.address, state: pool.state };
  const q = parseAmount(maxUsdc, "USDC");
  const b = parseAmount(maxSol, "SOL");
  const n = Number(perDay);
  const valid = !!q && !!b && Number.isInteger(n) && n >= 1 && n <= 1000;

  return (
    <Card
      title="Agent access"
      titleAside={
        isAgent ? (
          agentCopyPending ? (
            <Pill tone="warn">after your next action</Pill>
          ) : (
            <Pill tone="good">✓ agent can trade</Pill>
          )
        ) : current ? (
          <Pill tone="warn">another key</Pill>
        ) : (
          <Pill tone="dim">off</Pill>
        )
      }
    >
      <div className="space-y-3 text-sm" data-testid="agent-ledger">
        {current && (
          <p className="text-xs text-dim">
            Caps: {fmtUnits(human(ledger.maxInQuote, "USDC"))} USDC or {fmtUnits(human(ledger.maxInBase, "SOL"))} SOL per trade · {ledger.maxTradesPerDay} trades a day
          </p>
        )}
        {isAgent && agentCopyPending && (
          <p className="text-xs text-warn" data-testid="agent-copy-pending">
            The agent can&apos;t read your balance yet. Its copy is sealed to it by your next swap; until then the agent holds. {ledger.hub ? "Shielding a little of each token you hold also works." : "Shielding a small amount is enough."}
          </p>
        )}
        {current && !isAgent && (
          <p className="text-xs text-warn">
            Your balance names <Mono>{current.slice(0, 6)}…</Mono> as its delegate, which is not the attested agent key. It may belong to an earlier enclave. Revoke it, or replace it below.
          </p>
        )}
        {!stmt || !agentLedgerKey ? (
          <p className="text-xs text-dim">Waiting for the agent&apos;s keys. They appear once the enclave&apos;s attestation verifies and the agent has seen your account (after its next tick).</p>
        ) : (
          <>
            <p className="text-xs text-dim">
              Agent key{" "}
              <a href={explorerUrl("address", stmt.delegate)} target="_blank" rel="noopener noreferrer" className="text-accent underline">
                <Mono>
                  {stmt.delegate.slice(0, 6)}…{stmt.delegate.slice(-4)}
                </Mono>
              </a>
              , signed by the attested enclave. It can only swap inside your balance, under these caps, and can never withdraw.
            </p>
            <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2">
              <span className="text-xs text-faint">Max USDC per trade</span>
              <input aria-label="Max USDC per trade" inputMode="decimal" className={input} value={maxUsdc} onChange={(e) => setMaxUsdc(e.target.value)} />
              <span className="text-xs text-faint">Max SOL per trade</span>
              <input aria-label="Max SOL per trade" inputMode="decimal" className={input} value={maxSol} onChange={(e) => setMaxSol(e.target.value)} />
              <span className="text-xs text-faint">Trades per day</span>
              <input aria-label="Trades per day" inputMode="numeric" className={input} value={perDay} onChange={(e) => setPerDay(e.target.value)} />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                loading={busy === "delegate"}
                disabled={!!busy || !valid || ledger.pendingSince !== 0n}
                onClick={() =>
                  void send(
                    "delegate",
                    async () => {
                      // Top up only the shortfall, so re-delegating a funded key sends no SOL.
                      const have = await lamportsOf(stmt.delegate);
                      return nameDelegateIxs({
                        programId: cfg.programId,
                        owner,
                        pool: poolRef,
                        account: ledger,
                        delegate: stmt.delegate,
                        delegateX25519: hexBytes(agentLedgerKey),
                        maxInQuote: q!,
                        maxInBase: b!,
                        maxTradesPerDay: n,
                        feeTopUpLamports: have >= LEDGER_DELEGATE_FEE_TOPUP_LAMPORTS ? 0n : LEDGER_DELEGATE_FEE_TOPUP_LAMPORTS - have,
                      });
                    },
                    isAgent ? "Caps updated" : "Agent named: it can trade after your next swap",
                  )
                }
              >
                {isAgent ? "Update caps" : "Let agents trade privately"}
              </Button>
              {current && (
                <Button
                  variant="ghost"
                  loading={busy === "revoke"}
                  disabled={!!busy}
                  onClick={() =>
                    void send(
                      "revoke",
                      async () => [await revokeDelegateIx({ programId: cfg.programId, owner: accountId, pool: poolRef })],
                      "Agent access revoked",
                    )
                  }
                >
                  Revoke
                </Button>
              )}
            </div>
            <p className="text-xs text-faint">
              This also tops the agent&apos;s key up to {Number(LEDGER_DELEGATE_FEE_TOPUP_LAMPORTS) / 1e9} SOL for network fees and computation deposits, adding only what it is short (a funded key gets nothing). The agent reads a copy of your balance
              sealed to its enclave key; revoking moves that copy back to yours at your next action.
            </p>
          </>
        )}
        <ErrorNote error={error} />
      </div>
    </Card>
  );
}
