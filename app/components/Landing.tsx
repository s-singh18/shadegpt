"use client";
import Link from "next/link";
import { useApp } from "./Providers";
import { Button, ErrorNote } from "./ui";

const STEPS = [
  ["Fund a confidential balance", "Deposit USDC, NEAR, ETH or SOL into NEAR Intents. Amounts and history stay off public explorers."],
  ["Write a thesis, set hard levers", "Plain-English strategy plus limits: trade size, reserve floor, allocation caps, daily drawdown, slippage."],
  ["Seal it to the enclave", "Your browser verifies the TEE's attestation, then encrypts the strategy so only that exact code can read it."],
  ["The agent trades in the dark", "A NEAR AI model proposes; deterministic guardrails decide. Trades settle through intent solvers, not a public mempool."],
] as const;

export function Landing() {
  const { accountId, connect, connecting, error } = useApp();
  return (
    <div className="mx-auto max-w-3xl py-10">
      <p className="mb-3 font-mono text-xs uppercase tracking-[0.2em] text-accent">Encrypted strategy vaults on NEAR</p>
      <h1 className="text-4xl font-semibold leading-tight tracking-tight sm:text-5xl">
        An AI trading agent that can&apos;t leak your strategy, and can&apos;t break your rules.
      </h1>
      <p className="mt-5 text-lg text-dim">
        Shadenet runs your thesis inside a Trusted Execution Environment, sizes every trade against limits enforced in code, and executes cross-chain through NEAR
        Intents. Nobody can read your strategy or your balances, including us.
      </p>
      <div className="mt-8 flex flex-wrap gap-3">
        {accountId ? (
          <Link href="/vault">
            <Button>Open your vault →</Button>
          </Link>
        ) : (
          <Button onClick={() => void connect()} disabled={connecting}>
            {connecting ? "Connecting…" : "Connect wallet"}
          </Button>
        )}
      </div>
      <div className="mt-3 max-w-md">
        <ErrorNote error={error} />
      </div>
      <ol className="mt-14 grid gap-4 sm:grid-cols-2">
        {STEPS.map(([title, body], i) => (
          <li key={title} className="rounded-2xl border border-line bg-panel/70 p-5">
            <div className="mb-2 font-mono text-xs text-accent">0{i + 1}</div>
            <div className="font-medium">{title}</div>
            <p className="mt-1 text-sm text-dim">{body}</p>
          </li>
        ))}
      </ol>
      <p className="mt-10 text-xs text-faint">
        MVP. Copilot mode asks you to sign every trade. Autopilot is capped at $500 per trade. Check the enclave badge (top right) before you seal anything.
      </p>
    </div>
  );
}
