"use client";
// Small UI primitives shared by every screen.
import { type ButtonHTMLAttributes, type ReactNode, useEffect, useRef, useState } from "react";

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

export function Card({ title, action, children, className }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section
      className={cx(
        "rounded-md border border-line-bright/70 bg-panel/85 p-5 backdrop-blur transition hover:border-accent/50 hover:neon-border",
        className,
      )}
    >
      {(title || action) && (
        <header className="mb-4 flex items-center justify-between gap-3 border-b border-dashed border-line pb-3">
          {title && <h2 className="font-pixel text-[10px] uppercase leading-relaxed text-accent">{title}</h2>}
          {action}
        </header>
      )}
      {children}
    </section>
  );
}

type Variant = "primary" | "ghost" | "danger" | "good";
export function Button({ variant = "primary", className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  const styles: Record<Variant, string> = {
    primary: "bg-accent text-ink pixel-shadow hover:bg-accent/90 hover:brightness-110",
    ghost: "border border-line-bright text-text hover:border-accent/60 hover:bg-panel-2 hover:text-accent",
    danger: "border border-bad/60 text-bad hover:bg-bad/10",
    good: "bg-good text-ink shadow-[3px_3px_0_0_rgb(31_107_255)] hover:bg-good/90",
  };
  return (
    <button
      {...rest}
      className={cx(
        "whitespace-nowrap rounded-sm px-3.5 py-2 text-sm font-semibold uppercase tracking-wide transition active:translate-x-[2px] active:translate-y-[2px] active:shadow-none disabled:cursor-not-allowed disabled:opacity-40 disabled:active:translate-none",
        styles[variant],
        className,
      )}
    />
  );
}

export function Pill({ tone = "dim", children }: { tone?: "dim" | "good" | "bad" | "warn" | "accent" | "coin"; children: ReactNode }) {
  const tones = {
    dim: "border-line-bright text-dim",
    good: "border-good/40 text-good bg-good/5",
    bad: "border-bad/40 text-bad bg-bad/5",
    warn: "border-warn/40 text-warn bg-warn/5",
    accent: "border-accent/40 text-accent bg-accent/5",
    coin: "border-coin/40 text-coin bg-coin/5",
  };
  return <span className={cx("inline-flex items-center gap-1 whitespace-nowrap rounded-sm border px-2 py-0.5 font-mono text-xs font-medium uppercase tracking-wide", tones[tone])}>{children}</span>;
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx("font-mono text-xs break-all", className)}>{children}</span>;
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
      className="m-auto w-[min(92vw,44rem)] rounded-md border border-accent/50 bg-panel p-0 text-text neon-border backdrop:bg-black/75 backdrop:backdrop-blur-sm"
    >
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 className="font-pixel text-xs uppercase leading-relaxed text-accent neon-text">{title}</h2>
        <button onClick={onClose} className="rounded px-2 text-dim hover:text-text" aria-label="Close">
          ✕
        </button>
      </div>
      <div className="max-h-[75vh] overflow-y-auto p-5">{children}</div>
    </dialog>
  );
}

export function ErrorNote({ error }: { error: string | null }) {
  if (!error) return null;
  return <p className="rounded-sm border border-bad/40 bg-bad/5 px-3 py-2 text-sm text-bad">{error}</p>;
}

export const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n < 10 ? 2 : 0 });
export const fmtUnits = (n: number) => (n === 0 ? "0" : n < 0.001 ? n.toExponential(2) : n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : 4 }));
export const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
};
