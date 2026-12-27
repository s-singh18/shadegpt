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
    builder: "shadegpt",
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
    examplePrompt: "Every evaluation, buy about $25 of SOL with USDC. If Fear & Greed is under 25, buy $50 instead. Never let USDC fall below the reserve floor.",
    risk: "low",
    status: "mvp",
    rating: 4.7,
    builder: "shadegpt",
  },
  {
    id: "intents-arbitrage",
    name: "Cross-Venue Arbitrage",
    type: "financial",
    tagline: "Sees one price from two angles, and takes the gap.",
    brief: "Compares Jupiter aggregator quotes against prices on individual Solana DEXs, and fills when the spread beats fees and slippage.",
    intel: ["Jupiter aggregator quotes", "Orca and Raydium pool prices", "Fee and priority-fee model", "Quote freshness checks"],
    proof: ["Both quotes side by side at fill time", "Net spread after fees", "Fill transaction signature"],
    examplePrompt: "Take spreads between Jupiter quotes and Orca pools on SOL/USDC when the net gap after fees is above 0.4%.",
    risk: "low",
    status: "training",
    rating: 4.6,
    builder: "shadegpt",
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
    builder: "shadegpt",
  },
  {
    id: "yield-rotator",
    name: "Yield & Staking Rotator",
    type: "financial",
    tagline: "Keeps idle funds earning.",
    brief: "Moves idle stables and SOL between lending markets and liquid staking when the rate difference covers the cost of moving.",
    intel: ["Lending APYs (Kamino, MarginFi)", "Liquid staking yields (jitoSOL, mSOL)", "Utilization and withdrawal liquidity"],
    proof: ["Rate table at each move", "Projected vs. realized yield"],
    examplePrompt: "Keep SOL liquid-staked in whichever of jitoSOL or mSOL pays more. Lend idle USDC where the rate is highest, if utilization is under 85%.",
    risk: "low",
    status: "planned",
    rating: 4.5,
    builder: "shadegpt",
  },
  {
    id: "lp-manager",
    name: "Liquidity Pool Manager",
    type: "financial",
    tagline: "Provides liquidity and keeps it in range.",
    brief: "Provides liquidity to an Orca pool only while its fees beat the estimated loss to arbitrage, recentres after the price has stayed out of range a while, and steps out when fees fall behind. Rules decide; the limits are checked in code.",
    intel: ["The pool's own 5-minute volume and volatility", "Fees against estimated arbitrage loss (LVR)", "Your position and wallet, read from chain each run"],
    proof: ["Fees earned vs. estimated arbitrage loss", "Every open, recentre and close with its reason and transactions"],
    examplePrompt:
      "Provide SOL/USDC liquidity in a ±5% range only while fees beat the estimated arbitrage loss. Recentre after an hour out of range; step out when fees fall behind.",
    risk: "medium",
    status: "mvp",
    rating: 4.3,
    builder: "shadegpt",
  },
  {
    id: "leverage-trader",
    name: "Leverage Trader",
    type: "financial",
    tagline: "Follows the trend with leverage, and a stop on every position.",
    brief:
      "Trades SOL-PERP on Jupiter Perps: long when SOL's 7-, 14- and 30-day trends all point up, short when all three point down (but not while Bitcoin's 30-day trend is up), flat otherwise. Every position opens with a stop-loss, sized so a stop-out costs about 5% of the account, and at most $100 is traded. Rules decide; the limits are checked in code.",
    intel: [
      "SOL's hourly closes: the 7-, 14- and 30-day trend readings at 00:00 UTC",
      "Bitcoin's 30-day trend, which can veto a new short",
      "Daily volatility, which sets how far away the stop sits",
      "Jupiter's fees, borrow rate and quoted liquidation price",
      "Your position and the agent's wallet, read from chain each run",
    ],
    proof: ["Every open, stop and close with its reason and transactions", "The trend readings and stop behind each trade", "P&L after fees and borrow against the loss limit"],
    examplePrompt:
      "Trade SOL-PERP with the trend: long when the 7-, 14- and 30-day trends all point up, short when all three point down, flat otherwise; no new short while Bitcoin's 30-day trend is up. 2x leverage, a stop on every position, 5% risk per trade, stand down after a 25% loss.",
    risk: "high",
    status: "mvp",
    rating: 4.2,
    builder: "shadegpt",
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
    builder: "shadegpt",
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
    builder: "shadegpt",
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
    builder: "shadegpt",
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
    builder: "shadegpt",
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
    builder: "shadegpt",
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
    builder: "shadegpt",
  },
];

export type Rarity = "common" | "rare" | "epic" | "legendary";
export const agentById = (id: string) => AGENTS.find((a) => a.id === id);

/** Portrait/glow color: follows the agent's type. */
export const agentHue = (a: Pick<AgentListing, "type">) => AGENT_TYPES[a.type].color;

/** Whether this listing can actually be hired today. */
export const canHire = (a: AgentListing) => AGENT_TYPES[a.type].deployable && a.status === "mvp";

export const RISK_TONE: Record<Risk, "good" | "accent" | "warn" | "bad"> = { low: "good", medium: "accent", high: "warn", degen: "bad" };
export const STATUS_LABEL: Record<Status, string> = { mvp: "MVP · testnet", training: "In training", planned: "Coming soon" };
