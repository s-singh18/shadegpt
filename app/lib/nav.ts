// The app's navigation, grouped the way the sidebar shows it. One list, read by the sidebar and
// by test/nav.test.ts (which checks every href has a page). Every section is browsable signed
// out; pages that need a wallet gate themselves.

export type NavIcon = "swap" | "perps" | "pool" | "market" | "agent" | "plus" | "lend" | "vault" | "stake" | "model";

export interface NavItem {
  href: string;
  label: string;
  icon: NavIcon;
  /** Not built yet: the page is a preview and the sidebar tags it "Soon". */
  preview?: boolean;
  /** Live, but on devnet only (devnet tokens have no value): the sidebar tags it "Devnet". */
  devnet?: boolean;
  /** Exact match only, so /agents doesn't also light up under /agents/mine. */
  exact?: boolean;
}

export interface NavGroup {
  group: string;
  items: NavItem[];
}

export const NAV: NavGroup[] = [
  {
    group: "Trade",
    items: [
      { href: "/swap", label: "Swap", icon: "swap", devnet: true },
      { href: "/perps", label: "Perps", icon: "perps", preview: true },
      { href: "/pool", label: "Pools", icon: "pool", devnet: true },
    ],
  },
  {
    group: "Agents",
    items: [
      { href: "/agents", label: "Marketplace", icon: "market", exact: true },
      { href: "/agents/mine", label: "My agents", icon: "agent" },
      { href: "/agents/new", label: "Create agent", icon: "plus" },
      { href: "/models", label: "Models", icon: "model" },
    ],
  },
  {
    group: "Earn",
    items: [
      { href: "/earn", label: "Lend", icon: "lend", preview: true },
      { href: "/vaults", label: "Vaults", icon: "vault", preview: true },
      { href: "/stake", label: "Stake", icon: "stake", preview: true },
    ],
  },
];

/** Whether a nav item is the current page. Agent pages (/agents/<id>) count as My agents. */
export function isActive(item: NavItem, path: string): boolean {
  if (item.exact) return path === item.href;
  if (item.href === "/agents/mine") return path === "/agents/mine" || (/^\/agents\/[^/]+$/.test(path) && path !== "/agents/new");
  return path === item.href || path.startsWith(item.href + "/");
}
