"use client";
// One poll of the trading account's setup status for the whole app.
//
// Three places want it at once — the agent page's status line, the drawer's balance line and the
// setup card — and each mounted its own 15 s poller, so an open drawer made ~18 RPC calls a
// quarter-minute against a public endpoint that rate-limits per IP. They now share this one.
import { type ReactNode, createContext, useContext } from "react";
import { useTestnetSetup } from "@/lib/client/hooks";
import { RPC_URL } from "@/lib/client/testnetSetup";

type Setup = ReturnType<typeof useTestnetSetup>;

const Ctx = createContext<Setup | null>(null);

export function TestnetSetupProvider({ children }: { children: ReactNode }) {
  const setup = useTestnetSetup(RPC_URL);
  return <Ctx.Provider value={setup}>{children}</Ctx.Provider>;
}

/** The shared status. Throws outside the provider rather than quietly polling a second time. */
export function useSharedTestnetSetup(): Setup {
  const shared = useContext(Ctx);
  if (!shared) throw new Error("useSharedTestnetSetup outside TestnetSetupProvider");
  return shared;
}
