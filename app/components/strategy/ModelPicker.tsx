"use client";
// Which model an agent thinks with. The choice is sealed inside the strategy, so our server never
// sees it. "Agent default" leaves the field out, and the agent uses the model it's deployed with.
import { modelInfo } from "@shade/shared";
import Link from "next/link";
import { PRIVACY_LABEL, pickableModels } from "@/lib/models";
import { Pill } from "../ui";

export function ModelPicker({ value, onChange }: { value: string | undefined; onChange: (id: string | undefined) => void }) {
  const chosen = value ? modelInfo(value) : undefined;
  // Keep a sealed choice visible even when this build no longer offers it, so it isn't silently dropped.
  const options = value && !pickableModels.some((m) => m.id === value) ? [...pickableModels, ...(chosen ? [chosen] : [])] : pickableModels;
  return (
    <div className="space-y-2 text-sm">
      <select
        aria-label="Model"
        className="w-full rounded-sm border border-line-bright bg-panel-2 px-3 py-2"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || undefined)}
      >
        <option value="">Agent default</option>
        {options.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label} · {PRIVACY_LABEL[m.privacy].short}
          </option>
        ))}
        {value && !chosen && <option value={value}>{value} (no longer offered)</option>}
      </select>
      {chosen && (
        <p className="flex flex-wrap items-center gap-2 text-xs text-faint">
          <Pill tone={PRIVACY_LABEL[chosen.privacy].tone}>{PRIVACY_LABEL[chosen.privacy].short}</Pill>
          {chosen.note}
        </p>
      )}
      <p className="text-xs text-faint">
        Sealed with your strategy. If the agent doesn&apos;t serve this model, it holds instead of trading. <Link href="/models" className="text-accent hover:underline">Compare models</Link>
      </p>
    </div>
  );
}
