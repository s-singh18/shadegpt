"use client";
import { useSearchParams } from "next/navigation";
import { StrategyBuilder } from "@/components/strategy/StrategyBuilder";

export function StrategyPageClient() {
  const edit = useSearchParams().get("edit");
  return <StrategyBuilder key={edit ?? "new"} editId={edit} />;
}
