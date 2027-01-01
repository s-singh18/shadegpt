import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isActive, NAV } from "../lib/nav";

const APP_DIR = fileURLToPath(new URL("../app", import.meta.url));
const items = NAV.flatMap((g) => g.items);
const byHref = (href: string) => items.find((i) => i.href === href)!;

describe("nav", () => {
  it("every item has a page", () => {
    for (const { href } of items) expect(existsSync(`${APP_DIR}${href}/page.tsx`), href).toBe(true);
  });

  it("hrefs and labels are unique", () => {
    expect(new Set(items.map((i) => i.href)).size).toBe(items.length);
    expect(new Set(items.map((i) => i.label)).size).toBe(items.length);
  });

  it("does not list Approvals (agent pages carry their own)", () => {
    expect(items.some((i) => i.label === "Approvals")).toBe(false);
  });

  it("marks exactly one item active on agent routes", () => {
    const active = (path: string) => items.filter((i) => isActive(i, path)).map((i) => i.href);
    expect(active("/agents")).toEqual(["/agents"]);
    expect(active("/agents/mine")).toEqual(["/agents/mine"]);
    expect(active("/agents/new")).toEqual(["/agents/new"]);
    expect(active("/agents/abc123")).toEqual(["/agents/mine"]);
    expect(active("/swap")).toEqual(["/swap"]);
    expect(active("/")).toEqual([]);
  });

  it("previews are flagged, live sections are not", () => {
    expect(byHref("/earn").preview).toBe(true);
    expect(byHref("/agents").preview).toBeUndefined();
  });

  it("Swap, Perps and Pools are live on devnet, not previews", () => {
    for (const href of ["/swap", "/perps", "/pool"]) {
      expect(byHref(href).preview, href).toBeUndefined();
      expect(byHref(href).devnet, href).toBe(true);
    }
  });
});
