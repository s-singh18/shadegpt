import { AGENT_TYPES, type AgentType } from "@/lib/agentTypes";
import { Pill } from "../ui";

/** Color-coded agent Type: Financial (green), Security (red), Content (yellow). */
export function TypeBadge({ type }: { type: AgentType }) {
  const t = AGENT_TYPES[type];
  return (
    <Pill tone={t.tone}>
      <span aria-hidden className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: t.color, boxShadow: `0 0 6px ${t.color}` }} />
      {t.label}
    </Pill>
  );
}
