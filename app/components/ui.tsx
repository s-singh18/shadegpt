"use client";
// Small UI primitives shared by every screen.
import { type ButtonHTMLAttributes, type ReactNode, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";

/** The current time, re-rendering every intervalMs (render itself stays pure). */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function cx(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(" ");
}

export function Card({
  title,
  titleAside,
  action,
  children,
  className,
  flat,
  id,
  collapsible,
  defaultOpen = true,
  peek,
}: {
  title?: ReactNode;
  /** Small inline extra beside the title, such as an InfoTip. Clicks on it don't toggle a collapsible card. */
  titleAside?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  flat?: boolean;
  id?: string;
  collapsible?: boolean;
  defaultOpen?: boolean;
  /** A compact live summary shown in the header, open or closed. */
  peek?: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const expanded = !collapsible || open;
  return (
    <section
      id={id}
      className={cx(
        !flat && "rounded-md border border-line-bright/70 bg-panel/85 p-5 backdrop-blur transition hover:border-glow/50 hover:neon-border",
        id && "scroll-mt-20",
        className,
      )}
    >
      {(title || action) && (
        <header
          // Collapsible cards toggle from anywhere on the header; the action stops its clicks from bubbling here.
          onClick={collapsible ? () => setOpen((o) => !o) : undefined}
          className={cx(
            // relative: an InfoTip in titleAside spans the header's full width with its panel.
            "relative flex items-center justify-between gap-3 border-b border-dashed border-line pb-3",
            collapsible && "cursor-pointer select-none",
            expanded && "mb-4",
          )}
        >
          {title && (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {collapsible ? (
                <button
                  type="button"
                  aria-expanded={open}
                  className="flex items-center gap-2 font-pixel text-[10px] uppercase leading-relaxed fire-text"
                >
                  <span aria-hidden className={cx("inline-block transition-transform", !open && "-rotate-90")}>
                    ▾
                  </span>
                  {title}
                </button>
              ) : (
                <h2 className="font-pixel text-[10px] uppercase leading-relaxed fire-text">{title}</h2>
              )}
              {titleAside && (
                // flex: in a block wrapper the extra sits on a text baseline, a few pixels below the title.
                <div className="flex" onClick={(e) => e.stopPropagation()}>
                  {titleAside}
                </div>
              )}
              {peek && <div className="ml-auto flex min-w-0 items-center gap-3 pl-2">{peek}</div>}
            </div>
          )}
          {action && (
            <div className="flex items-center gap-3" onClick={(e) => e.stopPropagation()}>
              {action}
            </div>
          )}
        </header>
      )}
      {expanded && children}
    </section>
  );
}

/** A small spinning ring in the current text colour. Static under reduced motion. */
export function Spinner({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none" className={cx("inline-block size-[1em] shrink-0 motion-safe:animate-spin", className)}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

/** What a view shows while its data loads. */
export function Loading({ label = "Loading…", className }: { label?: string; className?: string }) {
  return (
    <p role="status" className={cx("flex items-center gap-2 text-dim", className)}>
      <Spinner />
      {label}
    </p>
  );
}

type Variant = "primary" | "ghost" | "danger" | "good";
/** `loading` shows a spinner before the label, disables the button and marks it aria-busy. */
export function Button({
  variant = "primary",
  className,
  loading = false,
  disabled,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; loading?: boolean }) {
  const styles: Record<Variant, string> = {
    primary: "bg-linear-to-b from-[#ffb347] to-accent text-ink pixel-shadow hover:brightness-110",
    ghost: "border border-line-bright text-text hover:border-accent/60 hover:bg-panel-2 hover:text-accent",
    danger: "border border-bad/60 text-bad hover:bg-bad/10",
    good: "bg-good text-ink shadow-[3px_3px_0_0_rgb(168_85_247)] hover:bg-good/90",
  };
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        "whitespace-nowrap rounded-sm px-3.5 py-2 text-sm font-semibold uppercase tracking-wide transition active:translate-x-[2px] active:translate-y-[2px] active:shadow-none disabled:cursor-not-allowed disabled:opacity-40 disabled:active:translate-none",
        // A loading button is disabled but should still read as the one doing the work.
        loading && "inline-flex items-center justify-center gap-2 disabled:cursor-progress disabled:opacity-80",
        styles[variant],
        className,
      )}
    >
      {loading && <Spinner />}
      {children}
    </button>
  );
}

/** The one tone palette, shared by Pill and FilterGroup so a status reads the same in both. */
export type Tone = "dim" | "good" | "bad" | "warn" | "accent" | "coin";

export function Pill({ tone = "dim", children }: { tone?: Tone; children: ReactNode }) {
  const tones: Record<Tone, string> = {
    dim: "border-line-bright text-dim",
    good: "border-good/40 text-good bg-good/5",
    bad: "border-bad/40 text-bad bg-bad/5",
    warn: "border-warn/40 text-warn bg-warn/5",
    accent: "border-accent/40 text-accent bg-accent/5",
    coin: "border-coin/40 text-coin bg-coin/5",
  };
  return <span className={cx("inline-flex items-center gap-1 whitespace-nowrap rounded-sm border px-2 py-0.5 font-mono text-xs font-medium uppercase tracking-wide", tones[tone])}>{children}</span>;
}

const DOT: Record<Tone, string> = {
  dim: "bg-faint text-faint",
  good: "bg-good text-good",
  bad: "bg-bad text-bad",
  warn: "bg-warn text-warn",
  accent: "bg-accent text-accent",
  coin: "bg-coin text-coin",
};

/**
 * A glowing status light. `live` adds a ping ring; `flashKey` replays a one-shot flare whenever it
 * changes, so a new update is visible at a glance.
 */
export function Beacon({ tone = "good", live = true, flashKey, label }: { tone?: Tone; live?: boolean; flashKey?: string; label: string }) {
  return (
    <span role="img" aria-label={label} title={label} className="relative inline-flex size-2.5 shrink-0">
      {live && <span aria-hidden className={cx("absolute inset-0 rounded-full opacity-60 motion-safe:animate-ping", DOT[tone])} />}
      <span key={flashKey} aria-hidden className={cx("beacon-flash relative inline-flex size-2.5 rounded-full shadow-[0_0_8px_currentColor]", DOT[tone])} />
    </span>
  );
}

/** A strip of the most recent events, oldest first, one glowing tick per event. The newest flares in. */
export function Heartbeat({ ticks, label }: { ticks: { id: string; tone: Tone }[]; label: string }) {
  return (
    <span role="img" aria-label={label} title={label} className="hidden items-end gap-[3px] sm:inline-flex">
      {ticks.map((t, i) => (
        <span
          key={t.id}
          aria-hidden
          className={cx(
            "inline-block w-[3px] rounded-[1px] shadow-[0_0_6px_currentColor]",
            t.tone === "dim" ? "h-2 opacity-50" : "h-3.5",
            i === ticks.length - 1 && "tick-in",
            DOT[t.tone],
          )}
        />
      ))}
    </span>
  );
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx("font-mono text-xs break-all", className)}>{children}</span>;
}

/**
 * A "?" button that reveals explanatory text on hover, focus or tap. It opens above by default, so
 * the content it explains stays visible beside it. The panel spans the nearest
 * `relative` ancestor, not the button, so it can't be clipped at the edge of a drawer.
 */
export function InfoTip({ label, side = "top", children }: { label: string; side?: "top" | "bottom"; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(closing.current), []);
  return (
    <span
      className="inline-flex"
      onMouseEnter={() => {
        clearTimeout(closing.current);
        setOpen(true);
      }}
      // A short grace period, so the pointer can travel to a link inside the panel.
      onMouseLeave={() => {
        closing.current = setTimeout(() => setOpen(false), 200);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        // Escape closes the tip only, not the drawer or modal around it.
        if (e.key !== "Escape" || !open) return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }}
    >
      <button
        type="button"
        aria-label={label}
        aria-describedby={id}
        onClick={(e) => {
          // Safari doesn't focus a clicked button, and without focus a tap elsewhere can't close it.
          e.currentTarget.focus();
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-line-bright font-mono text-[10px] leading-none text-dim hover:border-accent/60 hover:text-accent"
      >
        ?
      </button>
      <span
        id={id}
        role="tooltip"
        // Pressing inside the panel must not blur the button, or the panel closes before a link's click lands.
        onMouseDown={(e) => e.preventDefault()}
        className={cx("absolute inset-x-0 z-20", side === "top" ? "bottom-full pb-1" : "top-full pt-1", open ? "block" : "hidden")}
      >
        <span className="block space-y-2 rounded-sm border border-line-bright bg-panel p-3 text-left font-sans text-xs font-normal normal-case leading-relaxed tracking-normal text-dim shadow-lg">
          {children}
        </span>
      </span>
    </span>
  );
}

export type FilterOption<T extends string> = {
  value: T;
  label: string;
  count: number;
  tone?: Tone;
  /** An arbitrary accent (an agent type's hue), used instead of `tone` when selected. */
  color?: string;
};

/**
 * A single-choice filter row. One tab stop: the selected option holds it, and the arrow keys move
 * the selection between options, skipping any that would show nothing.
 */
export function FilterGroup<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: FilterOption<T>[];
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const enabled = (i: number) => (options[i]?.count ?? 0) > 0;
  const selected = options.findIndex((o) => o.value === value);
  // The option that owns the tab stop. If the selected filter has emptied out it can't take focus,
  // so the first non-empty option holds it instead.
  const owner = selected >= 0 && enabled(selected) ? selected : options.findIndex((_, i) => enabled(i));

  const move = (from: number, dir: 1 | -1) => {
    const n = options.length;
    for (let step = 1; step <= n; step++) {
      const i = ((from + dir * step) % n + n) % n;
      if (!enabled(i)) continue;
      onChange(options[i]!.value);
      refs.current[i]?.focus();
      return;
    }
  };

  const tones: Record<Tone, string> = {
    dim: "border-accent text-text bg-panel-2",
    good: "border-good/60 text-good bg-good/10",
    bad: "border-bad/60 text-bad bg-bad/10",
    warn: "border-warn/60 text-warn bg-warn/10",
    accent: "border-accent/60 text-accent bg-accent/10",
    coin: "border-coin/60 text-coin bg-coin/10",
  };

  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap items-center gap-1.5">
      {options.map((o, i) => {
        const on = o.value === value;
        const off = o.count === 0;
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={off}
            tabIndex={i === owner ? 0 : -1}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                e.preventDefault();
                move(i, 1);
              } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                e.preventDefault();
                move(i, -1);
              }
            }}
            className={cx(
              "inline-flex items-center gap-1.5 rounded-sm border px-2 py-1 font-mono text-xs uppercase tracking-wide transition",
              on ? tones[o.tone ?? "dim"] : "border-line-bright text-dim hover:border-accent/60 hover:text-accent",
              off && "cursor-not-allowed opacity-40 hover:border-line-bright hover:text-dim",
            )}
            style={on && o.color ? { borderColor: o.color, color: o.color, background: `${o.color}14` } : undefined}
          >
            {o.color && <span aria-hidden className="inline-block size-1.5 rounded-full" style={{ background: o.color }} />}
            {o.label}
            <span className={cx("font-sans text-[10px]", on ? "opacity-70" : "text-faint")}>{o.count}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Prev / Next for a paged list. Renders nothing when everything fits on one page. */
export function Pager({
  page,
  pages,
  total,
  from,
  to,
  onPage,
  noun,
}: {
  page: number;
  pages: number;
  total: number;
  from: number;
  to: number;
  onPage: (p: number) => void;
  noun: string;
}) {
  if (pages <= 1) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
      <p className="text-xs text-faint">
        {from}–{to} of {total} {noun}
      </p>
      <div className="flex items-center gap-2">
        <Button variant="ghost" className="px-2 py-1 text-xs normal-case" disabled={page <= 0} onClick={() => onPage(page - 1)}>
          ← Prev
        </Button>
        <span aria-live="polite" className="font-mono text-xs text-dim">
          {page + 1} / {pages}
        </span>
        <Button variant="ghost" className="px-2 py-1 text-xs normal-case" disabled={page >= pages - 1} onClick={() => onPage(page + 1)}>
          Next →
        </Button>
      </div>
    </div>
  );
}

/**
 * Pages an array. The list can shrink under the current page — receipts repoll every 10s and a
 * filter narrows the set — so the page is clamped rather than left showing a blank slice.
 */
export function usePaged<T>(items: T[], perPage: number) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(items.length / perPage));
  // Derived, not synced back into state: a shrunken list shows its last page without an extra render,
  // and `pagerProps.page` carries the clamped value, so Prev/Next step from what is on screen.
  const clamped = Math.min(page, pages - 1);
  const slice = useMemo(() => items.slice(clamped * perPage, clamped * perPage + perPage), [items, clamped, perPage]);
  return {
    page: clamped,
    pages,
    setPage,
    slice,
    pagerProps: {
      page: clamped,
      pages,
      total: items.length,
      from: items.length === 0 ? 0 : clamped * perPage + 1,
      to: Math.min(items.length, (clamped + 1) * perPage),
      onPage: setPage,
    },
  };
}

export function Modal({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      className="m-auto w-[min(92vw,44rem)] rounded-md border border-glow/50 bg-panel p-0 text-text neon-border backdrop:bg-black/75 backdrop:backdrop-blur-sm"
    >
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 className="font-pixel text-xs uppercase leading-relaxed fire-text">{title}</h2>
        <button onClick={onClose} className="rounded px-2 text-dim hover:text-text" aria-label="Close">
          ✕
        </button>
      </div>
      <div className="max-h-[75vh] overflow-y-auto p-5">{children}</div>
    </dialog>
  );
}

/** Matches the .drawer-panel exit animation duration in app/globals.css. */
const DRAWER_EXIT_MS = 220;

/** Drag limits for the drawer. The CSS clamp() on the dialog must use the same two values. */
const DRAWER_MIN_PX = 448; // 28rem, the default width
const DRAWER_MAX_VW = 0.45;
const DRAWER_WIDTH_KEY = "shadegpt.drawerWidth";
const DRAWER_KEY_STEP_PX = 32;
const DRAWER_WIDTH_EVENT = "shadegpt:drawer-width";

const drawerMaxPx = () => (typeof window === "undefined" ? DRAWER_MIN_PX : Math.max(DRAWER_MIN_PX, Math.round(window.innerWidth * DRAWER_MAX_VW)));
const clampDrawer = (px: number) => Math.round(Math.min(drawerMaxPx(), Math.max(DRAWER_MIN_PX, px)));
// A missing or unreadable value is 0, which clamps to the default width.
const drawerWidthPx = () => clampDrawer(Number(localStorage.getItem(DRAWER_WIDTH_KEY)) || 0);

function subscribeDrawerWidth(onChange: () => void) {
  const events = ["resize", "storage", DRAWER_WIDTH_EVENT];
  events.forEach((e) => window.addEventListener(e, onChange));
  return () => events.forEach((e) => window.removeEventListener(e, onChange));
}

/**
 * A right-side sheet. It slides in when opened and slides back out when closed (by the X, the
 * backdrop, Escape or a parent setting open=false). The dialog stays mounted until the exit
 * animation has finished, so the close is never cut off.
 *
 * It is full width on phones. On wide screens its left edge drags (or takes the arrow keys) to
 * resize it, and the chosen width is remembered in this browser.
 */
export function Drawer({ open, onClose, label, children }: { open: boolean; onClose: () => void; label: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const width = useSyncExternalStore(subscribeDrawerWidth, drawerWidthPx, () => DRAWER_MIN_PX);
  const maxWidth = useSyncExternalStore(subscribeDrawerWidth, drawerMaxPx, () => DRAWER_MIN_PX);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The exit animation is driven straight on the dialog element, not through state: the dialog is an
  // external system this effect already drives (showModal/close), and a setState here would cascade
  // a render on every open and close. React never writes data-closing, so it won't fight us for it.
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    clearTimeout(timer.current);
    if (open) {
      delete d.dataset.closing;
      if (!d.open) d.showModal();
      return;
    }
    if (!d.open) return;
    d.dataset.closing = "true";
    timer.current = setTimeout(() => {
      d.close();
      delete d.dataset.closing;
    }, DRAWER_EXIT_MS);
  }, [open]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const resize = (px: number) => {
    localStorage.setItem(DRAWER_WIDTH_KEY, String(clampDrawer(px)));
    window.dispatchEvent(new Event(DRAWER_WIDTH_EVENT));
  };
  return (
    <dialog
      ref={ref}
      style={{ "--drawer-w": `${width}px` } as CSSProperties}
      aria-label={label}
      onClose={onClose}
      onCancel={(e) => {
        // Escape would close instantly; route it through onClose so the exit animation plays.
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="drawer-panel m-0 ml-auto h-dvh max-h-dvh w-full max-w-md border-l border-glow/50 bg-panel p-0 text-text neon-border backdrop:bg-black/60 backdrop:backdrop-blur-sm sm:w-[clamp(28rem,var(--drawer-w),45vw)] sm:max-w-none"
    >
      <div className="flex h-full flex-col overflow-y-auto">{children}</div>
      {/* After the content so opening the drawer doesn't focus it. Hidden where 45vw is under the
          minimum, because there is nothing to drag. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${label} panel`}
        aria-valuemin={DRAWER_MIN_PX}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault(); // no text selection while dragging
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId) || !ref.current) return;
          resize(ref.current.getBoundingClientRect().right - e.clientX);
        }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          resize(width + (e.key === "ArrowLeft" ? DRAWER_KEY_STEP_PX : -DRAWER_KEY_STEP_PX));
        }}
        className="group absolute inset-y-0 left-0 hidden w-2 cursor-col-resize touch-none select-none min-[996px]:block"
      >
        <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 transition group-hover:bg-accent/70 group-focus-visible:bg-accent group-active:bg-accent" />
        <span aria-hidden className="absolute left-0.5 top-1/2 h-10 w-1 -translate-y-1/2 rounded-full bg-line-bright transition group-hover:bg-accent group-active:bg-accent" />
      </div>
    </dialog>
  );
}

/**
 * A row of tabs, underlined like Orca's panels. One tab stop: the selected tab holds it, and the
 * arrow keys move the selection. `fill` stretches the tabs across the row. The caller renders the
 * selected panel; give it `id={tabPanelId(idBase, value)}` so the tab's aria-controls points at it.
 */
export function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
  idBase,
  fill,
  className,
}: {
  label: string;
  tabs: { value: T; label: ReactNode }[];
  value: T;
  onChange: (v: T) => void;
  idBase: string;
  fill?: boolean;
  className?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <div role="tablist" aria-label={label} className={cx("flex border-b border-line", className)}>
      {tabs.map((t, i) => {
        const on = t.value === value;
        return (
          <button
            key={t.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`${idBase}-tab-${t.value}`}
            aria-selected={on}
            aria-controls={tabPanelId(idBase, t.value)}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(t.value)}
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              e.preventDefault();
              const next = (i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
              onChange(tabs[next]!.value);
              refs.current[next]?.focus();
            }}
            className={cx(
              "-mb-px whitespace-nowrap border-b-2 px-3 py-2.5 text-sm transition",
              fill && "flex-1",
              on ? "border-accent font-semibold text-text" : "border-transparent text-dim hover:text-text",
            )}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}

export const tabPanelId = (idBase: string, value: string) => `${idBase}-panel-${value}`;

export function ErrorNote({ error }: { error: string | null }) {
  if (!error) return null;
  return <p className="rounded-sm border border-bad/40 bg-bad/5 px-3 py-2 text-sm text-bad">{error}</p>;
}

export const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n < 10 ? 2 : 0 });
/** Token amounts and prices: tiny ones as plain decimals to 3 significant digits ("0.000000017"), never "1.70e-8". */
export const fmtUnits = (n: number) => {
  if (n === 0) return "0";
  const a = Math.abs(n);
  if (a < 0.001) return n.toLocaleString("en-US", { maximumSignificantDigits: 3 });
  return n.toLocaleString("en-US", { maximumFractionDigits: a < 1 ? 6 : 4 });
};
export const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
};
