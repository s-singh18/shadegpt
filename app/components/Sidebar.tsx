"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, Suspense, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { isActive, NAV, type NavIcon, type NavItem } from "@/lib/nav";
import { Brand } from "./Brand";
import { cx } from "./ui";

// ── state: collapsed (desktop, persisted) and open (mobile drawer, per visit) ──

const COLLAPSED_KEY = "shadegpt.sidebarCollapsed";
const COLLAPSED_EVENT = "shadegpt:sidebar-collapsed";

function subscribeCollapsed(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(COLLAPSED_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(COLLAPSED_EVENT, onChange);
  };
}

interface SidebarState {
  collapsed: boolean;
  toggleCollapsed: () => void;
  mobileOpen: boolean;
  setMobileOpen: (open: boolean) => void;
}

const Ctx = createContext<SidebarState | null>(null);

export function useSidebar(): SidebarState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSidebar outside SidebarProvider");
  return v;
}

export function SidebarProvider({ children }: { children: ReactNode }) {
  const collapsed = useSyncExternalStore(subscribeCollapsed, () => localStorage.getItem(COLLAPSED_KEY) === "1", () => false);
  const toggleCollapsed = useCallback(() => {
    localStorage.setItem(COLLAPSED_KEY, localStorage.getItem(COLLAPSED_KEY) === "1" ? "0" : "1");
    window.dispatchEvent(new Event(COLLAPSED_EVENT));
  }, []);
  const [mobileOpen, setMobileOpen] = useState(false);
  const value = useMemo(() => ({ collapsed, toggleCollapsed, mobileOpen, setMobileOpen }), [collapsed, toggleCollapsed, mobileOpen]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

// ── icons: 12×12 pixel glyphs, drawn like the brand's LogoMark so no icon library is needed ──

const GLYPHS: Record<NavIcon, string[]> = {
  // Each string is one row; "#" is a lit pixel.
  swap: ["", "        #   ", "  #########", "        #   ", "", "", "   #        ", " #########  ", "   #        ", "", "", ""],
  perps: ["", "         ###", "          ##", "         # #", "   #    #   ", "  # #  #    ", " #   ##     ", "#           ", "", " ########## ", "", ""],
  pool: ["", "    ####    ", "  ##    ##  ", " #        # ", " #~~~~~~~~# ", " ########## ", " ########## ", "  ########  ", "    ####    ", "", "", ""],
  market: ["", " ########## ", " #        # ", " ########## ", " # ## ## # ", " # ## ## # ", " #        # ", " # ##  ## # ", " # ##  ## # ", " ########## ", "", ""],
  agent: ["", "   ######   ", "  #      #  ", "  # #  # #  ", "  #      #  ", "   ######   ", "    #  #    ", "  ########  ", " #  ####  # ", "    #  #    ", "", ""],
  plus: ["", "", "     ##     ", "     ##     ", "     ##     ", " ########## ", " ########## ", "     ##     ", "     ##     ", "     ##     ", "", ""],
  lend: ["", "    ####    ", "   #    #   ", "  #  ##  #  ", "  # #    #  ", "  #  ##  #  ", "  #    # #  ", "  #  ##  #  ", "   #    #   ", "    ####    ", "", ""],
  vault: ["", " ########## ", " #        # ", " #  ####  # ", " #  #  #  # ", " #  # ##  # ", " #  ####  # ", " #        # ", " ########## ", "  #      #  ", "", ""],
  // A chip: a die with pins on every side.
  model: ["", "  # #  # #  ", " ########## ", "##        ##", " # ##  ## # ", "##   ##   ##", "##   ##   ##", " # ##  ## # ", "##        ##", " ########## ", "  # #  # #  ", ""],
  stake: ["", "     ##     ", "    #  #    ", "   #    #   ", "  #  ##  #  ", "   #    #   ", "    #  #    ", "  ########  ", " ########## ", "", "", ""],
};

export function Glyph({ name, className }: { name: NavIcon; className?: string }) {
  const rects: ReactNode[] = [];
  GLYPHS[name].forEach((row, y) =>
    [...row].forEach((c, x) => {
      if (c === "#") rects.push(<rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" />);
      else if (c === "~") rects.push(<rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" className="opacity-40" />);
    }),
  );
  return (
    <svg aria-hidden viewBox="0 0 12 12" className={cx("size-5 shrink-0 fill-current", className)} shapeRendering="crispEdges">
      {rects}
    </svg>
  );
}

function CollapseGlyph({ collapsed }: { collapsed: boolean }) {
  // A panel with a bar on the left; the chevron points the way the click will move it.
  return (
    <svg aria-hidden viewBox="0 0 12 12" className="size-4 fill-current" shapeRendering="crispEdges">
      <rect x="0" y="1" width="12" height="1" />
      <rect x="0" y="10" width="12" height="1" />
      <rect x="0" y="1" width="1" height="10" />
      <rect x="11" y="1" width="1" height="10" />
      <rect x="3" y="1" width="1" height="10" />
      {collapsed ? (
        <>
          <rect x="6" y="4" width="1" height="1" />
          <rect x="7" y="5" width="1" height="2" />
          <rect x="6" y="7" width="1" height="1" />
        </>
      ) : (
        <>
          <rect x="8" y="4" width="1" height="1" />
          <rect x="7" y="5" width="1" height="2" />
          <rect x="8" y="7" width="1" height="1" />
        </>
      )}
    </svg>
  );
}

// ── the nav list, shared by the desktop rail and the mobile drawer ──

function NavList({ path, collapsed, onNavigate }: { path: string; collapsed: boolean; onNavigate?: () => void }) {
  return (
    <nav aria-label="Main" className="flex flex-col gap-4">
      {NAV.map((g) => (
        <div key={g.group}>
          {collapsed ? (
            <div aria-hidden className="mx-3 mb-2 border-t border-line" />
          ) : (
            <p className="mb-1.5 px-3 font-pixel text-[8px] uppercase tracking-widest text-faint">{g.group}</p>
          )}
          <ul className="flex flex-col gap-0.5">
            {g.items.map((item) => (
              <li key={item.href}>
                <NavLink item={item} active={isActive(item, path)} collapsed={collapsed} onNavigate={onNavigate} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function NavLink({ item, active, collapsed, onNavigate }: { item: NavItem; active: boolean; collapsed: boolean; onNavigate?: () => void }) {
  return (
    <Link
      href={item.href}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      title={collapsed ? (item.preview ? `${item.label} (preview)` : item.devnet ? `${item.label} (devnet)` : item.label) : undefined}
      className={cx(
        "group flex items-center gap-3 rounded-sm border-l-2 py-2 text-sm transition",
        collapsed ? "justify-center px-0" : "px-3",
        active ? "border-accent bg-accent/10 text-accent" : "border-transparent text-dim hover:bg-panel-2/60 hover:text-text",
      )}
    >
      <Glyph name={item.icon} className={active ? "drop-shadow-[0_0_4px_rgb(255_138_61/0.7)]" : undefined} />
      {!collapsed && (
        <>
          <span className="truncate">{item.label}</span>
          {item.preview && (
            <span className="ml-auto rounded-sm bg-warn/10 px-1 py-0.5 font-mono text-[9px] leading-none text-warn">Soon</span>
          )}
          {!item.preview && item.devnet && (
            <span className="ml-auto rounded-sm bg-cyan/10 px-1 py-0.5 font-mono text-[9px] leading-none text-cyan">Devnet</span>
          )}
        </>
      )}
    </Link>
  );
}

// usePathname is request-time data on dynamic routes (/agents/[id]), so it reads inside Suspense.
function ActiveNavList(props: { collapsed: boolean; onNavigate?: () => void }) {
  return <NavList path={usePathname()} {...props} />;
}

function CloseOnNavigate() {
  const path = usePathname();
  const { setMobileOpen } = useSidebar();
  useEffect(() => setMobileOpen(false), [path, setMobileOpen]);
  return null;
}

/** Desktop: a sticky rail that expands and collapses. Mobile: an off-canvas drawer opened from the header. */
export function Sidebar() {
  const { collapsed, toggleCollapsed, mobileOpen, setMobileOpen } = useSidebar();

  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMobileOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mobileOpen, setMobileOpen]);

  return (
    <>
      <aside
        data-testid="sidebar"
        data-collapsed={collapsed ? "1" : "0"}
        className={cx(
          "sticky top-0 z-20 hidden h-dvh shrink-0 flex-col border-r border-line bg-ink/80 backdrop-blur transition-[width] duration-150 sm:flex",
          collapsed ? "w-20" : "w-60",
        )}
      >
        {/* Logo and name on the left, the expand/collapse button to their right; the name drops out when collapsed. */}
        <div className={cx("flex h-14 items-center gap-1.5 border-b border-line", collapsed ? "justify-center px-2" : "justify-between px-3")}>
          <Brand showName={!collapsed} />
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="rounded-sm p-1.5 text-dim transition hover:bg-panel-2/60 hover:text-text"
          >
            <CollapseGlyph collapsed={collapsed} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-2 py-4">
          <Suspense fallback={<NavList path="" collapsed={collapsed} />}>
            <ActiveNavList collapsed={collapsed} />
          </Suspense>
        </div>
      </aside>

      {/* Mobile drawer */}
      <Suspense>
        <CloseOnNavigate />
      </Suspense>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 sm:hidden">
          <button type="button" aria-label="Close menu" onClick={() => setMobileOpen(false)} className="absolute inset-0 bg-ink/70" />
          <aside className="absolute inset-y-0 left-0 flex w-64 flex-col border-r border-line bg-ink shadow-[4px_0_24px_-6px_rgb(139_108_240/0.5)]">
            <div className="flex h-14 items-center justify-between border-b border-line px-4">
              <Brand showName onNavigate={() => setMobileOpen(false)} />
              <button type="button" onClick={() => setMobileOpen(false)} aria-label="Close menu" className="p-1 text-dim hover:text-text">
                ✕
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-2 py-4">
              <Suspense fallback={<NavList path="" collapsed={false} />}>
                <ActiveNavList collapsed={false} onNavigate={() => setMobileOpen(false)} />
              </Suspense>
            </div>
          </aside>
        </div>
      )}
    </>
  );
}

/** The header's menu button, shown only on mobile, where the sidebar is a drawer. */
export function SidebarMenuButton() {
  const { mobileOpen, setMobileOpen } = useSidebar();
  return (
    <button
      type="button"
      onClick={() => setMobileOpen(!mobileOpen)}
      aria-label="Open menu"
      aria-expanded={mobileOpen}
      className="rounded-sm p-1.5 text-dim transition hover:text-text sm:hidden"
    >
      <svg aria-hidden viewBox="0 0 12 12" className="size-5 fill-current" shapeRendering="crispEdges">
        <rect x="1" y="2" width="10" height="2" />
        <rect x="1" y="5" width="10" height="2" />
        <rect x="1" y="8" width="10" height="2" />
      </svg>
    </button>
  );
}
