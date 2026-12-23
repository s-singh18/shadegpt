"use client";
// "Verify Enclave Proof": the badge shows whether the agent's attestation checks out in this
// browser. The modal shows every check, the measurement, and the raw quote so the user can run
// their own DCAP verification.
import { useState } from "react";
import { useAction } from "@/lib/client/action";
import { ALLOWED_MEASUREMENTS } from "@/lib/client/enclave";
import { toast } from "@/lib/client/toast";
import { type EnclaveState, useApp } from "./Providers";
import { Button, Modal, Mono, Pill, ago } from "./ui";

export function EnclaveBadge() {
  const { enclave } = useApp();
  const [open, setOpen] = useState(false);
  const tone = !enclave ? "warn" : !enclave.verdict.ok ? "bad" : enclave.report.mode === "dev" ? "warn" : "good";
  const label = !enclave ? "Enclave offline" : !enclave.verdict.ok ? "Enclave unverified" : enclave.report.mode === "dev" ? "Dev enclave" : "Enclave verified";
  return (
    <>
      <button onClick={() => setOpen(true)} className="rounded-sm" aria-label={`${label}: view attestation`} data-testid="enclave-badge">
        <Pill tone={tone}>
          <span aria-hidden>{tone === "good" ? "●" : "◌"}</span> {label}
        </Pill>
      </button>
      <AttestationModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}

export function AttestationModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { enclave, refreshEnclave } = useApp();
  const [copied, setCopied] = useState(false);
  const { run, busy } = useAction();
  // Strict, so a failed fetch reaches the error toast instead of being swallowed like a poll's,
  // and an unchanged answer still comes back to report on.
  const recheck = () =>
    run("recheck", () => refreshEnclave({ strict: true }), {
      errorTitle: "Couldn't re-check the enclave",
      success: (s) => (s?.verdict.ok ? "Enclave attestation verified" : null),
      then: (s) => {
        if (!s?.verdict.ok) toast.push({ tone: "bad", title: "Attestation didn't verify", body: failReason(s) });
      },
    });
  return (
    <Modal open={open} onClose={onClose} title="Enclave attestation">
      {!enclave ? (
        <p className="text-sm text-dim">The agent hasn&apos;t reported an attestation yet. Nothing can be encrypted to it until it does.</p>
      ) : (
        <div className="space-y-5 text-sm">
          {enclave.report.mode === "dev" && (
            <p className="rounded-sm border border-warn/40 bg-warn/5 px-3 py-2 text-warn">
              DEVELOPMENT ENCLAVE: NOT ATTESTED. This agent is not running in a TEE. Its keys and report are self-made and prove nothing. Use it for testing only.
            </p>
          )}
          <div>
            <h3 className="mb-2 text-xs uppercase tracking-wider text-dim">Checks run in your browser</h3>
            <ul className="space-y-1.5">
              {enclave.verdict.checks.map((c) => (
                <li key={c.name} className="flex items-start gap-2">
                  <span className={c.ok ? "text-good" : "text-bad"} aria-label={c.ok ? "pass" : "fail"}>
                    {c.ok ? "✓" : "✗"}
                  </span>
                  <span>
                    <Mono className="text-dim">{c.name}</Mono> <span className="text-text">{c.detail}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2">
            <dt className="text-dim">Mode</dt>
            <dd>{enclave.report.mode === "tee" ? "Intel TDX (dstack)" : "dev"}</dd>
            <dt className="text-dim">Measurement</dt>
            <dd>
              <Mono>{enclave.report.measurementHash}</Mono>
            </dd>
            {enclave.report.measurements &&
              (["mrtd", "rtmr0", "rtmr1", "rtmr2", "rtmr3"] as const).map((k) => (
                <div key={k} className="contents">
                  <dt className="text-dim">{k.toUpperCase()}</dt>
                  <dd>
                    <Mono className="text-faint">{enclave.report.measurements![k]}</Mono>
                  </dd>
                </div>
              ))}
            <dt className="text-dim">Quote hash</dt>
            <dd>
              <Mono>{enclave.report.quoteHash}</Mono>
            </dd>
            <dt className="text-dim">Encryption key</dt>
            <dd>
              <Mono>kid {enclave.report.kid}</Mono>
            </dd>
            <dt className="text-dim">Code version</dt>
            <dd>
              <Mono>{enclave.report.codeVersion}</Mono>
            </dd>
            <dt className="text-dim">Reported</dt>
            <dd>{enclave.updatedAt ? ago(enclave.updatedAt) : "—"}</dd>
            <dt className="text-dim">Allowlist</dt>
            <dd>{ALLOWED_MEASUREMENTS.length ? ALLOWED_MEASUREMENTS.map((m) => <Mono key={m} className="block text-faint">{m}</Mono>) : <span className="text-faint">empty</span>}</dd>
          </dl>
          <p className="text-xs text-faint">
            Your browser checks that the quote commits to the agent&apos;s keys and that the measured build is on the allowlist baked into this site. It
            does not check Intel&apos;s signature over the quote. Copy the quote into a DCAP verifier to do that.
          </p>
          <div className="flex gap-2">
            {enclave.report.quote && (
              <Button
                variant="ghost"
                onClick={() => {
                  void navigator.clipboard.writeText(enclave.report.quote!);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? "Copied" : "Copy raw quote"}
              </Button>
            )}
            <Button variant="ghost" loading={busy === "recheck"} onClick={() => void recheck()}>
              Re-check
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** The first failed check, as the reason a verdict is not ok. */
function failReason(s: EnclaveState | null): string {
  if (!s) return "The agent hasn't reported an attestation.";
  const c = s.verdict.checks.find((x) => !x.ok);
  return c ? `${c.name}: ${c.detail}` : "One of the checks failed.";
}
