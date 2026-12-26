"use client";
// Agent chat's state, shared by the launcher, the floating panel, the docked column and any page that
// opens the chat with a prompt (the pool page's "Manage with agent"). Messages last for this visit
// only: they are kept in memory, never stored or sent anywhere (the adapter is the mock; see
// lib/client/agentChat.ts). The floating or docked choice persists, like the sidebar's collapse.
import { createContext, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { type ChatAdapter, type ChatMessage, mockChatAdapter, poolFromPath } from "@/lib/client/agentChat";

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
        const r = await adapter.reply(history, { path, pool: poolFromPath(path) });
        setMessages((m) => [...m, { id: nextId(), role: "assistant", text: r.text, actions: r.actions }]);
      } catch (e) {
        setMessages((m) => [...m, { id: nextId(), role: "assistant", text: `Couldn't answer: ${(e as Error).message}` }]);
      } finally {
        setThinking(false);
      }
    },
    [adapter, messages],
  );

  const value = useMemo(
    () => ({ adapter, open, mode, messages, thinking, draft, setDraft, openChat, close, setMode, send, clear }),
    [adapter, open, mode, messages, thinking, draft, openChat, close, setMode, send, clear],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
