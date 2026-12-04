"use client";
// Arcade-style pieces shared by the Agents and Vaults screens.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId } from "react";
import type { Rarity } from "@/lib/catalog";
import { cx } from "./ui";

/** Five shiny gold stars, filled to `value` (0–5) in half steps. */
export function Stars({ value, size = 16, className }: { value: number; size?: number; className?: string }) {
  const id = useId();
  const rounded = Math.round(value * 2) / 2;
  return (
    <span className={cx("inline-flex items-center gap-0.5", className)} role="img" aria-label={`${rounded} out of 5 stars`}>
      {[0, 1, 2, 3, 4].map((i) => {
        const fill = Math.max(0, Math.min(1, rounded - i));
        const gid = `${id}-${i}`;
        return (
          <svg key={i} viewBox="0 0 24 24" width={size} height={size} className={cx(fill > 0 && "star-shine")} aria-hidden>
            <defs>
              <linearGradient id={gid} x1="0" x2="1" y1="0" y2="1">
                <stop offset="0" stopColor="#fff6c2" />
                <stop offset="0.45" stopColor="#ffd23f" />
                <stop offset="1" stopColor="#e0a000" />
              </linearGradient>
              <clipPath id={`${gid}-c`}>
                <rect x="0" y="0" width={24 * fill} height="24" />
              </clipPath>
            </defs>
            <path d="M12 2l2.9 6.6 7.1.6-5.4 4.7 1.6 7L12 17.3 5.8 21l1.6-7L2 9.2l7.1-.6z" fill="#1c2a4a" stroke="#2c4270" strokeWidth="1" />
            <path
              d="M12 2l2.9 6.6 7.1.6-5.4 4.7 1.6 7L12 17.3 5.8 21l1.6-7L2 9.2l7.1-.6z"
              fill={`url(#${gid})`}
              stroke="#fff1a8"
              strokeWidth="0.6"
              clipPath={`url(#${gid}-c)`}
            />
          </svg>
        );
      })}
    </span>
  );
}

/** 16×16 pixel secret-agent portrait: hood, visor in the agent's color, earpiece. */
export function AgentPortrait({ hue, size = 64, className }: { hue: string; size?: number; className?: string }) {
  const px = (x: number, y: number, w: number, h: number, fill: string) => <rect key={`${x}-${y}-${w}-${h}-${fill}`} x={x} y={y} width={w} height={h} fill={fill} />;
  const coat = "#111a30";
  const skin = "#2c4270";
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      shapeRendering="crispEdges"
      className={cx("shrink-0", className)}
      style={{ filter: `drop-shadow(0 0 6px ${hue}88)` }}
      aria-hidden
    >
      {px(0, 0, 16, 16, "#0a0f1f")}
      {/* hood */}
      {px(4, 1, 8, 1, coat)}
      {px(3, 2, 10, 2, coat)}
      {px(2, 4, 12, 6, coat)}
      {/* face */}
      {px(4, 4, 8, 6, skin)}
      {/* visor */}
      {px(3, 5, 10, 2, hue)}
      {px(4, 5, 1, 1, "#e6f1ff")}
      {/* mouth line */}
      {px(7, 8, 2, 1, "#1c2a4a")}
      {/* earpiece */}
      {px(13, 6, 1, 3, "#ffd23f")}
      {/* collar + shoulders */}
      {px(5, 10, 6, 1, coat)}
      {px(2, 11, 12, 5, coat)}
      {px(7, 11, 2, 5, hue)}
      {px(3, 12, 1, 1, "#1c2a4a")}
      {px(12, 12, 1, 1, "#1c2a4a")}
    </svg>
  );
}

const RARITY: Record<Rarity, { glow: string; trim: string; label: string; text: string }> = {
  common: { glow: "#8fa3c7", trim: "#5c6f94", label: "Common", text: "text-dim" },
  rare: { glow: "#22e4ff", trim: "#22e4ff", label: "Rare", text: "text-accent" },
  epic: { glow: "#1f6bff", trim: "#4d8bff", label: "Epic", text: "text-[#4d8bff]" },
  legendary: { glow: "#ffd23f", trim: "#ffd23f", label: "Legendary", text: "coin-text" },
};

export const rarityLabel = (r: Rarity) => RARITY[r];

/** Futuristic pixel loot chest: armored lid, energy seam, gold lock. Glow follows rarity. */
export function Chest({ rarity, size = 72, className }: { rarity: Rarity; size?: number; className?: string }) {
  const { glow, trim } = RARITY[rarity];
  const px = (x: number, y: number, w: number, h: number, fill: string, k?: string) => <rect key={k ?? `${x}-${y}-${w}-${h}-${fill}`} x={x} y={y} width={w} height={h} fill={fill} />;
  return (
    <svg
      viewBox="0 0 20 16"
      width={size}
      height={(size * 16) / 20}
      shapeRendering="crispEdges"
      className={cx("shrink-0 chest-float", className)}
      style={{ filter: `drop-shadow(0 0 8px ${glow}aa)` }}
      aria-hidden
    >
      {/* lid */}
      {px(3, 2, 14, 1, trim)}
      {px(2, 3, 16, 4, "#111a30")}
      {px(2, 3, 1, 4, trim)}
      {px(17, 3, 1, 4, trim)}
      {px(5, 4, 3, 1, "#1c2a4a")}
      {px(12, 4, 3, 1, "#1c2a4a")}
      {/* energy seam */}
      {px(1, 7, 18, 1, glow, "seam")}
      {/* body */}
      {px(2, 8, 16, 6, "#0a0f1f")}
      {px(2, 8, 1, 6, trim)}
      {px(17, 8, 1, 6, trim)}
      {px(2, 13, 16, 1, trim)}
      {px(5, 10, 2, 2, "#1c2a4a")}
      {px(13, 10, 2, 2, "#1c2a4a")}
      {/* lock */}
      {px(8, 6, 4, 4, "#ffd23f")}
      {px(9, 7, 2, 2, "#05070f")}
      {px(9, 8, 2, 1, glow, "keyhole")}
      {/* feet */}
      {px(3, 14, 2, 1, trim)}
      {px(15, 14, 2, 1, trim)}
    </svg>
  );
}

/** Section switcher under a page title (Marketplace | My agents, etc.). */
export function SubTabs({ tabs }: { tabs: { href: string; label: string }[] }) {
  const path = usePathname();
  return (
    <nav className="mb-6 flex gap-1 border-b border-line" aria-label="Sections">
      {tabs.map((t) => {
        const active = path === t.href;
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={active ? "page" : undefined}
            className={cx(
              "-mb-px border-b-2 px-4 py-2 font-pixel text-[10px] uppercase transition",
              active ? "border-coin coin-text" : "border-transparent text-dim hover:text-text",
            )}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function PageTitle({ kicker, title, action, children }: { kicker: string; title: string; action?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="mb-2 font-pixel text-[9px] uppercase tracking-widest text-accent">{kicker}</p>
        <h1 className="font-pixel text-lg leading-relaxed coin-text sm:text-xl">{title}</h1>
        {children && <p className="mt-2 max-w-3xl text-dim">{children}</p>}
      </div>
      {action}
    </div>
  );
}

/** The big gold call to action in the top right of the Agents tab. */
export function CreateAgentButton() {
  return (
    <Link
      href="/agents/new"
      className="inline-flex items-center gap-2 rounded-sm bg-coin px-5 py-3 font-pixel text-[11px] uppercase text-ink shadow-[4px_4px_0_0_rgb(31_107_255)] transition hover:brightness-110 active:translate-x-[2px] active:translate-y-[2px] active:shadow-none"
    >
      <span aria-hidden className="text-base leading-none">+</span> Create agent
    </Link>
  );
}

export function PreviewNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="mb-6 rounded-sm border border-warn/40 bg-warn/5 px-3 py-2 font-mono text-xs text-warn">
      <span className="font-semibold">PREVIEW ·</span> {children}
    </p>
  );
}
