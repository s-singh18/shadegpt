import type { Metadata } from "next";
import { Planned } from "@/components/Planned";

export const metadata: Metadata = { title: "Stake" };

export default function StakePage() {
  return (
    <Planned
      kicker="▶ Earn"
      title="Stake"
      intro="Stake NEAR through existing validators and liquid staking tokens, and let agents use staked positions in their strategies."
      heading="Staking without custody"
      body="Staking goes through existing NEAR validators and liquid staking contracts. We hold nothing for you: your wallet or your agent trading account holds the staked token."
      privacy="Staking is public on chain. Funding through Confidential Intents keeps it unlinked from your main wallet."
      ideas={[
        ["Liquid staking", "Hold a liquid staking token that earns validator rewards and can still be traded."],
        ["Agent-ready", "Agents can stake idle NEAR as one step of a strategy, within your levers."],
        ["Looping", "Later, with Lend: borrow against staked NEAR to stake more, for boosted yield and more risk."],
      ]}
    />
  );
}
