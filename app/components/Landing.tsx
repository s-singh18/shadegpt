"use client";
import Link from "next/link";
import { useApp } from "./Providers";
import { Button, ErrorNote } from "./ui";

const STEPS = [
  ["Fund your own vault", "Deposit SOL or USDC into a vault only your wallet can withdraw from. The agent can swap within on-chain caps, nothing more."],
  ["Write a thesis, set hard levers", "Plain-English strategy plus limits: trade size, reserve floor, allocation caps, daily drawdown, slippage."],
  ["Seal it to the enclave", "Your browser verifies the TEE's attestation, then encrypts the strategy so only that exact code can read it."],
  ["The agent trades in the dark", "A private AI model proposes; deterministic guardrails decide. Your strategy never leaves the enclave unencrypted."],
] as const;

export function Landing() {
  const { accountId, connect, connecting, error } = useApp();
  return (
    <div className="mx-auto max-w-4xl py-10">
      <p className="mb-6 font-pixel text-[10px] uppercase tracking-widest text-accent">
        ▶ Insert coin · AI trading agent on Solana<span aria-hidden className="blink ml-1">_</span>
      </p>
      <h1 className="font-pixel text-xl leading-[1.6] sm:text-3xl sm:leading-[1.5]">
        <span className="coin-text">ShadeGPT.AI</span>
        <span className="mt-4 block text-base leading-[1.8] sm:text-xl sm:leading-[1.7] fire-text">
          Agentic Private DeFi on Solana
        </span>
      </h1>
      <p className="mt-6 max-w-3xl text-lg text-dim">
        ShadeGPT.AI runs your thesis inside a Trusted Execution Environment, sizes every trade against limits enforced in code, and trades from a vault
        only you can withdraw from. Nobody can read your strategy, including us.
      </p>
      <div className="mt-8 flex flex-wrap gap-3">
        {accountId ? (
          <Link href="/agents/mine">
            <Button>Press start: my agents →</Button>
          </Link>
        ) : (
          <Button onClick={() => void connect()} loading={connecting}>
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
            className="group relative rounded-md border border-line-bright/70 bg-panel/80 p-5 backdrop-blur transition hover:border-glow/60 hover:neon-border"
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
