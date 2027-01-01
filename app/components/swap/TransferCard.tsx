"use client";
// Private transfers: sending from your shielded balance to another wallet's, and claiming what others sent
// you. The chain shows that you sent or claimed something, never how much or with whom.
import { lastRequestOk } from "@shade/shared/privateAccount";
import { isAddress } from "@solana/kit";
import { useState } from "react";
import { pollKeys, useNotes } from "@/lib/client/hooks";
import { type IncomingNote, claimNoteIxs, groupFor, recipientKey, saveGroup, sendNoteIxs } from "@/lib/client/notes";
import { readLedger } from "@/lib/client/shadePool";
import { useApp } from "../Providers";
import { Button, Card, ErrorNote, Mono, fmtUnits } from "../ui";
import { type Side, human, parseAmount, usePrivateBalance, useShadeAction } from "./common";
import { amountText } from "./funding";

const SIDES = ["USDC", "SOL"] as const;
const assetOf = (side: Side) => (side === "SOL" ? "base" : "quote") as "base" | "quote";
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
/** Fewer notes than this to hide among and the claim says so. */
const GROUP = 8;

export function TransferCard({ locked = false }: { locked?: boolean }) {
  const { accountId } = useApp();
  const { pool, ledger, key, balance } = usePrivateBalance();
  const notes = useNotes();
  const { step, busy, error, setError } = useShadeAction(accountId ? [pollKeys.ledger(accountId), pollKeys.shadePool(), pollKeys.notes(accountId)] : []);
  const [side, setSide] = useState<Side>("USDC");
  const [text, setText] = useState("");
  const [to, setTo] = useState("");
  const [checking, setChecking] = useState(false);

  const s = pool?.state;
  const mxe = pool?.mxeKey;
  if (!accountId || !s?.onHub || !key || !mxe || !notes.data?.ready) return null;
  const { all, incoming, unlanded } = notes.data;
  const mintOf = (x: Side) => (x === "SOL" ? s.baseMint : s.quoteMint);
  const mine = incoming.flatMap((n) => SIDES.filter((x) => mintOf(x) === n.note.mint).map((x) => ({ ...n, side: x })));

  const amount = parseAmount(text, side);
  const recipient = to.trim();
  const held = balance ? balance[side] : null;
  const waiting = !!ledger && ledger.pendingSince !== 0n;
  const settled = !ledger || ledger.settled[assetOf(side)];
  const blocked = locked || !!busy || checking || waiting || s.exitMode;

  let label = "Send privately";
  let ready = false;
  if (checking) label = "Checking the recipient…";
  else if (busy === "send-note") label = "Sending…";
  else if (blocked) label = "Finishing last request…";
  else if (!settled) label = "Epoch settling…";
  else if (!held) label = `No shielded ${side}`;
  else if (!amount) label = "Enter an amount";
  else if (amount > held) label = `Not enough shielded ${side}`;
  else if (!recipient) label = "Enter a wallet address";
  else ready = true;

  /** What the circuit decided, which only the owner can read. */
  const accepted = (x: Side, refused: string) => async () => {
    const now = await readLedger(accountId);
    if (!now || !lastRequestOk(now, assetOf(x), key, mxe)) throw new Error(refused);
  };

  const submit = async () => {
    if (!ready || !amount) return;
    if (!isAddress(recipient)) return setError("That isn't a Solana address.");
    if (recipient === accountId) return setError("That's your own wallet.");
    setChecking(true);
    setError(null);
    const toKey = await recipientKey(recipient).catch(() => undefined);
    setChecking(false);
    if (toKey === undefined) return setError("Couldn't look up the recipient. Try again.");
    if (!toKey) return setError("That wallet has no private balance yet. Its owner has to shield something once before you can send to it.");
    const ok = await step(
      "send-note",
      (offset) => sendNoteIxs({ owner: accountId, key, mxe, mint: mintOf(side), balance: ledger?.hub?.[assetOf(side)] ?? null, offset, to: recipient, toKey, amount, unlanded: unlanded[0] }),
      `Sent ${fmtUnits(human(amount, side))} ${side} privately`,
      "Sending privately…",
      undefined,
      { maxClaims: 1, verify: accepted(side, "Your balance didn't cover this, so nothing was sent.") },
    );
    if (ok) {
      setText("");
      setTo("");
    }
  };

  const claim = (n: IncomingNote & { side: Side }) => {
    const group = groupFor(all, n, accountId);
    return step(
      `claim-note-${n.note.id}`,
      async (offset) => claimNoteIxs({ owner: accountId, key, mxe, mint: n.note.mint, balance: ledger?.hub?.[assetOf(n.side)] ?? null, offset, note: n.note, opening: n.opening, group }),
      `Claimed ${fmtUnits(human(n.opening.amount, n.side))} ${n.side} into your private balance`,
      "Claiming…",
      undefined,
      { maxClaims: 0, beforeSend: async () => saveGroup(n, accountId, group), verify: accepted(n.side, "The claim wasn't accepted, so nothing moved. Try again.") },
    );
  };

  const field = "rounded-md border border-line bg-panel-2/70 px-2.5 py-2 font-mono text-sm outline-none placeholder:text-faint focus:border-accent/60";
  return (
    <Card
      title="Private transfers"
      collapsible
      defaultOpen={mine.length > 0}
      // Payments arrive while the card is folded, so the header says so.
      peek={mine.length > 0 && <span className="font-mono text-xs text-cyan">{mine.length} to claim</span>}
    >
      <div className="space-y-4" data-testid="transfers">
        {mine.map((n) => {
          const { size } = groupFor(all, n, accountId);
          return (
            <div key={`${n.note.mint}:${n.note.id}`} className="space-y-2 rounded-xl border border-cyan/50 bg-cyan/5 p-3" data-testid="incoming-note">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm">
                  <span className="font-mono tabular-nums">
                    {fmtUnits(human(n.opening.amount, n.side))} {n.side}
                  </span>{" "}
                  from <Mono>{short(n.note.from)}</Mono>
                </p>
                <Button variant="ghost" className="px-3 py-1.5 text-xs" loading={busy === `claim-note-${n.note.id}`} disabled={blocked} onClick={() => void claim(n)}>
                  Claim
                </Button>
              </div>
              <p className={size < GROUP ? "text-xs text-warn" : "text-xs text-faint"}>
                {size === 1
                  ? "There is no other transfer to hide this one among: claiming now shows who paid you. More privacy means waiting for others to send."
                  : `Claiming shows that you were paid by one of ${size} transfers, not which.${size < GROUP ? " That is few. Waiting for more hides it better." : ""}`}
              </p>
            </div>
          );
        })}

        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="flex gap-2">
            <input aria-label="Amount to send" inputMode="decimal" placeholder="0.0" className={`${field} min-w-0 flex-1`} value={text} disabled={!!busy} onChange={(e) => setText(e.target.value.replace(",", "."))} />
            {held !== null && held > 0n && (
              <button type="button" disabled={!!busy} className="font-mono text-xs text-accent hover:underline disabled:opacity-40" onClick={() => setText(amountText(held, side))}>
                Max
              </button>
            )}
            <select aria-label="Token to send" className="shrink-0 rounded-md border border-line-bright bg-panel-2 px-2 py-1.5 font-mono text-sm" value={side} disabled={!!busy} onChange={(e) => setSide(e.target.value as Side)}>
              {SIDES.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </div>
          <input aria-label="Recipient wallet" placeholder="Recipient's wallet address" autoComplete="off" spellCheck={false} className={`${field} w-full`} value={to} disabled={!!busy} onChange={(e) => setTo(e.target.value)} />
          <Button type="submit" className="w-full" loading={checking || busy === "send-note"} disabled={!ready}>
            {label}
          </Button>
        </form>
        <ErrorNote error={error} />
        <div className="space-y-1 text-xs text-faint">
          <p>Hidden: the amount and the recipient. Public: that your wallet sent something, in which token, and when. The recipient claims it here, into their own private balance.</p>
          <p>A transfer can&apos;t be taken back: only the recipient can ever claim it. You can tell when they do. Shielding, sending and unshielding the same amount close together can link the two of you.</p>
        </div>
      </div>
    </Card>
  );
}
