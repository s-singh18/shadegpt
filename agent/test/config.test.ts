import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";

/** A minimal environment that passes every check, so each test varies one thing. */
const base = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  INTERNAL_TOKEN: "t",
  CHAIN: "near", MARKET: "testnet",
  NEAR_RPC_URL: "https://rpc.testnet.fastnear.com",
  ...over,
});

describe("readConfig: testnet RPC check", () => {
  // Regression: FastNEAR's real testnet host has a "test" label but no "testnet"
  // substring. A bare /testnet/ test rejected it, so the agent exited before its
  // first tick and no proposal was ever produced.
  it.each([
    "https://test.rpc.fastnear.com",
    "https://rpc.testnet.fastnear.com",
    "https://rpc.testnet.near.org",
    "https://near-testnet.api.onfinality.io/public",
    "http://localhost:3030",
    "http://127.0.0.1:3030",
  ])("accepts the testnet endpoint %s", (url) => {
    expect(() => readConfig(base({ NEAR_RPC_URL: url }))).not.toThrow();
  });

  it.each([
    "https://rpc.mainnet.near.org",
    "https://rpc.mainnet.fastnear.com",
    "https://free.rpc.fastnear.com",
    "not a url",
  ])("still refuses the non-testnet endpoint %s", (url) => {
    expect(() => readConfig(base({ NEAR_RPC_URL: url }))).toThrow(/testnet NEAR_RPC_URL/);
  });

  it("only applies the check when MARKET=testnet", () => {
    expect(() => readConfig(base({ MARKET: "mock", NEAR_RPC_URL: "https://rpc.mainnet.near.org" }))).not.toThrow();
  });
});

describe("readConfig: RPC check endpoints", () => {
  it("defaults to NEAR_RPC_URL plus a second operator's endpoint", () => {
    expect(readConfig(base({ NEAR_RPC_URL: "https://rpc.testnet.fastnear.com" })).nearRpcCheckUrls).toEqual([
      "https://rpc.testnet.fastnear.com",
      "https://near-testnet.drpc.org",
    ]);
    expect(readConfig(base({ NEAR_RPC_URL: "https://near-testnet.drpc.org/" })).nearRpcCheckUrls).toEqual([
      "https://near-testnet.drpc.org",
      "https://test.rpc.fastnear.com",
    ]);
  });

  it("refuses fewer than two distinct endpoints in testnet mode", () => {
    expect(() => readConfig(base({ NEAR_RPC_CHECK_URLS: "https://rpc.testnet.near.org, https://rpc.testnet.near.org/" }))).toThrow(/at least two/);
  });

  it("refuses a mainnet endpoint among them", () => {
    expect(() => readConfig(base({ NEAR_RPC_CHECK_URLS: "https://rpc.testnet.near.org,https://rpc.mainnet.near.org" }))).toThrow(/testnet endpoints/);
  });
});

describe("readConfig: other boot refusals", () => {
  it("requires INTERNAL_TOKEN in production", () => {
    expect(() => readConfig({ NODE_ENV: "production", ALLOW_DEV: "1" })).toThrow(/INTERNAL_TOKEN/);
  });

  it("requires an API key for the nearai engine", () => {
    expect(() => readConfig(base({ ENGINE: "nearai" }))).toThrow(/NEARAI_API_KEY/);
  });

  it("refuses live execution against the mock market", () => {
    expect(() => readConfig(base({ MARKET: "mock", EXECUTION_ENABLED: "1" }))).toThrow(/needs a real market/);
  });
});

describe("readConfig: Phala engine", () => {
  it("requires an API key", () => {
    expect(() => readConfig(base({ ENGINE: "phala" }))).toThrow(/PHALA_AI_API_KEY/);
  });

  it("defaults to stock Qwen4, zero data retention and a budget that leaves room for reasoning", () => {
    const { phala } = readConfig(base({ ENGINE: "phala", PHALA_AI_API_KEY: "k" }));
    expect(phala).toMatchObject({
      baseUrl: "https://inference.phala.com/v1",
      model: "qwen/qwen4-35b-a3b",
      reasoningEffort: "low",
      maxTokens: 4000,
      composeHashes: [],
      zdr: true,
      e2ee: "off",
    });
  });

  it("parses PHALA_E2EE, and refuses v2 in production since it does not protect the reply key", () => {
    expect(readConfig(base({ PHALA_E2EE: "2.1" })).phala.e2ee).toBe("2.1");
    expect(readConfig(base({ PHALA_E2EE: "2" })).phala.e2ee).toBe("2");
    expect(() => readConfig(base({ PHALA_E2EE: "on" }))).toThrow(/PHALA_E2EE/);
    const prod = {
      NODE_ENV: "production", INTERNAL_TOKEN: "x", ATTESTATION: "tee", ENGINE: "phala", PHALA_AI_API_KEY: "k",
      CHAIN: "near", MARKET: "live", SIGNALS: "live", ACCOUNT_KEY_CHECK: "rpc",
    };
    expect(() => readConfig({ ...prod, PHALA_E2EE: "2" })).toThrow(/PHALA_E2EE=2/);
    expect(readConfig({ ...prod, PHALA_E2EE: "2.1" }).phala.e2ee).toBe("2.1");
  });

  it("parses the compose-hash allowlist and refuses malformed entries", () => {
    const a = `sha256:${"a".repeat(64)}`;
    const b = `sha256:${"b".repeat(64)}`;
    expect(readConfig(base({ ENGINE: "phala", PHALA_AI_API_KEY: "k", PHALA_COMPOSE_HASHES: `${a}, ${b},` })).phala.composeHashes).toEqual([a, b]);
    expect(() => readConfig(base({ ENGINE: "phala", PHALA_AI_API_KEY: "k", PHALA_COMPOSE_HASHES: "deadbeef" }))).toThrow(/PHALA_COMPOSE_HASHES/);
  });

  it("validates reasoning effort per provider, by its own variable name", () => {
    expect(readConfig(base({ PHALA_REASONING_EFFORT: "" })).phala.reasoningEffort).toBeNull();
    expect(readConfig(base({ PHALA_REASONING_EFFORT: "high" })).phala.reasoningEffort).toBe("high");
    expect(() => readConfig(base({ PHALA_REASONING_EFFORT: "max" }))).toThrow(/PHALA_REASONING_EFFORT/);
    expect(() => readConfig(base({ NEARAI_REASONING_EFFORT: "max" }))).toThrow(/NEARAI_REASONING_EFFORT/);
  });
});

describe("readConfig: local engine", () => {
  it("defaults to Ollama on loopback", () => {
    expect(readConfig(base({ ENGINE: "local" })).local).toEqual({
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen3:4b-instruct",
      maxTokens: 1500,
    });
  });

  it.each(["http://localhost:1234/v1", "http://127.0.0.1:8080/v1/", "http://[::1]:11434/v1"])("accepts the loopback URL %s", (url) => {
    expect(() => readConfig(base({ ENGINE: "local", LOCAL_BASE_URL: url }))).not.toThrow();
  });

  it.each(["http://192.168.1.20:11434/v1", "https://api.example.com/v1", "http://127.0.0.1.evil.com/v1", "nope"])(
    "refuses the non-loopback URL %s, so the prompt never leaves the machine",
    (url) => {
      expect(() => readConfig(base({ ENGINE: "local", LOCAL_BASE_URL: url }))).toThrow(/LOCAL_BASE_URL must be a loopback/);
    },
  );

  it("is refused in production without ALLOW_DEV", () => {
    const prod = { NODE_ENV: "production", INTERNAL_TOKEN: "x", ATTESTATION: "tee", ENGINE: "local", CHAIN: "near", MARKET: "live", SIGNALS: "live", ACCOUNT_KEY_CHECK: "rpc" };
    expect(() => readConfig(prod)).toThrow(/ENGINE=local/);
  });
});
