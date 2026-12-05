import type { Metadata } from "next";
import { Chest, PageTitle, PreviewNote } from "@/components/game";
import { Card } from "@/components/ui";

export const metadata: Metadata = { title: "Vaults" };

const IDEAS: [string, string][] = [
  ["Pooled deposits", "Many accounts deposit into one vault and share its returns, pro rata."],
  ["Curated strategies", "A trusted curator sets the vault's strategy: RWA looping, stablecoin lending and more."],
  ["Agent-ready", "Your agents can deposit into a vault as one step of a trading or yield strategy."],
];

export default function VaultsPage() {
  return (
    <>
      <PageTitle kicker="▶ Loot room" title="Vaults">
        Pooled vaults run by curators. Not open yet: the focus right now is getting agents trading.
      </PageTitle>
      <PreviewNote>Vaults are not built yet. This page describes what&apos;s planned.</PreviewNote>
      <Card>
        <div className="flex flex-col items-center gap-4 py-6 text-center">
          <Chest rarity="legendary" size={96} />
          <h2 className="font-pixel text-sm uppercase coin-text">Coming soon</h2>
          <p className="max-w-xl text-dim">
            A vault pools funds from many accounts behind one strategy, set by the vault&apos;s curator. Agents stay separate: they can use a
            vault, but they don&apos;t live in one.
          </p>
        </div>
        <ul className="mt-2 grid gap-4 border-t border-dashed border-line pt-5 sm:grid-cols-3">
          {IDEAS.map(([title, body]) => (
            <li key={title}>
              <h3 className="font-pixel text-[10px] uppercase text-accent">{title}</h3>
              <p className="mt-2 text-sm text-dim">{body}</p>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
