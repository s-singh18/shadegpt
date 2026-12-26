// The RPC the browser talks to, and the CSP sources next.config.ts builds from it.
import { SOLANA_CLUSTERS } from "@shade/shared";
import { describe, expect, it } from "vitest";
import { DEFAULT_RPC, SOLANA_CLUSTER_NAMES, resolveSolanaCluster, resolveSolanaRpcUrl, rpcConnectSources } from "@/lib/solanaEndpoint";

describe("solana endpoint", () => {
  it("keeps the same cluster list as @shade/shared", () => {
    expect([...SOLANA_CLUSTER_NAMES]).toEqual([...SOLANA_CLUSTERS]);
  });

  it("falls back to devnet for an unset or unknown cluster", () => {
    expect(resolveSolanaCluster(undefined)).toBe("devnet");
    expect(resolveSolanaCluster("testnet")).toBe("devnet");
    expect(resolveSolanaCluster("localnet")).toBe("localnet");
  });

  it("uses each cluster's public RPC unless one is configured", () => {
    for (const c of SOLANA_CLUSTER_NAMES) expect(resolveSolanaRpcUrl(undefined, c)).toBe(DEFAULT_RPC[c]);
    expect(resolveSolanaRpcUrl("", "devnet")).toBe(DEFAULT_RPC.devnet);
    expect(resolveSolanaRpcUrl("https://rpc.example.com/x", "devnet")).toBe("https://rpc.example.com/x");
  });

  it("allows the public RPC and its websocket", () => {
    expect(rpcConnectSources(DEFAULT_RPC.devnet)).toEqual(["https://api.devnet.solana.com", "wss://api.devnet.solana.com"]);
  });

  it("allows only a private RPC's origin, never its key", () => {
    const sources = rpcConnectSources("https://devnet.helius-rpc.com/v1/abc?api-key=SECRET");
    expect(sources).toEqual(["https://devnet.helius-rpc.com", "wss://devnet.helius-rpc.com"]);
    expect(sources.join(" ")).not.toContain("SECRET");
    expect(sources.join(" ")).not.toContain("abc");
  });

  it("puts the localnet websocket on the next port", () => {
    expect(rpcConnectSources(DEFAULT_RPC.localnet)).toEqual(["http://127.0.0.1:8899", "ws://127.0.0.1:8900"]);
  });
});
