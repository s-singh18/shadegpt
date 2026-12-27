import type { NextConfig } from "next";
import { resolveSolanaCluster, resolveSolanaRpcUrl, rpcConnectSources } from "./lib/solanaEndpoint";

const isDev = process.env.NODE_ENV !== "production";

// The page loads code, styles and fonts only from this origin. It talks to this origin plus the one
// Solana RPC the client is built with (NEXT_PUBLIC_SOLANA_RPC_URL, else the cluster's public RPC),
// by origin only, so a private RPC's key stays out of the header. Like every NEXT_PUBLIC_* value,
// this is fixed at build time. Everything else (Jupiter, signals, the model) is called from the
// server or the enclave, never from the browser; the wallet signs through its own extension.
const solanaRpc = rpcConnectSources(resolveSolanaRpcUrl(process.env.NEXT_PUBLIC_SOLANA_RPC_URL, resolveSolanaCluster(process.env.NEXT_PUBLIC_SOLANA_CLUSTER)));
// Dev builds only: the chat may also call a model server on this machine (NEXT_PUBLIC_DEV_MODEL_URL,
// see lib/client/agentChat.ts), by origin and only when it is loopback.
const devModelOrigin = (() => {
  if (!isDev || process.env.NEXT_PUBLIC_DEV_MODELS !== "1" || !process.env.NEXT_PUBLIC_DEV_MODEL_URL) return "";
  try {
    const u = new URL(process.env.NEXT_PUBLIC_DEV_MODEL_URL);
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) ? ` ${u.origin}` : "";
  } catch {
    return "";
  }
})();
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  `connect-src 'self' ${solanaRpc.join(" ")}${isDev ? " ws://localhost:* ws://127.0.0.1:*" : ""}${devModelOrigin}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  ...(isDev ? [] : [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]),
];

const nextConfig: NextConfig = {
  output: "standalone", // deploy/Dockerfile copies .next/standalone
  poweredByHeader: false,
  transpilePackages: ["@shade/shared"],
  // The Pyth receiver SDK (server only, lib/server/pythPost.ts) and what it brings: loaded by Node at
  // run time, never bundled. @shade/shared/pythPost requires its CommonJS build.
  serverExternalPackages: ["@pythnetwork/pyth-solana-receiver", "@solana/web3.js", "@coral-xyz/anchor", "jito-ts"],
  cacheComponents: true,
  partialPrefetching: true,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
