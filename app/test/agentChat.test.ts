import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChatMessage, devChatRequest, devModelUrl, historyFor, intentOf, localModelChatAdapter, mockChatAdapter, poolFromPath, suggestions } from "../lib/client/agentChat";
import { agentById } from "../lib/catalog";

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

  it("offers the Orca LP agent beside the planned card, as its own listing", async () => {
    const r = await ask("Manage my SOL / USDC position");
    expect(r.actions).toContainEqual(expect.objectContaining({ kind: "create-agent", href: "/agents/lp-manager" }));
    expect(agentById("lp-manager")?.status).toBe("mvp");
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
          const page = a.href
            .split(/[?#]/)[0]!
            .replace(/^\/pool\/[^/]+$/, "/pool/[pair]")
            .replace(/^\/agents\/(?!new$|mine$)[^/]+$/, "/agents/[id]");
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

describe("dev model chat", () => {
  const v6 = { id: "local-qwen3-4b-v6-1000", label: "v6", providerModel: "mlx-community/Qwen3-4B-Instruct-2507-4bit", adapter: "adapters/qwen3-4b-v6-1000" };

  it("is offered only with the flag set and a loopback URL", () => {
    expect(devModelUrl({ devModels: "1", url: "http://127.0.0.1:8090/v1/" })).toBe("http://127.0.0.1:8090/v1");
    expect(devModelUrl({ devModels: "1", url: "http://localhost:8090/v1" })).toBe("http://localhost:8090/v1");
    expect(devModelUrl({ devModels: "0", url: "http://127.0.0.1:8090/v1" })).toBeNull();
    expect(devModelUrl({ devModels: "1", url: "https://my-gpu.vast.ai:8090/v1" })).toBeNull();
    expect(devModelUrl({ devModels: "1", url: "http://127.0.0.1.evil.com/v1" })).toBeNull();
    expect(devModelUrl({ devModels: "1" })).toBeNull();
  });

  it("refuses a non-loopback server", () => {
    expect(() => localModelChatAdapter("https://example.com/v1", v6)).toThrow(/loopback/);
  });

  it("sends the adapter per request and returns the model's text", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: " Hold. " } }] })));
    const a = localModelChatAdapter("http://127.0.0.1:8090/v1", v6, fetchFn as unknown as typeof fetch);
    expect(a.live).toBe(true);
    const r = await a.reply([{ id: "1", role: "user", text: "What now?" }], { path: "/" });
    expect(r).toEqual({ text: "Hold.", actions: [] });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8090/v1/chat/completions");
    const body = JSON.parse(init.body as string);
    expect(body.adapters).toBe("adapters/qwen3-4b-v6-1000");
    expect(body.messages.at(-1)).toEqual({ role: "user", content: "What now?" });
    expect(devChatRequest({ ...v6, adapter: undefined }, []).adapters).toBeUndefined();
  });

  it("each compared model sees only its own replies", () => {
    const msgs: ChatMessage[] = [
      { id: "1", role: "user", text: "hi" },
      { id: "2", role: "assistant", text: "a", model: "m1" },
      { id: "3", role: "assistant", text: "b", model: "m2" },
      { id: "4", role: "user", text: "and?" },
    ];
    expect(historyFor(msgs, "m1").map((m) => m.id)).toEqual(["1", "2", "4"]);
    expect(historyFor(msgs, null).map((m) => m.id)).toEqual(["1", "4"]);
  });
});
