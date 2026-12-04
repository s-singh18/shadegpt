// Preview catalog for the Agents marketplace and Strategy Vaults.
// Static sample listings: nothing here is live yet, and the UI labels it that way.
// When agents/vaults can be published, this moves behind an API with the same shapes.
import { AGENT_TYPES, type AgentType } from "./agentTypes";

export type Risk = "low" | "medium" | "high" | "degen";
export type Status = "mvp" | "training" | "planned";

export interface AgentListing {
  /** URL slug: /agents/<id>. */
  id: string;
  name: string;
  type: AgentType;
  tagline: string;
  brief: string;
  /** What the agent watches and how it decides. */
  intel: string[];
  /** What the user sees as proof of each action. */
  proof: string[];
  /** Pre-fills the brief when you hire this agent. */
  examplePrompt: string;
  risk: Risk;
  status: Status;
  /** Placeholder until auditor agents produce real scores. */
  rating: number;
  builder: string;
  featured?: boolean;
}

export const AGENTS: AgentListing[] = [
  // ── Financial ──────────────────────────────────────────────────────────────
  {
    id: "sentiment-trader",
    name: "Sentiment Trader",
    type: "financial",
    tagline: "Reads the crowd so you don't have to.",
    brief:
      "Trades blue-chip and mid-cap tokens on social sentiment. Scores X and Telegram chatter, discounts paid shills and bot-farmed bull posting, and only trades when price action and on-chain flows agree with the crowd.",
    intel: [
      "X/Twitter posts, engagement velocity, account age and follower quality",
      "Telegram community size, growth and active-member ratio",
      "Shill filter: flags coordinated posting, fresh accounts, paid-promo patterns",
      "Price, volume and funding context, so sentiment alone never triggers a trade",
      "Allow-list of reputable assets; meme coins are out of scope",
    ],
    proof: [
      "The top posts behind each call, with engagement counts and links",
      "Telegram member count and 7-day growth at decision time",
      "Shill-score breakdown: what was discounted and why",
      "The market data the guardrails checked before signing",
    ],
    examplePrompt: "Accumulate SOL and ETH on dips when market sentiment turns fearful (Fear & Greed under 30) but funding is not extreme. Take profit at 15%. Stay mostly in USDC otherwise.",
    risk: "medium",
    status: "mvp",
    rating: 4.8,
    builder: "shadenet",
    featured: true,
  },
  {
    id: "dca-bot",
    name: "DCA Bot",
    type: "financial",
    tagline: "Buys a little, on schedule, every time.",
    brief: "Dollar-cost averages from USDC into the assets you pick, on the interval you set. Optionally buys a bit more when the market is fearful.",
    intel: ["Your schedule and per-buy size", "Fear & Greed index (optional tilt)", "Your reserve floor"],
    proof: ["Every buy with price and size", "Average entry price over time"],
    examplePrompt: "Every evaluation, buy about $25 of NEAR with USDC. If Fear & Greed is under 25, buy $50 instead. Never let USDC fall below the reserve floor.",
    risk: "low",
    status: "mvp",
    rating: 4.7,
    builder: "shadenet",
  },
  {
    id: "intents-arbitrage",
    name: "Cross-Venue Arbitrage",
    type: "financial",
    tagline: "Sees one price from two angles, and takes the gap.",
    brief: "Compares NEAR Intents solver quotes against DEX prices on Rhea (Ref) and cross-chain venues, and fills when the spread beats fees and slippage.",
    intel: ["1Click / NEAR Intents quotes", "Rhea (Ref) pool prices", "Fee, gas and bridge-time model", "Quote freshness checks"],
    proof: ["Both quotes side by side at fill time", "Net spread after fees", "Fill receipt from the solver"],
    examplePrompt: "Take spreads between NEAR Intents quotes and Rhea pools on NEAR/USDC when the net gap after fees is above 0.4%.",
    risk: "low",
    status: "training",
    rating: 4.6,
    builder: "shadenet",
  },
  {
    id: "flash-loan-arbitrage",
    name: "EVM Flash-Loan Arbitrage",
    type: "financial",
    tagline: "Borrows, swaps and repays in one transaction.",
    brief:
      "Uses Aave flash loans to capture price gaps across EVM DEXs, borrowing and repaying in the same transaction so no capital sits at risk between legs. Runs on public chains, so its trades are visible on-chain.",
    intel: ["DEX pool prices across EVM chains", "Aave flash-loan fees and liquidity", "Gas price and MEV exposure"],
    proof: ["Transaction hash per arbitrage", "Profit after loan fee and gas"],
    examplePrompt: "Look for ETH/USDC gaps above 0.3% between Uniswap and other DEXs on Arbitrum. Use Aave flash loans up to $50k. Skip if gas eats more than half the profit.",
    risk: "medium",
    status: "planned",
    rating: 4.4,
    builder: "shadenet",
  },
  {
    id: "yield-rotator",
    name: "Yield & Staking Rotator",
    type: "financial",
    tagline: "Keeps idle funds earning.",
    brief: "Moves idle stables and NEAR between lending markets and liquid staking when the rate difference covers the cost of moving.",
    intel: ["Lending APYs (Rhea Lending / Burrow)", "Liquid staking yields (stNEAR, LiNEAR)", "Utilization and withdrawal liquidity"],
    proof: ["Rate table at each move", "Projected vs. realized yield"],
    examplePrompt: "Keep NEAR liquid-staked in whichever of stNEAR or LiNEAR pays more. Lend idle USDC where the rate is highest, if utilization is under 85%.",
    risk: "low",
    status: "planned",
    rating: 4.5,
    builder: "shadenet",
  },
  {
    id: "lp-manager",
    name: "Liquidity Pool Manager",
    type: "financial",
    tagline: "Provides liquidity and keeps it in range.",
    brief: "Provides liquidity to concentrated pools, rebalances when price leaves your range, and pulls out when impermanent loss outruns fees.",
    intel: ["Pool fee APR and volume", "Price range and volatility", "Impermanent loss estimate"],
    proof: ["Fees earned vs. impermanent loss", "Every rebalance with its reason"],
    examplePrompt: "Provide NEAR/USDC liquidity in a ±10% range. Rebalance when price exits the range. Withdraw if impermanent loss exceeds fees earned over 7 days.",
    risk: "medium",
    status: "planned",
    rating: 4.3,
    builder: "shadenet",
  },
  {
    id: "risk-guardian",
    name: "Risk Guardian",
    type: "financial",
    tagline: "Bodyguard for your bags.",
    brief: "Sits over your other agents. Enforces stop-losses, trims concentration, moves to stables on drawdown, and can pause any agent it guards.",
    intel: ["Portfolio drawdown and concentration", "Volatility regime", "Your levers"],
    proof: ["Every intervention with the rule that fired", "Before/after allocation"],
    examplePrompt: "If any asset is more than 40% of the portfolio, trim it back. If the portfolio drops 5% in a day, move to USDC.",
    risk: "low",
    status: "training",
    rating: 4.7,
    builder: "shadenet",
  },
  {
    id: "meme-sniper",
    name: "Meme Launch Sniper",
    type: "financial",
    tagline: "One shot at launch. High risk, by design.",
    brief: "Buys new meme-coin launches early. Screens contracts for honeypots and rugs, sizes tiny, takes profit on a schedule. Opt-in only, with its own capped balance.",
    intel: ["New pool and token launches", "Contract and liquidity-lock checks", "Dev-wallet and holder concentration", "Early social traction"],
    proof: ["Safety checks passed at entry", "Entry/exit with timestamps", "Holder distribution snapshot"],
    examplePrompt: "Snipe new launches that pass honeypot and liquidity-lock checks. $20 per entry. Sell half at 2x, the rest at 5x or after 24 hours.",
    risk: "degen",
    status: "planned",
    rating: 4.1,
    builder: "shadenet",
  },

  // ── Security ───────────────────────────────────────────────────────────────
  {
    id: "contract-auditor",
    name: "Smart-Contract Auditor",
    type: "security",
    tagline: "Reads the contract before you sign it.",
    brief: "Audits smart contracts for known vulnerability classes (reentrancy, access control, oracle manipulation, unchecked math) and explains each finding in plain English.",
    intel: ["Verified source or bytecode", "Known-vulnerability patterns", "Upgradeability and admin keys"],
    proof: ["Findings by severity with the exact lines", "Suggested fixes"],
    examplePrompt: "Audit this contract before I deposit. Flag anything critical or high, and tell me who can upgrade it or move funds.",
    risk: "low",
    status: "planned",
    rating: 4.6,
    builder: "shadenet",
  },
  {
    id: "code-auditor",
    name: "Code Audit Bot",
    type: "security",
    tagline: "A second pair of eyes on every push.",
    brief: "Reviews your repository on every push for leaked secrets, vulnerable dependencies and risky code, and opens an issue for anything above your threshold.",
    intel: ["Repository diffs", "Dependency advisories", "Secret patterns"],
    proof: ["Each finding with file and line", "Advisory links for dependencies"],
    examplePrompt: "Review every push to main. Open an issue for high or critical findings, and never let a leaked key go unflagged.",
    risk: "low",
    status: "planned",
    rating: 4.5,
    builder: "shadenet",
  },
  {
    id: "sentry",
    name: "Sentry",
    type: "security",
    tagline: "Stands watch while you sleep.",
    brief: "Monitors wallets and contracts you care about: large outflows, admin-key changes, unusual approvals. Alerts you the moment something looks wrong.",
    intel: ["Wallet and contract activity", "Approval and permission changes", "Known-exploit signatures"],
    proof: ["The transaction that triggered each alert", "Why it was flagged"],
    examplePrompt: "Watch my wallet and the vault contract. Alert me on any approval to an unknown contract or any outflow over $1,000.",
    risk: "low",
    status: "planned",
    rating: 4.6,
    builder: "shadenet",
  },

  // ── Content ────────────────────────────────────────────────────────────────
  {
    id: "clipper",
    name: "Clipping Agent",
    type: "content",
    tagline: "Finds the best moments and posts them.",
    brief: "Watches long videos and streams, cuts the highlights into short clips with captions, and posts them to the platforms you pick, with or without your sign-off.",
    intel: ["Video and stream sources", "Engagement spikes and chat activity", "Transcript keywords"],
    proof: ["Each clip with its source timestamp", "Post links and view counts"],
    examplePrompt: "Clip the three best moments from each new stream, 30–45 seconds each, with captions. Ask me before posting.",
    risk: "low",
    status: "planned",
    rating: 4.4,
    builder: "shadenet",
  },
];

export type Rarity = "common" | "rare" | "epic" | "legendary";
export type VaultKind = "stake" | "yield" | "agent";

export interface VaultListing {
  id: string;
  name: string;
  kind: VaultKind;
  rarity: Rarity;
  summary: string;
  assets: string[];
  /** Agent ids (from AGENTS) that run the vault, if any. */
  crew: string[];
  /** Protocols the vault plugs into. */
  rails: string[];
  risk: Risk;
  status: Status;
  rating: number;
}

export const VAULTS: VaultListing[] = [
  {
    id: "stake-near",
    name: "Stake NEAR",
    kind: "stake",
    rarity: "common",
    summary: "Liquid-stake NEAR and keep it usable. Routes to the best of the liquid staking pools.",
    assets: ["NEAR"],
    crew: [],
    rails: ["Meta Pool (stNEAR)", "LiNEAR"],
    risk: "low",
    status: "training",
    rating: 4.6,
  },
  {
    id: "stable-yield",
    name: "Stable Yield",
    kind: "yield",
    rarity: "rare",
    summary: "USDC lent across NEAR lending markets, rotated by the Yield & Staking Rotator when rates move.",
    assets: ["USDC"],
    crew: ["yield-rotator"],
    rails: ["Rhea Lending (Burrow)"],
    risk: "low",
    status: "planned",
    rating: 4.5,
  },
  {
    id: "bluechip-sentiment",
    name: "Blue-Chip Sentiment",
    kind: "agent",
    rarity: "epic",
    summary: "The Sentiment Trader trades NEAR, ETH and SOL on filtered social sentiment. The Risk Guardian covers the downside.",
    assets: ["NEAR", "ETH", "SOL", "USDC"],
    crew: ["sentiment-trader", "risk-guardian"],
    rails: ["NEAR Intents", "1Click"],
    risk: "medium",
    status: "mvp",
    rating: 4.8,
  },
  {
    id: "spread-hunter",
    name: "Spread Hunter",
    kind: "agent",
    rarity: "epic",
    summary: "Cross-venue arbitrage between NEAR Intents solvers and DEX pools.",
    assets: ["USDC", "NEAR"],
    crew: ["intents-arbitrage"],
    rails: ["NEAR Intents", "Rhea"],
    risk: "low",
    status: "training",
    rating: 4.6,
  },
  {
    id: "hive-vault",
    name: "Hive Swarm",
    kind: "agent",
    rarity: "legendary",
    summary: "An agent swarm in one vault: sentiment scouts, arbitrage executes, the guardian protects, the sentry watches. Trades need a quorum, and every vote is on the receipt.",
    assets: ["NEAR", "ETH", "SOL", "BTC", "USDC"],
    crew: ["sentiment-trader", "intents-arbitrage", "risk-guardian", "sentry"],
    rails: ["NEAR Intents", "Rhea", "Meta Pool"],
    risk: "medium",
    status: "planned",
    rating: 4.9,
  },
];

export const agentById = (id: string) => AGENTS.find((a) => a.id === id);

/** Portrait/glow color: follows the agent's type. */
export const agentHue = (a: Pick<AgentListing, "type">) => AGENT_TYPES[a.type].color;

/** Whether this listing can actually be hired today. */
export const canHire = (a: AgentListing) => AGENT_TYPES[a.type].deployable && a.status === "mvp";

export const RISK_TONE: Record<Risk, "good" | "accent" | "warn" | "bad"> = { low: "good", medium: "accent", high: "warn", degen: "bad" };
export const STATUS_LABEL: Record<Status, string> = { mvp: "MVP · testnet", training: "In training", planned: "Coming soon" };
