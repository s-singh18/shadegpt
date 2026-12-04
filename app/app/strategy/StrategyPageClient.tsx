"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";

export function StrategyRedirect() {
  const edit = useSearchParams().get("edit");
  const router = useRouter();
  useEffect(() => {
    router.replace(edit ? `/agents/${encodeURIComponent(edit)}` : "/agents/new?type=financial");
  }, [edit, router]);
  return <p className="text-dim">Moving you to Agents…</p>;
}
