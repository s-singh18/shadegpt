"use client";
// Agent chat's UI: a launcher in the bottom-right corner (the Toaster has the bottom-left), opening
// either a floating panel or a column docked to the right of the page. Docking applies from the lg
// breakpoint; on smaller screens the chat always floats, as a bottom sheet.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef } from "react";
import { type ChatAction, type ChatMessage, poolFromPath, suggestions } from "@/lib/client/agentChat";
import { Glyph } from "../Sidebar";
import { Pill, Spinner, cx } from "../ui";
import { modelInfo } from "@shade/shared";
import { DEV_CHAT_MODELS, useAgentChat } from "./AgentChatProvider";

/** Dev builds with a loopback model server: choose the model that replies, and one to compare against. */
function DevModelBar() {
  const { chatModel, setChatModel, compareModel, setCompareModel } = useAgentChat();
  if (DEV_CHAT_MODELS.length === 0) return null;
  const sel = "min-w-0 flex-1 rounded-sm border border-line-bright bg-panel-2 px-1.5 py-1 text-xs";
  return (
    <div className="flex items-center gap-2 border-b border-line px-3 py-2">
      <select aria-label="Chat model" className={sel} value={chatModel ?? ""} onChange={(e) => setChatModel(e.target.value || null)}>
        <option value="">Sample replies</option>
        {DEV_CHAT_MODELS.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
      <span className="text-[10px] uppercase text-faint">vs</span>
      <select aria-label="Compare with" className={sel} value={compareModel ?? ""} onChange={(e) => setCompareModel(e.target.value || null)}>
        <option value="">No comparison</option>
        {DEV_CHAT_MODELS.filter((m) => m.id !== chatModel).map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function ActionCard({ action }: { action: ChatAction }) {
  const path = usePathname();
  if (action.kind === "manage-position")
    return (
      <div className="rounded-sm border border-line-bright bg-panel-2/60 px-3 py-2">
        <p className="flex items-center justify-between gap-2 text-xs font-semibold">
          {action.label} <Pill tone="warn">planned</Pill>
        </p>
        <p className="mt-1 text-xs text-faint">Agents that manage a pool position within limits you set are on the roadmap. Nothing is created yet.</p>
      </div>
    );
  const cls =
    "inline-flex items-center gap-1 rounded-sm border border-line-bright px-2.5 py-1 text-xs font-semibold text-text transition hover:border-accent/60 hover:text-accent";
  const [base, hash] = action.href.split("#");
  // A hash on the current page goes through the browser, so the page's hashchange listener sees it.
  if (hash && base === path)
    return (
      <a href={`#${hash}`} className={cls}>
        {action.label} →
      </a>
    );
  return (
    <Link href={action.href} className={cls}>
      {action.label} →
    </Link>
  );
}

function Message({ m }: { m: ChatMessage }) {
  const mine = m.role === "user";
  return (
    <li className={cx("flex flex-col gap-2", mine ? "items-end" : "items-start")}>
      <p className={cx("max-w-[90%] rounded-md px-3 py-2 text-sm leading-relaxed", mine ? "bg-accent/15 text-text" : "border border-line bg-panel-2/60 text-dim")}>
        <span className="sr-only">{mine ? "You: " : "Agent chat: "}</span>
        {m.model && <span className="mb-1 block font-mono text-[10px] uppercase text-accent">{modelInfo(m.model)?.label ?? m.model}</span>}
        <span className="whitespace-pre-wrap">{m.text}</span>
      </p>
      {!!m.actions?.length && (
        <div className="flex max-w-[90%] flex-col items-start gap-2">
          {m.actions.map((a) => (
            <ActionCard key={a.label} action={a} />
          ))}
        </div>
      )}
    </li>
  );
}

/** The chat itself: header, messages, starter prompts, input. Shared by both modes. */
function ChatBody({ docked }: { docked: boolean }) {
  const { adapter, messages, thinking, draft, setDraft, send, close, setMode, clear, open, chatModel, compareModel } = useAgentChat();
  const devModel = chatModel !== null || compareModel !== null;
  const path = usePathname();
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLOListElement>(null);
  // Docked mode renders this twice (the column from lg up, the sheet below), so ids must be unique.
  const inputId = useId();
  const starters = suggestions({ path, pool: poolFromPath(path) });

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open, draft]);
  useEffect(() => {
    log.current?.lastElementChild?.scrollIntoView({ block: "end" });
  }, [messages.length, thinking]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 border-b border-line px-3 py-2.5">
        <Glyph name="agent" className="size-4 text-accent" />
        <h2 className="text-sm font-semibold">Agent chat</h2>
        {devModel ? <Pill tone="bad">dev model · no TEE</Pill> : !adapter.live && <Pill tone="warn">sample</Pill>}
        <div className="ml-auto flex items-center gap-1">
          {messages.length > 0 && (
            <button type="button" onClick={clear} className="rounded-sm px-2 py-1 text-xs text-dim hover:text-text">
              Clear
            </button>
          )}
          <button
            type="button"
            onClick={() => setMode(docked ? "floating" : "docked")}
            className="hidden rounded-sm px-2 py-1 text-xs text-dim hover:text-text lg:inline"
            aria-label={docked ? "Float the chat" : "Dock the chat to the page"}
          >
            {docked ? "Float" : "Dock"}
          </button>
          <button type="button" onClick={close} aria-label="Close Agent chat" className="rounded-sm px-2 py-1 text-dim hover:text-text">
            ✕
          </button>
        </div>
      </header>
      <DevModelBar />

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {devModel && (
          <p className="mb-3 rounded-sm border border-bad/40 bg-bad/5 px-2.5 py-1.5 font-mono text-[11px] text-bad">
            <span className="font-semibold">DEV ·</span> Replies come from a model on this machine, over loopback: no TEE, no attestation. Our server sees nothing. Don&apos;t paste a real strategy.
          </p>
        )}
        {!devModel && !adapter.live && (
          <p className="mb-3 rounded-sm border border-warn/40 bg-warn/5 px-2.5 py-1.5 font-mono text-[11px] text-warn">
            <span className="font-semibold">PREVIEW ·</span> Sample replies: Agent chat isn&apos;t connected to a model yet. Nothing you type leaves this tab.
          </p>
        )}
        {messages.length === 0 && (
          <p className="mb-3 text-sm text-dim">Ask for a strategy, an explanation of your position, or an agent to manage it.</p>
        )}
        <ol ref={log} aria-live="polite" aria-label="Messages" className="space-y-3">
          {messages.map((m) => (
            <Message key={m.id} m={m} />
          ))}
          {thinking && (
            <li className="flex items-center gap-2 text-xs text-faint">
              <Spinner /> Thinking…
            </li>
          )}
        </ol>
      </div>

      {messages.length === 0 && (
        <div className="flex flex-wrap gap-1.5 px-3 pb-2">
          {starters.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => void send(s, path)}
              className="rounded-full border border-line-bright px-2.5 py-1 text-xs text-dim transition hover:border-accent/60 hover:text-accent"
            >
              {s}
            </button>
          ))}
        </div>
      )}

      <form
        className="flex items-end gap-2 border-t border-line p-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          void send(draft, path);
        }}
      >
        <label htmlFor={inputId} className="sr-only">
          Message Agent chat
        </label>
        <textarea
          id={inputId}
          ref={input}
          rows={2}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(draft, path);
            }
          }}
          placeholder="Ask about strategies or agents…"
          className="min-h-0 flex-1 resize-none rounded-sm border border-line-bright bg-panel-2 px-2.5 py-2 text-sm placeholder:text-faint focus:border-accent/60 focus:outline-none"
        />
        <button
          type="submit"
          disabled={!draft.trim() || thinking}
          className="rounded-sm bg-accent px-3 py-2 text-xs font-semibold uppercase text-ink transition hover:brightness-110 disabled:opacity-40"
        >
          Send
        </button>
      </form>
    </div>
  );
}

/** The docked column. The layout places it beside <main>; it renders only when open and docked, from lg up. */
export function AgentChatDock() {
  const { open, mode } = useAgentChat();
  if (!open || mode !== "docked") return null;
  return (
    <aside aria-label="Agent chat" className="sticky top-14 hidden h-[calc(100dvh-3.5rem)] w-[360px] shrink-0 border-l border-line bg-panel/90 backdrop-blur lg:block">
      <ChatBody docked />
    </aside>
  );
}

/** The launcher, and the floating panel (also used for docked mode below lg). */
export function AgentChatFloating() {
  const { open, mode, openChat, close } = useAgentChat();
  const docked = mode === "docked";
  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={() => openChat()}
          className="fixed bottom-4 right-4 z-40 inline-flex items-center gap-2 rounded-sm border border-accent/60 bg-panel/95 px-3.5 py-2.5 text-sm font-semibold text-text shadow-[3px_3px_0_0_rgb(168_85_247)] backdrop-blur transition hover:border-accent hover:text-accent"
        >
          <Glyph name="agent" className="size-4 text-accent" />
          Agent chat
        </button>
      )}
      {open && (
        <div
          role="dialog"
          aria-label="Agent chat"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              close();
            }
          }}
          className={cx(
            "fixed inset-x-2 bottom-2 z-40 h-[min(560px,80dvh)] overflow-hidden rounded-md border border-line-bright bg-panel/95 shadow-2xl backdrop-blur",
            "sm:inset-x-auto sm:bottom-4 sm:right-4 sm:w-[380px]",
            docked && "lg:hidden",
          )}
        >
          <ChatBody docked={false} />
        </div>
      )}
    </>
  );
}
