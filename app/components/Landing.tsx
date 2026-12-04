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
    <div className="mx-auto max-w-4xl py-10">
      <p className="mb-6 font-pixel text-[10px] uppercase tracking-widest text-accent">
        ▶ Insert coin · AI trading agent on NEAR<span aria-hidden className="blink ml-1">_</span>
      </p>
      <h1 className="font-pixel text-xl leading-[1.6] sm:text-3xl sm:leading-[1.5]">
        <span className="coin-text">ShadeNet AI</span>
        <span className="mt-4 block text-base leading-[1.8] text-text sm:text-xl sm:leading-[1.7]">
          An AI trading agent that <span className="text-accent neon-text">can&apos;t leak</span> your strategy, and{" "}
          <span className="text-accent neon-text">can&apos;t break</span> your rules.
        </span>
      </h1>
      <p className="mt-6 max-w-3xl text-lg text-dim">
        ShadeNet AI runs your thesis inside a Trusted Execution Environment, sizes every trade against limits enforced in code, and executes cross-chain
        through NEAR Intents. Nobody can read your strategy or your balances, including us.
      </p>
      <div className="mt-8 flex flex-wrap gap-3">
        {accountId ? (
          <Link href="/vault">
            <Button>Press start: open vault →</Button>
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
          <li
            key={title}
            className="group relative rounded-md border border-line-bright/70 bg-panel/80 p-5 backdrop-blur transition hover:border-accent/60 hover:neon-border"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="font-pixel text-[10px] coin-text">LVL 0{i + 1}</span>
              <span aria-hidden className="font-pixel text-[10px] text-line-bright transition group-hover:text-accent">
                ★
              </span>
            </div>
            <div className="font-semibold">{title}</div>
            <p className="mt-1 text-sm text-dim">{body}</p>
          </li>
        ))}
      </ol>
      <p className="mt-10 font-mono text-xs text-faint">
        MVP. Copilot mode asks you to sign every trade. Autopilot is capped at $500 per trade. Check the enclave badge (top right) before you seal anything.
      </p>
    </div>
  );
}
