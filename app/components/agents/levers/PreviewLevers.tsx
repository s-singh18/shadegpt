"use client";
// Levers for agent types that don't run yet (security, content). Local state only: nothing here
// is sealed or sent anywhere until these agents can actually run inside the enclave.
import { useState } from "react";
import type { AgentType } from "@/lib/agentTypes";
import { NumberInput, Row, Segmented } from "../../strategy/LeverPanel";

const input = "w-full rounded-sm border border-line-bright bg-panel-2 px-3 py-2 text-sm";

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

export function SecurityLevers() {
  const [target, setTarget] = useState("");
  const [chain, setChain] = useState<"near" | "ethereum" | "solana" | "github">("near");
  const [depth, setDepth] = useState<"quick" | "standard" | "deep">("standard");
  const [threshold, setThreshold] = useState<"low" | "medium" | "high" | "critical">("high");
  const [schedule, setSchedule] = useState<"push" | "hourly" | "daily">("daily");
  const [autoIssue, setAutoIssue] = useState(true);
  return (
    <div className="divide-y divide-line">
      <Row label="Target" hint="Contract address, account id or repository URL.">
        <input aria-label="Target" className={input} placeholder="vault.near · 0x… · https://github.com/…" value={target} onChange={(e) => setTarget(e.target.value)} />
      </Row>
      <Row label="Where it lives">
        <Segmented label="Chain" value={chain} onChange={setChain} options={[{ value: "near", label: "NEAR" }, { value: "ethereum", label: "EVM" }, { value: "solana", label: "Solana" }, { value: "github", label: "Repo" }]} />
      </Row>
      <Row label="Scan depth" hint="Deeper scans take longer and cost more.">
        <Segmented label="Scan depth" value={depth} onChange={setDepth} options={[{ value: "quick", label: "Quick" }, { value: "standard", label: "Standard" }, { value: "deep", label: "Deep" }]} />
      </Row>
      <Row label="Alert at" hint="Only findings at or above this severity alert you.">
        <Segmented label="Alert threshold" value={threshold} onChange={setThreshold} options={(["low", "medium", "high", "critical"] as const).map((v) => ({ value: v, label: v }))} />
      </Row>
      <Row label="Schedule">
        <Segmented label="Schedule" value={schedule} onChange={setSchedule} options={[{ value: "push", label: "On push" }, { value: "hourly", label: "Hourly" }, { value: "daily", label: "Daily" }]} />
      </Row>
      <Row label="Actions">
        <Toggle label="Open an issue for each finding" checked={autoIssue} onChange={setAutoIssue} />
      </Row>
    </div>
  );
}

export function ContentLevers() {
  const [source, setSource] = useState("");
  const [clipSec, setClipSec] = useState(45);
  const [perDay, setPerDay] = useState(3);
  const [platforms, setPlatforms] = useState({ x: true, tiktok: false, shorts: true });
  const [tone, setTone] = useState<"hype" | "neutral" | "funny">("neutral");
  const [approve, setApprove] = useState(true);
  return (
    <div className="divide-y divide-line">
      <Row label="Source" hint="Channel, stream or video URL to clip from.">
        <input aria-label="Source" className={input} placeholder="https://youtube.com/@… · twitch.tv/…" value={source} onChange={(e) => setSource(e.target.value)} />
      </Row>
      <Row label="Clip length">
        <NumberInput label="Clip length" value={clipSec} min={5} step={5} onChange={(v) => setClipSec(Math.max(5, Math.min(180, v)))} suffix="seconds" />
      </Row>
      <Row label="Posts per day" hint="A hard cap across all platforms.">
        <NumberInput label="Posts per day" value={perDay} min={0} onChange={(v) => setPerDay(Math.max(0, Math.min(50, v)))} />
      </Row>
      <Row label="Platforms">
        <div className="flex flex-wrap gap-4">
          <Toggle label="X" checked={platforms.x} onChange={(v) => setPlatforms({ ...platforms, x: v })} />
          <Toggle label="TikTok" checked={platforms.tiktok} onChange={(v) => setPlatforms({ ...platforms, tiktok: v })} />
          <Toggle label="YouTube Shorts" checked={platforms.shorts} onChange={(v) => setPlatforms({ ...platforms, shorts: v })} />
        </div>
      </Row>
      <Row label="Tone">
        <Segmented label="Tone" value={tone} onChange={setTone} options={(["hype", "neutral", "funny"] as const).map((v) => ({ value: v, label: v }))} />
      </Row>
      <Row label="Approval" hint="Copilot for content: nothing posts without you.">
        <Toggle label="Ask me before posting" checked={approve} onChange={setApprove} />
      </Row>
    </div>
  );
}

export function PreviewLevers({ type }: { type: Exclude<AgentType, "financial"> }) {
  return type === "security" ? <SecurityLevers /> : <ContentLevers />;
}
