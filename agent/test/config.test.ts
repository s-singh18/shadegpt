import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";

/** A minimal environment that passes every check, so each test varies one thing. */
const base = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  INTERNAL_TOKEN: "t",
  MARKET: "testnet",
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
    expect(() => readConfig(base({ MARKET: "mock", EXECUTION_ENABLED: "1" }))).toThrow(/MARKET=live or MARKET=testnet/);
  });
});
