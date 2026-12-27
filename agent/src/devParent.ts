// Dev only: `pnpm dev` (scripts/dev.mjs) passes its pid as SHADE_DEV_PARENT_PID. If that runner
// disappears, even by SIGKILL, the agent stops instead of living on as an orphan that holds the
// health port and logs nowhere. Unset (production, a container, `pnpm --filter ./agent dev`): off.

/** True while a process with this pid exists (signal 0 checks without sending anything). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else, so it is alive.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Starts the watch when SHADE_DEV_PARENT_PID is set; returns a stop function (a no-op when off). */
export function watchDevParent(
  log: (msg: string) => void,
  onGone: () => void,
  opts: { env?: NodeJS.ProcessEnv; intervalMs?: number; alive?: (pid: number) => boolean } = {},
): () => void {
  const pid = Number((opts.env ?? process.env).SHADE_DEV_PARENT_PID);
  if (!Number.isSafeInteger(pid) || pid <= 1) return () => {};
  const alive = opts.alive ?? pidAlive;
  const timer = setInterval(() => {
    if (alive(pid)) return;
    clearInterval(timer);
    log(`pnpm dev runner (pid ${pid}) is gone: stopping, so no orphan agent keeps the health port`);
    onGone();
  }, opts.intervalMs ?? 2000);
  timer.unref();
  return () => clearInterval(timer);
}
