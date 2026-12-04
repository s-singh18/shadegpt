"use client";
import { use } from "react";
import { AgentPage } from "@/components/agents/AgentPage";

export function AgentPageClient({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <AgentPage key={id} id={id} />;
}
