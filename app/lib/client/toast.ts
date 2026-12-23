// App-wide alerts: a small stack of toasts in the bottom-right corner, plus watchers that turn
// "the agent will do it on its next run" into a toast when a poll shows it actually happened.
//
// Framework-free, like poll.ts, so the rules can be tested without React; the Toaster component
// reads it through useSyncExternalStore. Toasts carry short labels and counts only, never
// strategy contents.
import { keepPolling, pollState } from "./poll";

export type ToastTone = "pending" | "good" | "bad" | "warn";

export interface ToastInput {
  tone: ToastTone;
  title: string;
  body?: string;
  /** Auto-dismiss after this long. Defaults: good/warn 5 s; bad and pending stay until dismissed. */
  ttlMs?: number | null;
}

export interface Toast extends ToastInput {
  id: number;
}

const DEFAULT_TTL: Record<ToastTone, number | null> = { good: 5_000, warn: 7_000, bad: null, pending: null };
export const MAX_TOASTS = 4;

let toasts: readonly Toast[] = [];
let nextId = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

function emit(next: readonly Toast[]) {
  toasts = next;
  for (const l of [...listeners]) l();
}

function arm(t: Toast) {
  const old = timers.get(t.id);
  if (old) clearTimeout(old);
  timers.delete(t.id);
  const ttl = t.ttlMs === undefined ? DEFAULT_TTL[t.tone] : t.ttlMs;
  if (ttl != null) timers.set(t.id, setTimeout(() => dismiss(t.id), ttl));
}

/** Show a toast. Returns its id, for update() and dismiss(). */
export function push(input: ToastInput): number {
  const t: Toast = { ...input, id: nextId++ };
  let next = [...toasts, t];
  // Over the cap: drop the oldest finished toast first; a pending one is still telling the user something.
  while (next.length > MAX_TOASTS) {
    const drop = next.find((x) => x.tone !== "pending") ?? next[0];
    clearTimer(drop.id);
    next = next.filter((x) => x !== drop);
  }
  arm(t);
  emit(next);
  return t.id;
}

/** Change a toast in place (e.g. pending -> good). Restarts its timer for the new tone. No-op if it is gone. */
export function update(id: number, patch: Partial<ToastInput>): void {
  const i = toasts.findIndex((t) => t.id === id);
  if (i < 0) return;
  const t: Toast = { ...toasts[i], ...patch, id };
  // A new tone gets that tone's default lifetime unless the patch names one.
  if (patch.tone && !("ttlMs" in patch)) delete t.ttlMs;
  arm(t);
  emit(toasts.map((x, j) => (j === i ? t : x)));
}

function clearTimer(id: number) {
  const tm = timers.get(id);
  if (tm) clearTimeout(tm);
  timers.delete(id);
}

export function dismiss(id: number): void {
  clearTimer(id);
  if (toasts.some((t) => t.id === id)) emit(toasts.filter((t) => t.id !== id));
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function toastSnapshot(): readonly Toast[] {
  return toasts;
}

export const toast = { push, update, dismiss };

// ---- Second stage: wait for a poll to show the agent finished ----

export type WatchOutcome = "ok" | "fail" | "timeout";

export interface WatchSpec<T> {
  /** A poll key some component has already subscribed to (see hooks.ts pollKeys). */
  key: string;
  /** Identifies what is being waited for, so the same wait is never started twice. */
  id: string;
  /** "ok" or "fail" once the data shows the outcome; null to keep waiting. */
  check: (data: T | null) => "ok" | "fail" | null;
  /** Spinner toast while waiting. */
  pending: string;
  pendingBody?: string;
  success: (data: T | null) => Omit<ToastInput, "tone">;
  failure?: (data: T | null) => Omit<ToastInput, "tone">;
  /** Give up after this long (default 5 min) with a warn toast. */
  timeoutMs?: number;
  timeoutMessage?: string;
  /** Runs once with the outcome, after the toast updates (e.g. reload balances). */
  onSettled?: (outcome: WatchOutcome, data: T | null) => void;
}

const watches = new Map<string, () => void>();

/**
 * Show a spinner toast until `check` reports an outcome on the polled data, then turn it into a
 * success or failure toast. Keeps the key polling while it waits, so it fires even after the
 * component that started it has unmounted. Returns a function that stops waiting.
 */
export function watchUntil<T>(spec: WatchSpec<T>): () => void {
  const wid = `${spec.key}|${spec.id}`;
  const existing = watches.get(wid);
  if (existing) return existing;

  let settled = false;
  let off: (() => void) | null = null;
  const toastId = push({ tone: "pending", title: spec.pending, body: spec.pendingBody });
  const timer = setTimeout(() => {
    finish("timeout", pollState<T>(spec.key).data);
  }, spec.timeoutMs ?? 5 * 60_000);

  function finish(outcome: WatchOutcome, data: T | null) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    off?.();
    watches.delete(wid);
    if (outcome === "ok") update(toastId, { tone: "good", ...spec.success(data) });
    else if (outcome === "fail") update(toastId, { tone: "bad", ...(spec.failure?.(data) ?? { title: "That didn't go through" }) });
    else update(toastId, { tone: "warn", title: spec.timeoutMessage ?? "Still waiting on the agent", body: "It will show here once it does. Check back shortly." });
    spec.onSettled?.(outcome, data);
  }

  const onData = () => {
    const data = pollState<T>(spec.key).data;
    const r = spec.check(data);
    if (r) finish(r, data);
  };

  const cancel = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    off?.();
    watches.delete(wid);
    dismiss(toastId);
  };
  watches.set(wid, cancel);

  off = keepPolling(spec.key, onData);
  if (!off) {
    // Nothing has ever polled this key: no loader to run, so there is nothing to watch.
    cancel();
    return () => {};
  }
  onData(); // the data already in hand may show it done
  return cancel;
}

/** Test hook. */
export function resetToasts(): void {
  for (const c of [...watches.values()]) c();
  watches.clear();
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  toasts = [];
  nextId = 1;
  listeners.clear();
}
