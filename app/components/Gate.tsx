"use client";
import type { ReactNode } from "react";
import { useApp } from "./Providers";
import { Button, Card, ErrorNote } from "./ui";

/** Renders children only when signed in; otherwise a connect prompt. */
export function Gate({ children }: { children: ReactNode }) {
  const { ready, accountId, connect, connecting, error } = useApp();
  if (!ready) return <p className="text-dim">Loading…</p>;
  if (!accountId)
    return (
      <Card className="mx-auto max-w-md text-center">
        <p className="mb-4 text-dim">Connect a NEAR wallet to continue.</p>
        <Button onClick={() => void connect()} disabled={connecting}>
          {connecting ? "Connecting…" : "Connect wallet"}
        </Button>
        <div className="mt-3">
          <ErrorNote error={error} />
        </div>
      </Card>
    );
  return <>{children}</>;
}
