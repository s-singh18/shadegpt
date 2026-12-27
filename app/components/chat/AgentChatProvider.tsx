"use client";
// Agent chat's state, shared by the launcher, the floating panel, the docked column and any page that
// opens the chat with a prompt (the pool page's "Manage with agent"). Messages last for this visit
// only: they are kept in memory in this tab. Signed in with a verified enclave, each turn goes sealed
// through the enclave to NEAR AI (lib/client/enclaveChat.ts); otherwise replies are the mock's.
// The floating or docked choice persists, like the sidebar's collapse.
import { createContext, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { type ChatAdapter, type ChatMessage, historyFor, mockChatAdapter, poolFromPath } from "@/lib/client/agentChat";
import { enclaveChatAdapter } from "@/lib/client/enclaveChat";
import { useApp } from "../Providers";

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
  /** The enclave's adapter when live, else the mock. */
  adapter: ChatAdapter;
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
  // Live when signed in and the enclave verified: enclavePubKey is null for an unverified one.
  const { accountId, receiptKey, enclavePubKey } = useApp();
  const base = useMemo(
    () => (accountId && receiptKey && enclavePubKey ? enclaveChatAdapter({ accountId, receiptKey, enclavePubKey }) : adapter),
    [accountId, receiptKey, enclavePubKey, adapter],
  );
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
      try {
        const r = await base.reply(historyFor(history, null), { path, pool: poolFromPath(path) });
        setMessages((m) => [...m, { id: nextId(), role: "assistant", text: r.text, actions: r.actions, ...(r.via ? { via: r.via } : {}) }]);
      } catch (e) {
        setMessages((m) => [...m, { id: nextId(), role: "assistant", text: `Couldn't answer: ${(e as Error).message}` }]);
      } finally {
        setThinking(false);
      }
    },
    [base, messages],
  );

  const value = useMemo(
    () => ({ adapter: base, open, mode, messages, thinking, draft, setDraft, openChat, close, setMode, send, clear }),
    [base, open, mode, messages, thinking, draft, openChat, close, setMode, send, clear],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
