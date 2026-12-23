// The local engine against a stand-in OpenAI-compatible server on loopback, as Ollama would serve it.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { LocalModel } from "../src/llm/local";
import type { PromptInput } from "../src/llm/prompt";
import { freshState } from "../src/state";

const input = {
  thesis: "t",
  levers: { allowedAssets: ["USDC", "SOL"], reserveFloorUsdc: 0 },
  balances: { USDC: 100, NEAR: 0, ETH: 0, SOL: 0 },
  prices: {},
  signals: [],
  state: freshState(),
  memory: null,
  now: 0,
} as unknown as PromptInput;

const DECISION = { action: "HOLD", fromAsset: null, toAsset: null, amountUsd: null, confidence: 0.6, thesisConditionsMet: [], reasoning: "wait" };

let server: http.Server | null = null;
afterEach(() => server?.close());

/** Serve chat completions; `statuses` answers each request in turn (default 200). */
async function serve(content: string, statuses: number[] = []) {
  const bodies: Record<string, unknown>[] = [];
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      const status = statuses[bodies.length - 1] ?? 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        status === 200
          ? JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] })
          : JSON.stringify({ error: { message: "bad" } }),
      );
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const model = new LocalModel(readConfig({ INTERNAL_TOKEN: "t", ENGINE: "local", LOCAL_BASE_URL: `http://127.0.0.1:${port}/v1`, LOCAL_MODEL: "qwen3:4b-instruct" }));
  return { model, bodies };
}

describe("LocalModel", () => {
  it("returns the decision with an unattested local receipt", async () => {
    const { model, bodies } = await serve(JSON.stringify(DECISION));
    const r = await model.decide(input);
    expect(r.decision?.action).toBe("HOLD");
    expect(r.attestation).toMatchObject({ provider: "local", modelId: "qwen3:4b-instruct", signature: null, encrypted: false });
    expect(bodies[0]).toMatchObject({ model: "qwen3:4b-instruct", temperature: 0, response_format: { type: "json_schema" } });
  });

  it("marks unparseable output so the strategy holds", async () => {
    const { model } = await serve("not json");
    expect(await model.decide(input)).toMatchObject({ decision: null, invalid: "unparseable" });
  });

  it("falls back to json_object once when the server rejects json_schema", async () => {
    const { model, bodies } = await serve(JSON.stringify(DECISION), [400]);
    expect((await model.decide(input)).decision?.action).toBe("HOLD");
    expect(bodies.map((b) => (b.response_format as { type: string }).type)).toEqual(["json_schema", "json_object"]);
  });
});
