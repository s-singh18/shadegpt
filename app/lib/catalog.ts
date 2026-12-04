// Preview catalog for the Agents marketplace and Strategy Vaults.
// Static sample listings: nothing here is live yet, and the UI labels it that way.
// When agents/vaults can be published, this moves behind an API with the same shapes.

export type AgentClass = "Intel" | "Marksman" | "Infiltrator" | "Guardian" | "Quartermaster" | "Warden" | "Swarm";
export type Risk = "low" | "medium" | "high" | "degen";
export type Status = "mvp" | "training" | "planned";

export interface AgentListing {
  id: string;
  codename: string;
  cls: AgentClass;
  tagline: string;
  brief: string;
  /** What the agent watches and how it decides. */
  intel: string[];
  /** What the user sees as proof when they open the agent. */
  proof: string[];
  risk: Risk;
  status: Status;
  /** Placeholder until auditor agents produce real scores. */
  rating: number;
  reviews: number;
  /** Visor/accent color for the pixel portrait. */
  hue: string;
  builder: string;
  featured?: boolean;
}

export const AGENTS: AgentListing[] = [
  {
    id: "nightshade",
    codename: "NIGHTSHADE",
    cls: "Intel",
    tagline: "Reads the crowd so you don't have to.",
    brief:
      "Sentiment agent for blue-chip and mid-cap tokens. Scores X and Telegram chatter, discounts paid shills and bot-farmed bull posting, and only trades when price action and on-chain flows agree with the crowd.",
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
    risk: "medium",
    status: "mvp",
    rating: 4.8,
    reviews: 0,
    hue: "#22e4ff",
    builder: "shadenet",
    featured: true,
  },
  {
    id: "parallax",
    codename: "PARALLAX",
    cls: "Infiltrator",
    tagline: "Sees one price from two angles, and takes the gap.",
    brief:
      "Arbitrage agent. Compares NEAR Intents solver quotes against DEX prices on Ref/Rhea and cross-chain venues, and fills when the spread beats fees and slippage.",
    intel: ["1Click / NEAR Intents quotes", "Rhea (Ref) pool prices", "Fee, gas and bridge-time model", "Quote freshness checks"],
    proof: ["Both quotes side by side at fill time", "Net spread after fees", "Fill receipt from the solver"],
    risk: "low",
    status: "training",
    rating: 4.6,
    reviews: 0,
    hue: "#39ff88",
    builder: "shadenet",
  },
  {
    id: "bulwark",
    codename: "BULWARK",
    cls: "Guardian",
    tagline: "Bodyguard for your bags.",
    brief:
      "Risk agent that sits over your other agents. Enforces stop-losses, trims concentration, moves to stables on drawdown, and can pause any agent it guards.",
    intel: ["Portfolio drawdown and concentration", "Volatility regime", "Your levers"],
    proof: ["Every intervention with the rule that fired", "Before/after allocation"],
    risk: "low",
    status: "training",
    rating: 4.7,
    reviews: 0,
    hue: "#ffd23f",
    builder: "shadenet",
  },
  {
    id: "quartermaster",
    codename: "QUARTERMASTER",
    cls: "Quartermaster",
    tagline: "Keeps idle funds earning.",
    brief: "Yield rotator. Moves idle stables and NEAR between lending markets and liquid staking when the rate difference covers the cost of moving.",
    intel: ["Lending APYs (Rhea Lending / Burrow)", "Liquid staking yields (stNEAR, LiNEAR)", "Utilization and withdrawal liquidity"],
    proof: ["Rate table at each move", "Projected vs. realized yield"],
    risk: "low",
    status: "planned",
    rating: 4.5,
    reviews: 0,
    hue: "#1f6bff",
    builder: "shadenet",
  },
  {
    id: "kestrel",
    codename: "KESTREL",
    cls: "Marksman",
    tagline: "One shot at launch. High risk, by design.",
    brief:
      "Launch sniper for new meme-coin listings. Screens contracts for honeypots and rugs, sizes tiny, takes profit on a schedule. Opt-in only, with its own capped balance.",
    intel: ["New pool and token launches", "Contract and liquidity-lock checks", "Dev-wallet and holder concentration", "Early social traction"],
    proof: ["Safety checks passed at entry", "Entry/exit with timestamps", "Holder distribution snapshot"],
    risk: "degen",
    status: "planned",
    rating: 4.1,
    reviews: 0,
    hue: "#ff4b3e",
    builder: "shadenet",
  },
  {
    id: "warden",
    codename: "WARDEN",
    cls: "Warden",
    tagline: "Audits the agents.",
    brief:
      "Auditor agent. Replays other agents' decisions against their stated strategy, checks that receipts match fills, and produces the star rating you see on every listing.",
    intel: ["Agent receipts and attestation", "Declared strategy vs. actual trades", "Risk-adjusted performance"],
    proof: ["Signed audit report per agent", "Score breakdown behind the stars"],
    risk: "low",
    status: "planned",
    rating: 5,
    reviews: 0,
    hue: "#e6f1ff",
    builder: "shadenet",
  },
  {
    id: "hive",
    codename: "HIVE",
    cls: "Swarm",
    tagline: "A squad, not a soldier.",
    brief:
      "Agent swarm. NIGHTSHADE scouts, PARALLAX executes, BULWARK guards, WARDEN checks. A coordinator only acts when the squad agrees, and each member runs in its own enclave.",
    intel: ["Signals from each squad member", "Quorum rules you set"],
    proof: ["Each member's vote and reason", "Quorum trace for every trade"],
    risk: "medium",
    status: "planned",
    rating: 4.9,
    reviews: 0,
    hue: "#ffb000",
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
    summary: "USDC lent across NEAR lending markets, rotated by QUARTERMASTER when rates move.",
    assets: ["USDC"],
    crew: ["quartermaster"],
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
    summary: "NIGHTSHADE trades NEAR, ETH and SOL on filtered social sentiment. BULWARK guards the downside.",
    assets: ["NEAR", "ETH", "SOL", "USDC"],
    crew: ["nightshade", "bulwark"],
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
    summary: "PARALLAX takes cross-venue spreads between NEAR Intents solvers and DEX pools.",
    assets: ["USDC", "NEAR"],
    crew: ["parallax"],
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
    summary: "The full squad in one vault. Multi-agent quorum, each member attested, every vote on the receipt.",
    assets: ["NEAR", "ETH", "SOL", "BTC", "USDC"],
    crew: ["nightshade", "parallax", "bulwark", "warden"],
    rails: ["NEAR Intents", "Rhea", "Meta Pool"],
    risk: "medium",
    status: "planned",
    rating: 4.9,
  },
];

export const agentById = (id: string) => AGENTS.find((a) => a.id === id);

export const RISK_TONE: Record<Risk, "good" | "accent" | "warn" | "bad"> = { low: "good", medium: "accent", high: "warn", degen: "bad" };
export const STATUS_LABEL: Record<Status, string> = { mvp: "MVP · testnet", training: "In training", planned: "Coming soon" };
