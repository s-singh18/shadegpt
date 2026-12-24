"use client";
// The alert stack, bottom-right. Reads lib/client/toast.ts.
//
// Modal and Drawer are native <dialog>s opened with showModal(), which puts them in the browser's
// top layer above any z-index, and makes everything outside them inert. So the stack is a manual
// popover (also top layer), portaled into the topmost open modal dialog when there is one, and
// re-shown whenever a dialog opens or a toast arrives so it lands above the newest layer and its
// close buttons stay clickable.
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { type Toast, type ToastTone, dismiss, subscribeToasts, toastSnapshot } from "@/lib/client/toast";
import { Spinner, cx } from "./ui";

const EMPTY: readonly Toast[] = [];

const TONE: Record<ToastTone, { bar: string; icon: string; label: string }> = {
  pending: { bar: "bg-accent", icon: "text-accent", label: "In progress" },
  good: { bar: "bg-good", icon: "text-good", label: "Done" },
  warn: { bar: "bg-warn", icon: "text-warn", label: "Heads up" },
  bad: { bar: "bg-bad", icon: "text-bad", label: "Error" },
};

/** The topmost open modal dialog, or null. Later in the DOM is not the same as later in the top layer, but close enough here: only one is open at a time, or a Modal inside the Drawer. */
function topDialog(): HTMLDialogElement | null {
  const open = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].filter((d) => d.matches(":modal"));
  return open.at(-1) ?? null;
}

/** Re-read the top dialog whenever any dialog opens, closes, mounts or unmounts. */
function subscribeDialogs(onChange: () => void): () => void {
  const mo = new MutationObserver(onChange);
  mo.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open"], childList: true });
  return () => mo.disconnect();
}

const noDialog = () => null;

export function Toaster() {
  const toasts = useSyncExternalStore(subscribeToasts, toastSnapshot, () => EMPTY);
  // Null on the server and during hydration, so the portal only renders in the browser.
  const target = useSyncExternalStore(subscribeDialogs, topDialog, noDialog);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  if (!hydrated) return null;
  return createPortal(<Stack key={target ? "dialog" : "body"} toasts={toasts} />, target ?? document.body);
}

const noSubscribe = () => () => {};

function Stack({ toasts }: { toasts: readonly Toast[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const lastCount = useRef(0);

  // Show while there is something to show; re-show on a new toast so it rises above any layer
  // opened since. Mounting in a new dialog remounts this component, which shows it again too.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof el.showPopover !== "function") return;
    // The dialog we're portaled into can leave the DOM in the same commit as a toast (sign-out
    // closes the drawer and toasts). The dialog observer then re-targets body, remounting this.
    if (!el.isConnected) return;
    const isOpen = el.matches(":popover-open");
    if (toasts.length === 0) {
      if (isOpen) el.hidePopover();
    } else if (!isOpen || toasts.length > lastCount.current) {
      if (isOpen) el.hidePopover();
      el.showPopover();
    }
    lastCount.current = toasts.length;
  }, [toasts]);

  return (
    <div
      ref={ref}
      popover="manual"
      role="region"
      aria-label="Notifications"
      className="pointer-events-none fixed inset-auto bottom-4 right-4 m-0 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2 overflow-visible border-0 bg-transparent p-0 text-text"
    >
      {/* Polite for progress and success; errors announce themselves with role=alert below. */}
      <ol aria-live="polite" className="flex flex-col gap-2">
        {toasts.map((t) => (
          <ToastItem key={t.id} t={t} />
        ))}
      </ol>
    </div>
  );
}

function ToastItem({ t }: { t: Toast }) {
  const tone = TONE[t.tone];
  return (
    <li
      data-testid="toast"
      data-tone={t.tone}
      role={t.tone === "bad" ? "alert" : "status"}
      className="toast-in pointer-events-auto relative flex items-start gap-3 overflow-hidden rounded-sm border border-line-bright bg-panel/95 py-3 pl-4 pr-2 text-sm shadow-[4px_4px_0_0_rgb(13_6_38/0.8)] backdrop-blur"
    >
      <span aria-hidden className={cx("absolute inset-y-0 left-0 w-1", tone.bar)} />
      <span className={cx("mt-0.5 text-base leading-none", tone.icon)}>
        {t.tone === "pending" ? <Spinner /> : <span aria-hidden>{t.tone === "good" ? "✓" : t.tone === "bad" ? "✕" : "!"}</span>}
        <span className="sr-only">{tone.label}: </span>
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-text">{t.title}</p>
        {t.body && <p className="mt-0.5 break-words text-dim">{t.body}</p>}
      </div>
      <button
        type="button"
        onClick={() => dismiss(t.id)}
        aria-label="Dismiss notification"
        className="-my-1 rounded-sm px-2 py-1 text-faint transition hover:bg-panel-2 hover:text-text focus-visible:text-text"
      >
        ✕
      </button>
    </li>
  );
}
