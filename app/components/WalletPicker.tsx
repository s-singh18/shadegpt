"use client";
// "Which wallet?" Lists every Solana wallet registered on the page through Wallet Standard. The list
// updates live, because extensions often register after the page loads. Mounted once, in Providers.
import { useEffect, useState } from "react";
import { DEV_WALLET, DEV_WALLET_NAME, LAST_WALLET, type StdWallet, onWalletsChanged, solanaWallets } from "@/lib/client/solanaWallet";
import { answerWalletChoice, useWalletChoicePending } from "@/lib/client/walletPicker";
import { Modal } from "./ui";

const INSTALL = [
  { name: "Phantom", url: "https://phantom.com/download" },
  { name: "Solflare", url: "https://solflare.com/download" },
  { name: "Backpack", url: "https://backpack.app/download" },
];

export function WalletPicker() {
  const open = useWalletChoicePending();
  const [wallets, setWallets] = useState<StdWallet[]>([]);
  useEffect(() => {
    if (!open) return;
    const refresh = () => setWallets(solanaWallets());
    refresh();
    return onWalletsChanged(refresh);
  }, [open]);
  // Only while open: the picker is closed on the server and during hydration, so both render the same.
  const last = open ? localStorage.getItem(LAST_WALLET) : null;
  const sorted = [...wallets].sort((a, b) => Number(b.name === last) - Number(a.name === last));

  return (
    <Modal open={open} onClose={() => answerWalletChoice(null)} title="Connect a Solana wallet">
      {sorted.length ? (
        <ul className="space-y-2" data-testid="wallet-list">
          {sorted.map((w) => (
            <li key={w.name}>
              <button
                type="button"
                onClick={() => answerWalletChoice(w)}
                className="flex w-full items-center gap-3 rounded-sm border border-line-bright px-3 py-2.5 text-left hover:border-accent/60 hover:text-accent"
              >
                {/* Wallet Standard icons are data: URIs supplied by the extension itself. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={w.icon} alt="" className="size-7 rounded" />
                <span className="flex-1">{w.name}</span>
                {w.name === last && <span className="text-xs text-faint">last used</span>}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="space-y-3 text-sm">
          <p className="text-dim">No Solana wallet found in this browser. Install one, then reload this page:</p>
          <ul className="flex flex-wrap gap-2">
            {INSTALL.map((i) => (
              <li key={i.name}>
                <a href={i.url} target="_blank" rel="noopener noreferrer" className="rounded-sm border border-line-bright px-3 py-1.5 hover:border-accent/60 hover:text-accent">
                  {i.name} ↗
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
      {DEV_WALLET && (
        <button
          type="button"
          onClick={() => answerWalletChoice("dev")}
          data-testid="dev-wallet"
          className="mt-2 flex w-full items-center gap-3 rounded-sm border border-dashed border-line-bright px-3 py-2.5 text-left hover:border-accent/60 hover:text-accent"
        >
          <span className="flex-1">
            {DEV_WALLET_NAME}
            <span className="block text-xs text-faint">Development only. A test key kept in this browser.</span>
          </span>
          {last === DEV_WALLET_NAME && <span className="text-xs text-faint">last used</span>}
        </button>
      )}
      <p className="mt-4 text-xs text-faint">
        You&apos;ll sign a message to prove the address is yours. Signing in sends no transaction and costs nothing.
      </p>
    </Modal>
  );
}
