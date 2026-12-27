"use client";
// Agent chat's state, shared by the launcher, the floating panel, the docked column and any page that
// opens the chat with a prompt (the pool page's "Manage with agent"). Messages last for this visit
// only: they are kept in memory, never stored or sent anywhere (the adapter is the mock, or in a dev
// build a model on this machine over loopback; see lib/client/agentChat.ts). The floating or docked choice persists, like the sidebar's collapse.
import { createContext, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { MODEL_CATALOG, modelInfo } from "@shade/shared";
import { type ChatAdapter, type ChatMessage, devModelUrl, historyFor, localModelChatAdapter, mockChatAdapter, poolFromPath } from "@/lib/client/agentChat";

/** Dev: the local models the chat can talk to, when the build offers a loopback model server. */
const DEV_URL = devModelUrl();
export const DEV_CHAT_MODELS = DEV_URL ? MODEL_CATALOG.filter((m) => m.host === "local") : [];

function adapterFor(id: string | null, fallback: ChatAdapter): ChatAdapter {
  const m = id ? modelInfo(id) : undefined;
  return DEV_URL && m && m.host === "local" ? localModelChatAdapter(DEV_URL, m) : fallback;
}


export type ChatMode = "floating" | "docked";

const MODE_KEY = "shadegpt.agentChatMode";
const MODE_EVENT = "shadegpt:agent-chat-mode";

function subscribeMode(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(MODE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(MODE_EVENT, onChange);
  };
}

interface AgentChatState {
  /** The adapter behind the primary model: the mock unless a dev model is chosen. */
  adapter: ChatAdapter;
  /** Dev: the catalog model replying (null: the default adapter), and a second one to compare against. */
  chatModel: string | null;
  setChatModel: (id: string | null) => void;
  compareModel: string | null;
  setCompareModel: (id: string | null) => void;
  open: boolean;
  mode: ChatMode;
  messages: ChatMessage[];
  thinking: boolean;
  /** Text to place in the input the next time the panel renders it. */
  draft: string;
  setDraft: (t: string) => void;
  /** Open the chat, optionally with a prompt in the input (not sent). */
  openChat: (prompt?: string) => void;
  close: () => void;
  setMode: (m: ChatMode) => void;
  /** Send a message, with the page it was sent from (read by the chat UI, under Suspense). */
  send: (text: string, path: string) => Promise<void>;
  clear: () => void;
}

const Ctx = createContext<AgentChatState | null>(null);

export function useAgentChat(): AgentChatState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAgentChat outside AgentChatProvider");
  return v;
}

export function AgentChatProvider({ children, adapter = mockChatAdapter }: { children: ReactNode; adapter?: ChatAdapter }) {
  const mode = useSyncExternalStore<ChatMode>(subscribeMode, () => (localStorage.getItem(MODE_KEY) === "docked" ? "docked" : "floating"), () => "floating");
  const setMode = useCallback((m: ChatMode) => {
    localStorage.setItem(MODE_KEY, m);
    window.dispatchEvent(new Event(MODE_EVENT));
  }, []);
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [thinking, setThinking] = useState(false);
  const [draft, setDraft] = useState("");
  const [chatModel, setChatModel] = useState<string | null>(null);
  const [compareModel, setCompareModel] = useState<string | null>(null);
  const primary = useMemo(() => adapterFor(chatModel, adapter), [chatModel, adapter]);
  const seq = useRef(0);
  const nextId = () => `m${++seq.current}`;

  const openChat = useCallback((prompt?: string) => {
    if (prompt !== undefined) setDraft(prompt);
    setOpen(true);
  }, []);
  const close = useCallback(() => setOpen(false), []);
  const clear = useCallback(() => setMessages([]), []);

  const send = useCallback(
    async (text: string, path: string) => {
      const t = text.trim();
      if (!t) return;
      const user: ChatMessage = { id: nextId(), role: "user", text: t };
      const history = [...messages, user];
      setMessages(history);
      setDraft("");
      setThinking(true);
      // One reply per model, one after another: a single local server swaps models between requests.
      const targets = compareModel && compareModel !== chatModel ? [chatModel, compareModel] : [chatModel];
      try {
        for (const target of targets) {
          const model = target ?? undefined;
          try {
            const r = await adapterFor(target, adapter).reply(historyFor(history, target), { path, pool: poolFromPath(path) });
            setMessages((m) => [...m, { id: nextId(), role: "assistant", text: r.text, actions: r.actions, model }]);
          } catch (e) {
            setMessages((m) => [...m, { id: nextId(), role: "assistant", text: `Couldn't answer: ${(e as Error).message}`, model }]);
          }
        }
      } finally {
        setThinking(false);
      }
    },
    [adapter, messages, chatModel, compareModel],
  );

  const value = useMemo(
    () => ({ adapter: primary, chatModel, setChatModel, compareModel, setCompareModel, open, mode, messages, thinking, draft, setDraft, openChat, close, setMode, send, clear }),
    [primary, chatModel, compareModel, open, mode, messages, thinking, draft, openChat, close, setMode, send, clear],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
