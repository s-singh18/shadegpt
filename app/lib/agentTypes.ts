// Agent Types: the kind of job an agent does. Each type has its own levers and its own metrics.
import type { AgentType } from "@shade/shared";

export type { AgentType };

export interface AgentTypeInfo {
  id: AgentType;
  label: string;
  /** Hex color for portraits, borders and glows. */
  color: string;
  /** Pill tone with the same color. */
  tone: "good" | "bad" | "coin";
  blurb: string;
  examples: string[];
  /** Whether agents of this type can run in the enclave today. */
  deployable: boolean;
  /** What an owner sees on the agent's page. */
  metrics: string[];
}

export const AGENT_TYPES: Record<AgentType, AgentTypeInfo> = {
  financial: {
    id: "financial",
    label: "Financial",
    color: "#39ff88",
    tone: "good",
    blurb: "Trades, arbitrages, DCAs and earns yield across NEAR and other chains, inside the limits you set.",
    examples: ["Arbitrage", "DCA", "Sentiment trading", "Staking & yield", "Liquidity pools"],
    deployable: true,
    metrics: ["PnL", "Trades made", "Blocked by guardrails", "Volume", "Last evaluated"],
  },
  security: {
    id: "security",
    label: "Security",
    color: "#ff4b3e",
    tone: "bad",
    blurb: "Audits smart contracts and code, and stands watch over wallets and contracts you care about.",
    examples: ["Smart-contract audits", "Code audits", "Sentry monitoring"],
    deployable: false,
    metrics: ["Findings (critical / high / medium)", "Scans run", "Alerts sent", "Last scan"],
  },
  content: {
    id: "content",
    label: "Content",
    color: "#ffd23f",
    tone: "coin",
    blurb: "Makes and posts content for you: clips, threads and highlights from the sources you choose.",
    examples: ["Clipping", "Highlights", "Posting"],
    deployable: false,
    metrics: ["Clips made", "Posts published", "Views", "Last run"],
  },
};

export const AGENT_TYPE_LIST = Object.values(AGENT_TYPES);

export const isAgentType = (s: string | null | undefined): s is AgentType => !!s && s in AGENT_TYPES;
