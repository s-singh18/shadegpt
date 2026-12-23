"use client";
// One way to run a user action: spinner while it runs, fresh data after, then a toast.
//
// The order matters. Reloads finish BEFORE the success toast, so by the time the alert pops up
// the components on screen already show the new state (a paused pill, a new balance, an agent in
// the list) instead of the toast racing a stale screen.
import { useCallback, useEffect, useRef, useState } from "react";
import { reloadPoll } from "./poll";
import { toast } from "./toast";

/** A poll key to reload, or any async refresh (e.g. refreshEnclave, reloadUntil). */
export type Reload = string | (() => Promise<unknown>);

export interface ActionOptions<T> {
  /** Success toast title, or a function of the result (return null for no toast). */
  success?: string | ((value: T) => string | null);
  successBody?: string | ((value: T) => string | undefined);
  /** Show a spinner toast while it runs, which turns into the success or error toast. For slow, multi-step actions. */
  pending?: string;
  /** Refreshed in parallel after the action succeeds and before the success toast. */
  reload?: Reload[];
  /** Runs after the success toast: navigation, or starting a watchUntil for the agent's part. */
  then?: (value: T) => void;
  /** Title of the error toast. The error message becomes its body. */
  errorTitle?: string;
  /** False when the caller shows the error inline instead (a form or modal with its own ErrorNote). Cancellations still toast. */
  errorToast?: boolean;
}

export type ActionResult<T> = { ok: true; value: T } | { ok: false; error: string; cancelled: boolean };

const CANCELLED = /user rejected|rejected by user|user denied|denied by user|cancel+ed|closed the window|popup.*closed/i;

/** True for "the user said no in the wallet", which is not an error worth shouting about. */
export function isCancellation(message: string): boolean {
  return CANCELLED.test(message);
}

async function runReloads(reloads: Reload[] | undefined): Promise<void> {
  if (!reloads?.length) return;
  // A failed refresh must not turn a successful action into an error: the poller keeps the old
  // data and reports its own error, and the next tick catches up.
  await Promise.all(reloads.map((r) => (typeof r === "string" ? reloadPoll(r) : r()).catch(() => {})));
}

/** The framework-free core of useAction: run, reload, then toast. Never throws. */
export async function performAction<T>(fn: () => Promise<T>, opts: ActionOptions<T> = {}): Promise<ActionResult<T>> {
  const pendingId = opts.pending ? toast.push({ tone: "pending", title: opts.pending }) : null;
  let value: T;
  try {
    value = await fn();
  } catch (e) {
    const error = (e as Error)?.message || String(e);
    const cancelled = isCancellation(error);
    const t = cancelled ? { tone: "warn" as const, title: "Cancelled", body: "Nothing was signed or sent." } : { tone: "bad" as const, title: opts.errorTitle ?? "Something went wrong", body: error };
    if (!cancelled && opts.errorToast === false) {
      if (pendingId !== null) toast.dismiss(pendingId);
    } else if (pendingId !== null) toast.update(pendingId, t);
    else toast.push(t);
    return { ok: false, error, cancelled };
  }
  await runReloads(opts.reload);
  const title = typeof opts.success === "function" ? opts.success(value) : opts.success;
  const body = typeof opts.successBody === "function" ? opts.successBody(value) : opts.successBody;
  if (title) {
    if (pendingId !== null) toast.update(pendingId, { tone: "good", title, body });
    else toast.push({ tone: "good", title, body });
  } else if (pendingId !== null) {
    toast.dismiss(pendingId);
  }
  opts.then?.(value);
  return { ok: true, value };
}

/**
 * Per-component action runner. `busy` names the action in flight (one at a time per component),
 * so each button can show its own spinner while its siblings stay put but disabled.
 *
 *   const { run, busy } = useAction();
 *   <Button loading={busy === "pause"} disabled={!!busy} onClick={() => run("pause", ...)}>
 */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async <T,>(name: string, fn: () => Promise<T>, opts?: ActionOptions<T>): Promise<ActionResult<T> | null> => {
    if (busyRef.current) return null; // a double click, or a sibling action still running
    busyRef.current = name;
    setBusy(name);
    try {
      return await performAction(fn, opts);
    } finally {
      busyRef.current = null;
      if (mounted.current) setBusy(null);
    }
  }, []);

  return { run, busy };
}
