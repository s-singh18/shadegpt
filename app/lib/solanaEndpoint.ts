// Which Solana RPC the browser talks to, in one place: the client reads from it, and next.config.ts
// builds the CSP's connect-src from it, so the two can't drift apart. Dependency-free on purpose,
// because next.config.ts imports it before the app's packages are compiled.

export const SOLANA_CLUSTER_NAMES = ["mainnet-beta", "devnet", "localnet"] as const;
export type SolanaClusterName = (typeof SOLANA_CLUSTER_NAMES)[number];

export const DEFAULT_RPC: Record<SolanaClusterName, string> = {
  "mainnet-beta": "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com",
  localnet: "http://127.0.0.1:8899",
};

/** NEXT_PUBLIC_SOLANA_CLUSTER, or devnet when it is unset or unknown. */
export function resolveSolanaCluster(value: string | undefined): SolanaClusterName {
  return (SOLANA_CLUSTER_NAMES as readonly string[]).includes(value ?? "") ? (value as SolanaClusterName) : "devnet";
}

/** NEXT_PUBLIC_SOLANA_RPC_URL, or the cluster's public RPC. */
export function resolveSolanaRpcUrl(rpcUrl: string | undefined, cluster: SolanaClusterName): string {
  return rpcUrl || DEFAULT_RPC[cluster];
}

/**
 * The CSP sources that let the browser reach `url`: its origin, and the websocket origin (https →
 * wss, http → ws, and port + 1 when a port is given, as Solana's validator and web3.js do). Origins
 * only, never the path or query, so a private RPC's API key never ends up in a response header.
 */
export function rpcConnectSources(url: string): string[] {
  const u = new URL(url);
  const ws = new URL(u.origin);
  ws.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  if (u.port) ws.port = String(Number(u.port) + 1);
  return [u.origin, ws.origin];
}
