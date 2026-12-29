"use client";
// Your AI allowance: the tier, what you've used today, and whether your pool deposit counts.
import { useEffect, useState } from "react";
import { pollKeys } from "@/lib/client/hooks";
import { reloadPoll } from "@/lib/client/poll";
import { useUnlock } from "../swap/common";
import { Button, ErrorNote, Pill } from "../ui";
import { useAiCredits, useSharesDeposit } from "./useAiCredits";

const usd = (micros: string) => {
  const n = Number(micros) / 1e6;
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n >= 100 ? 0 : 2 });
};

/** While you've opted in: sends a new proof as soon as your balance changes, on whatever page you are. */
export function AiCreditsSync({ accountId }: { accountId: string }) {
  return useSharesDeposit() ? <Sync accountId={accountId} /> : null;
}
function Sync({ accountId }: { accountId: string }) {
  const { opening } = useAiCredits();
  useEffect(() => {
    if (opening) void reloadPoll(pollKeys.aiCredits(accountId));
  }, [accountId, opening]);
  return null;
}

export function AiCreditsBody({ hidden = false }: { hidden?: boolean }) {
  const { data, sharing, unlocked, funded, share, stopSharing } = useAiCredits();
  const { unlock, unlocking, error } = useUnlock();
  const [stopError, setStopError] = useState<string | null>(null);
  if (!data?.enabled) return null;
  const a = data.account;
  const free = data.tiers[0];
  const upper = data.tiers.slice(1);
  const pct = a ? Math.min(100, (Number(a.usedUsdMicros) / Math.max(1, Number(a.dailyUsdMicros))) * 100) : 0;
  const pctText = pct > 0 && pct < 1 ? "<1%" : `${Math.floor(pct)}%`;

  return (
    <div className="space-y-3 text-sm" data-testid="ai-credits">
      {a ? (
        <div>
          <div className="flex items-baseline justify-between gap-3">
            <span>
              <Pill tone="coin">{hidden ? "•••" : a.tier}</Pill>
            </span>
            <span className="font-mono text-xs text-dim">
              {hidden ? "•••" : pctText} of {hidden ? "•••" : usd(a.dailyUsdMicros)} used today
            </span>
          </div>
          <div className="mt-2 h-1.5 rounded-full bg-panel-2" role="progressbar" aria-label="AI allowance used today" aria-valuemin={0} aria-valuemax={100} aria-valuenow={hidden ? undefined : Math.floor(pct)}>
            <div className="h-full rounded-full bg-accent" style={{ width: hidden ? 0 : `${pct}%` }} />
          </div>
          <p className="mt-1.5 text-xs text-faint">Covers chat and your agents&apos; decisions. Resets at 00:00 UTC.</p>
          {a.notice && <p className="mt-2 text-xs text-warn">{a.notice} Stop-loss and take-profit still run.</p>}
        </div>
      ) : (
        <p className="text-dim">
          Everyone gets {free ? usd(free.dailyUsdMicros) : "a free amount"} of AI a day. Your own usage shows here once you create an agent in this browser{data.canProve ? " or count your pool deposit" : ""}.
        </p>
      )}

      {data.canProve && (
        <div className="space-y-2 border-t border-dashed border-line pt-3">
          {upper.length > 0 && (
            <p className="text-xs text-dim">Provide to the pool for more a day: {upper.map((t) => `${usd(t.dailyUsdMicros)} from ${usd(t.minLpUsdMicros)}`).join(", ")}.</p>
          )}
          {a?.deposit === "waiting" && a.next && (
            <p className="text-xs text-good">
              Deposit proved. {hidden ? "Your new tier" : a.next.tier} starts {new Date(a.next.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}. A deposit counts after 24
              hours.
            </p>
          )}
          {a?.deposit === "counted" && <p className="text-xs text-good">Your pool deposit counts toward your tier.</p>}
          {a?.deposit === "changed" && <p className="text-xs text-warn">Your balance changed since it was last checked. {sharing && !unlocked ? "Unlock it to keep your tier." : "Your tier holds for 24 hours."}</p>}

          {!sharing ? (
            a?.deposit !== "counted" &&
            a?.deposit !== "waiting" && (
              <>
                <Button variant="ghost" className="w-full" onClick={share}>
                  Count my pool deposit
                </Button>
                <p className="text-xs text-faint">This shows your private balance to the attested enclave, never to our server. It is sent again whenever your balance changes, while this browser is open and unlocked.</p>
              </>
            )
          ) : (
            <>
              {!unlocked && (
                <Button variant="ghost" className="w-full" loading={unlocking} onClick={() => void unlock()}>
                  Unlock to prove your deposit
                </Button>
              )}
              {unlocked && !funded && <p className="text-xs text-dim">You have no private balance yet.</p>}
              {unlocked && funded && data.proved === false && <p className="text-xs text-warn">The enclave couldn&apos;t match your balance to the chain yet. It tries again every minute.</p>}
              <button
                type="button"
                className="text-xs text-dim underline hover:text-text"
                onClick={() => {
                  setStopError(null);
                  stopSharing().catch((e: Error) => setStopError(`Stopped sharing here, but the enclave didn't confirm it forgot your deposit: ${e.message}`));
                }}
              >
                Stop counting my deposit
              </button>
            </>
          )}
          <ErrorNote error={error ?? stopError} />
        </div>
      )}
    </div>
  );
}

/** The same, as a panel on the pool page. */
export function AiCreditsCard() {
  const { data } = useAiCredits();
  if (!data?.enabled) return null;
  return (
    <section className="rounded-md border border-line-bright/70 bg-panel/85 p-4 backdrop-blur" aria-label="AI credits">
      <h3 className="mb-3 font-semibold">AI credits</h3>
      <AiCreditsBody />
    </section>
  );
}
