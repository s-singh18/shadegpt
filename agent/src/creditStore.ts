// Keeps the credit meter across restarts. The enclave has no disk of its own, so the state goes where
// strategy state goes: sealed under the enclave's state key and kept by the app, which can't read it.
//
// It never holds anything up. Until the saved state loads, the meter runs on what it has and the two
// are added together afterwards; nothing is saved before that, so an early save can't erase the day.
// The app could hand back an older blob. That only gives usage back, which is the operator's own cost.
import { SymEnvelope, aad, openSym, sealSym } from "@shade/shared";
import { z } from "zod";
import type { AgentConfig } from "./config";
import { type CreditMeter, CreditsState } from "./credits";

export interface CreditTransport {
  load(): Promise<SymEnvelope | null>;
  save(envelope: SymEnvelope): Promise<void>;
}

export function httpCreditTransport(cfg: AgentConfig): CreditTransport {
  const url = `${cfg.appUrl}/api/internal/credits`;
  const headers = { Authorization: `Bearer ${cfg.internalToken}`, "Content-Type": "application/json" };
  const call = async (init?: RequestInit) => {
    const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`app /credits → ${res.status}`);
    return res.json();
  };
  return {
    load: async () => z.object({ envelope: SymEnvelope.nullable() }).parse(await call()).envelope,
    save: async (envelope) => void (await call({ method: "POST", body: JSON.stringify({ envelope }) })),
  };
}

/** Pads the sealed state to a multiple of this, so its length doesn't track anyone's amounts. */
const PAD = 4_096;
const Sealed = CreditsState.extend({ pad: z.string() });

export class CreditStore {
  private loaded = false;
  private saved = 0;
  private lastError = "";
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private busy: Promise<void> = Promise.resolve();

  constructor(
    private readonly meter: CreditMeter,
    private readonly stateKey: Uint8Array,
    private readonly transport: CreditTransport,
    private readonly log: (msg: string) => void,
  ) {}

  /** Load if that hasn't worked yet, then save if anything changed. Never throws. */
  sync(): Promise<void> {
    this.busy = this.busy.then(() => this.run());
    return this.busy;
  }

  private async run(): Promise<void> {
    try {
      if (!this.loaded) {
        const env = await this.transport.load();
        if (env) this.open(env);
        this.loaded = true;
      }
      const version = this.meter.version;
      if (version !== this.saved) {
        const state = this.meter.snapshot();
        const pad = " ".repeat(PAD - (JSON.stringify(state).length % PAD));
        await this.transport.save(sealSym(this.stateKey, aad.credits(), { ...state, pad }));
        this.saved = version;
      }
      this.lastError = "";
    } catch (e) {
      const msg = (e as Error).message; // our own HTTP status lines, or a network error
      if (msg !== this.lastError) this.log(`credits: not saved, will retry: ${msg}`);
      this.lastError = msg;
    }
  }

  private open(env: SymEnvelope): void {
    try {
      this.meter.restore(openSym(this.stateKey, env, aad.credits(), Sealed));
    } catch {
      // Sealed by another build of the enclave, or damaged. It will never open, so start over.
      this.log("credits: saved usage can't be opened with this enclave's key; starting a new day's count");
    }
  }

  start(intervalMs = 2_000): void {
    const next = async () => {
      await this.sync();
      // Slow down while the app isn't answering.
      if (!this.stopped) this.timer = setTimeout(next, this.lastError ? intervalMs * 5 : intervalMs);
    };
    void next();
  }

  /** Stop the timer and save once more. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.sync();
  }
}
