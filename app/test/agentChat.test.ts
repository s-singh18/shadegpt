import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChatMessage, intentOf, mockChatAdapter, poolFromPath, suggestions } from "../lib/client/agentChat";

const APP_DIR = fileURLToPath(new URL("../app", import.meta.url));
const ask = (text: string, path = "/pool/sol-usdc") =>
  mockChatAdapter.reply([{ id: "1", role: "user", text } satisfies ChatMessage], { path, pool: poolFromPath(path) });

afterEach(() => vi.restoreAllMocks());

describe("agent chat (mock adapter)", () => {
  it("reads the pool from a pool page's path only", () => {
    expect(poolFromPath("/pool/sol-usdc")).toBe("sol-usdc");
    expect(poolFromPath("/pool/sol-usdc#balance")).toBe("sol-usdc");
    expect(poolFromPath("/pool")).toBeUndefined();
    expect(poolFromPath("/swap")).toBeUndefined();
  });

  it("maps prompts to intents", () => {
    expect(intentOf("Manage my SOL / USDC position")).toBe("manage");
    expect(intentOf("create an agent")).toBe("create");
    expect(intentOf("Suggest a liquidity strategy")).toBe("strategy");
    expect(intentOf("How private is my position?")).toBe("privacy");
    expect(intentOf("what's my share value")).toBe("position");
    expect(intentOf("hello")).toBe("unknown");
  });

  it("offers a planned manage-position card for the pool it was opened on", async () => {
    const r = await ask("Manage my SOL / USDC position");
    const card = r.actions.find((a) => a.kind === "manage-position");
    expect(card).toMatchObject({ kind: "manage-position", pool: "sol-usdc", planned: true });
  });

  it("links agent creation to the financial agent form", async () => {
    const r = await ask("create an agent", "/swap");
    expect(r.actions).toContainEqual(expect.objectContaining({ kind: "create-agent", href: "/agents/new?type=financial" }));
  });

  it("only links to pages that exist", async () => {
    const prompts = ["Manage my position", "create an agent", "Suggest a strategy", "Is it private?", "my balance", "hi"];
    for (const path of ["/pool/sol-usdc", "/swap"])
      for (const p of prompts)
        for (const a of (await ask(p, path)).actions) {
          if (a.kind === "manage-position") continue;
          const page = a.href.split(/[?#]/)[0]!.replace(/^\/pool\/[^/]+$/, "/pool/[pair]");
          expect(existsSync(`${APP_DIR}${page}/page.tsx`), a.href).toBe(true);
        }
  });

  it("is labelled as sample replies and sends nothing anywhere", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(mockChatAdapter.live).toBe(false);
    await ask("Suggest a strategy");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("has page-specific starter prompts", () => {
    expect(suggestions({ path: "/pool/sol-usdc", pool: "sol-usdc" })[0]).toBe("Manage my SOL / USDC position");
    expect(suggestions({ path: "/swap" })).toContain("Create an agent");
  });
});
