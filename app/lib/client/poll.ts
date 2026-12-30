// One poller per resource, shared by every component that reads it.
//
// Before this, each mounted hook ran its own timer and its own request, so a page with four
// receipt readers fetched /api/receipts four times every 10 s and ran the memory sync four times
// over. Now the first subscriber starts the timer, later subscribers share its results, and the
// last one to leave stops it. Framework-free so the rules can be tested without React.

export interface PollState<T> {
  data: T | null;
  error: string | null;
}

interface Poller {
  state: PollState<unknown>;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
  /** The fetch in flight, if any. Timer ticks skip while one runs, so slow fetches never pile up. */
  inflight: Promise<void> | null;
  load: () => Promise<unknown>;
  intervalMs: number;
}

/** The state before the first load ends. Compare by identity: a load may itself return null. */
export const EMPTY: PollState<never> = { data: null, error: null };
const pollers = new Map<string, Poller>();

/** The stored state for a key. Stable identity until the next successful or failed load. */
export function pollState<T>(key: string): PollState<T> {
  return (pollers.get(key)?.state as PollState<T> | undefined) ?? EMPTY;
}

function fetchOnce(p: Poller): Promise<void> {
  const run = async () => {
    const before = p.state;
    try {
      const data = await p.load();
      // Keep the old reference when the result is unchanged, so readers don't re-render every tick.
      const same = before.data !== null && before.error === null && sameJson(before.data, data);
      p.state = same ? before : { data, error: null };
    } catch (e) {
      p.state = { data: before.data, error: (e as Error).message };
    }
    for (const l of [...p.listeners]) l();
  };
  return run();
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** A timer tick: run one fetch unless one is already in flight. */
function tick(p: Poller): void {
  if (p.inflight) return;
  p.inflight = fetchOnce(p).finally(() => {
    p.inflight = null;
  });
}

/**
 * An explicit reload: always fetches once more, after any fetch in flight, so the caller sees
 * data from after its own write (e.g. a forget) rather than a poll that started before it.
 */
export function reloadPoll(key: string): Promise<void> {
  const p = pollers.get(key);
  if (!p) return Promise.resolve();
  const next = (p.inflight ?? Promise.resolve()).then(() => fetchOnce(p));
  // Compare against the promise actually stored: `finally` returns a new one, so comparing with
  // `next` never matched, `inflight` stayed set, and every later timer tick skipped its fetch.
  const tracked: Promise<void> = next.finally(() => {
    if (p.inflight === tracked) p.inflight = null;
  });
  p.inflight = tracked;
  return next;
}

/**
 * Subscribe to a key. The first subscriber starts the timer and fetches at once; the timer stops
 * when the last subscriber unsubscribes. Returns the unsubscribe function.
 */
export function subscribePoll(key: string, load: () => Promise<unknown>, intervalMs: number, listener: () => void): () => void {
  let p = pollers.get(key);
  if (!p) {
    p = { state: EMPTY, listeners: new Set(), timer: null, inflight: null, load, intervalMs };
    pollers.set(key, p);
  }
  // Latest closure wins: a load may change identity when its inputs (e.g. the enclave key) change.
  p.load = load;
  p.listeners.add(listener);
  if (!p.timer) {
    const owner = p;
    owner.timer = setInterval(() => tick(owner), owner.intervalMs);
    tick(owner);
  }
  return () => {
    const owner = pollers.get(key);
    if (!owner) return;
    owner.listeners.delete(listener);
    if (owner.listeners.size === 0 && owner.timer) {
      clearInterval(owner.timer);
      owner.timer = null;
    }
  };
}

/**
 * Keep an already-known key polling while `listener` is attached, even after every component
 * reading it has unmounted. Uses the loader and interval the key was registered with, so a watcher
 * that outlives a closed drawer or a navigation still sees fresh data. Returns null when nothing
 * has ever subscribed to the key (there is no loader to run).
 */
export function keepPolling(key: string, listener: () => void): (() => void) | null {
  const p = pollers.get(key);
  if (!p) return null;
  return subscribePoll(key, p.load, p.intervalMs, listener);
}

/**
 * Reload until `done` holds for the fresh data, up to `tries` times, `delayMs` apart. For chain
 * reads that lag a confirmed transaction (finality), where one reload often still sees the old
 * value. Resolves with whether it held; never throws.
 */
export async function reloadUntil<T>(key: string, done: (data: T | null) => boolean, { tries = 6, delayMs = 2500 } = {}): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, delayMs));
    await reloadPoll(key);
    if (done(pollState<T>(key).data)) return true;
  }
  return false;
}

/** Test hook: forget every poller and stop its timer. */
export function resetPollers(): void {
  for (const p of pollers.values()) if (p.timer) clearInterval(p.timer);
  pollers.clear();
}
