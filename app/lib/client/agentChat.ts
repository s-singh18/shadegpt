// Agent chat: the assistant that suggests strategies and sets up agents to manage a position.
//
// Three adapters. The live one (enclaveChat.ts) runs on the same path as agent decisions: each turn
// sealed to the attested enclave, which asks NEAR AI over E2EE, with no plaintext reaching our
// server (CLAUDE.md rule 3). The mock answers from canned replies, in this tab only, for visitors
// who aren't signed in or when no verified enclave is up. Dev builds can also talk to a model on
// this machine (below).

export type ChatRole = "user" | "assistant";

/** Something the reply offers to do. The UI renders each as a card or button. */
export type ChatAction =
  /** Go to a page, optionally to a tab on it (a URL hash). */
  | { kind: "open"; label: string; href: string }
  /** Start creating an agent. */
  | { kind: "create-agent"; label: string; href: string }
  /** Hand a pool position to an agent. Planned: no agent type manages a pool position yet. */
  | { kind: "manage-position"; label: string; pool: string; planned: true };

export interface ChatMessage {
  id: string;
  role: ChatRole;
  text: string;
  actions?: ChatAction[];
  /** The catalog model that wrote an assistant reply, when the chat talks to a real model. */
  model?: string;
  /** Where a reply came from when it isn't a catalog model, e.g. "Qwen3.8-27B · E2EE". */
  via?: string;
}

/** What the chat knows about where it was opened. Public data only. */
export interface ChatContext {
  path: string;
  /** The pool page's pair ("sol-usdc"), when the chat is opened on one. */
  pool?: string;
}

export interface ChatReply {
  text: string;
  actions: ChatAction[];
  /** Where the reply came from, shown above it (the enclave adapter sets it). */
  via?: string;
}

export interface ChatAdapter {
  /** Whether replies come from a model. The UI labels sample replies until this is true. */
  live: boolean;
  reply(history: ChatMessage[], context: ChatContext): Promise<ChatReply>;
}

/** The pool pair in a /pool/<pair> path, if any. */
export function poolFromPath(path: string): string | undefined {
  const m = /^\/pool\/([^/?#]+)/.exec(path);
  return m ? decodeURIComponent(m[1]!) : undefined;
}

const pairName = (pair: string) => pair.toUpperCase().replace("-", " / ");

/** Starter prompts for the chat's empty state, by page. */
export function suggestions(context: ChatContext): string[] {
  if (context.pool) return [`Manage my ${pairName(context.pool)} position`, "Suggest a liquidity strategy", "How private is my position?"];
  return ["Suggest a strategy", "Create an agent", "How private is my position?"];
}

type Intent = "manage" | "strategy" | "create" | "privacy" | "position" | "unknown";

export function intentOf(text: string): Intent {
  const t = text.toLowerCase();
  if (/\b(manage|rebalance|look after|watch)\b/.test(t)) return "manage";
  if (/\b(create|new|make|build)\b.*\bagent\b|\bagent\b.*\b(create|new|make|build)\b/.test(t)) return "create";
  if (/\b(strateg|idea|suggest|what should)/.test(t)) return "strategy";
  if (/\b(privacy|private|hidden|who can see|leak|public)\b/.test(t)) return "privacy";
  if (/\b(position|balance|earning|apr|share value|pool)\b/.test(t)) return "position";
  return "unknown";
}

function cannedReply(text: string, context: ChatContext): ChatReply {
  const pool = context.pool;
  const poolHref = pool ? `/pool/${pool}` : "/pool";
  switch (intentOf(text)) {
    case "manage":
      return {
        text:
          `An agent could look after your ${pool ? pairName(pool) : "pool"} position for you: add from your private balance when the APR is high, and withdraw when SOL moves past ` +
          "a range you set. Its limits would be checked in code before anything is signed, like your trading agents' levers. Agents that manage a position in this " +
          "pool aren't built yet; for now you can add and withdraw yourself from the panel on the pool page. There is an LP agent for Orca's SOL/USDC pool: it provides " +
          "from a wallet of its own only while fees beat the estimated loss to arbitrage.",
        actions: [
          { kind: "manage-position", label: "Agent to manage this position", pool: pool ?? "sol-usdc", planned: true },
          { kind: "open", label: "Add or withdraw", href: poolHref },
          { kind: "create-agent", label: "LP agent on Orca SOL/USDC", href: "/agents/lp-manager" },
        ],
      };
    case "create":
      return {
        text: "A trading agent trades your private balance inside levers you set: a thesis, a per-trade cap, a daily loss limit and how often it may trade. Copilot mode asks you to sign every trade.",
        actions: [{ kind: "create-agent", label: "Create a trading agent", href: "/agents/new?type=financial" }],
      };
    case "strategy":
      return {
        text: pool
          ? "One simple split: keep what you plan to trade in your private balance, and add the rest to the pool to earn the fee. The pool's value moves with SOL's price and with what traders win or lose against it, so only add what you're comfortable holding through a SOL move."
          : "A conservative start: a trading agent on Copilot with a small per-trade cap and a daily loss limit, so you sign each trade while you learn how it reasons.",
        actions: pool
          ? [
              { kind: "open", label: "Add to the pool", href: poolHref },
              { kind: "create-agent", label: "Create a trading agent", href: "/agents/new?type=financial" },
            ]
          : [{ kind: "create-agent", label: "Create a trading agent", href: "/agents/new?type=financial" }],
      };
    case "privacy":
      return {
        text:
          "Hidden: your private balance, what you have in the pool, and each swap's or move's size and direction. They're encrypted in this tab and computed by the Arcium cluster. " +
          "Public: that your wallet has a private balance, every shield and unshield amount, when you act, and each epoch's net flow. If you're the only one acting in an epoch, its net is your order.",
        actions: [{ kind: "open", label: "Your private balance", href: `${poolHref}#balance` }],
      };
    case "position":
      return {
        text: "Your position has two parts. Your private balance is what you and your agent trade; it earns nothing. What you've added to the pool earns the fee and moves with the share value, and you withdraw it to your private balance before trading it.",
        actions: [{ kind: "open", label: "See your position", href: poolHref }],
      };
    default:
      return {
        text: "I can suggest a strategy, explain your position or privacy, or help set up an agent. Try one of the suggestions below.",
        actions: [],
      };
  }
}

// ── Dev: chat straight to a model on this machine ──
//
// For trying our fine-tune and its base side by side. The browser calls an OpenAI-compatible server
// on loopback (mlx_lm.server, which sends CORS headers), so the conversation never reaches our
// server (rule 3). There is no TEE and no attestation, so it is offered only when the build sets
// NEXT_PUBLIC_DEV_MODELS=1 and NEXT_PUBLIC_DEV_MODEL_URL points at loopback.

/** True for localhost, 127.x.x.x and ::1, over http or https. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

/** The dev model server's base URL (…/v1), or null when this build doesn't offer one. */
export function devModelUrl(env: { devModels?: string; url?: string } = { devModels: process.env.NEXT_PUBLIC_DEV_MODELS, url: process.env.NEXT_PUBLIC_DEV_MODEL_URL }): string | null {
  if (env.devModels !== "1" || !env.url || !isLoopbackUrl(env.url)) return null;
  return env.url.replace(/\/$/, "");
}

/** The model a chat reply came from, when the chat talks to a real model. */
export interface ChatModelRef {
  id: string;
  label: string;
  providerModel: string;
  /** mlx_lm.server's per-request adapter path, relative to where the server runs. */
  adapter?: string;
}

/** What one model saw of the conversation: every user turn, and only its own replies. */
export function historyFor(messages: ChatMessage[], model: string | null): ChatMessage[] {
  return messages.filter((m) => m.role === "user" || (m.model ?? null) === model);
}

const DEV_SYSTEM = "You are ShadeGPT's trading assistant. Answer briefly and plainly.";

/** The request body for one dev chat turn. Exported for tests. */
export function devChatRequest(model: ChatModelRef, history: ChatMessage[]) {
  return {
    model: model.providerModel,
    ...(model.adapter ? { adapters: model.adapter } : {}),
    messages: [{ role: "system", content: DEV_SYSTEM }, ...history.map((m) => ({ role: m.role, content: m.text }))],
    temperature: 0,
    max_tokens: 800,
  };
}

export function localModelChatAdapter(baseUrl: string, model: ChatModelRef, fetchFn: typeof fetch = fetch): ChatAdapter {
  if (!isLoopbackUrl(baseUrl)) throw new Error("the dev model server must be on loopback");
  return {
    live: true,
    async reply(history) {
      const res = await fetchFn(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(devChatRequest(model, history)),
      });
      if (!res.ok) throw new Error(`model server answered ${res.status}`);
      const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      return { text: body.choices?.[0]?.message?.content?.trim() || "(empty reply)", actions: [] };
    },
  };
}

/** Canned replies, in this tab only. Labelled as sample replies in the UI. */
export const mockChatAdapter: ChatAdapter = {
  live: false,
  async reply(history, context) {
    const last = [...history].reverse().find((m) => m.role === "user");
    return cannedReply(last?.text ?? "", context);
  },
};
