import type { Metadata } from "next";
import { Planned } from "@/components/Planned";

export const metadata: Metadata = { title: "Stake" };

export default function StakePage() {
  return (
    <Planned
      kicker="▶ Earn"
      title="Stake"
      intro="Stake SOL through existing validators and liquid staking tokens, and let agents use staked positions in their strategies."
      heading="Staking without custody"
      body="Staking goes through existing Solana validators and liquid staking programs. We hold nothing for you: your wallet or your vault holds the staked token."
      privacy="Staking is public on chain, and so is the vault that holds it."
      ideas={[
        ["Liquid staking", "Hold a liquid staking token that earns validator rewards and can still be traded."],
        ["Agent-ready", "Agents can stake idle SOL as one step of a strategy, within your levers."],
        ["Looping", "Later, with Lend: borrow against staked SOL to stake more, for boosted yield and more risk."],
      ]}
    />
  );
}
