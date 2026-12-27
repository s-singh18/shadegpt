// Off-chain signals, fetched from inside the enclave over TLS. Each is reduced to a few named
// numbers before it gets near the prompt. Remote text never reaches the model, so a feed can't
// inject instructions.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { SignalReading, SignalToggles, WebhookSignal } from "@shade/shared";
import { fetchJson } from "../http";

export interface Signals {
  gather(toggles: SignalToggles): Promise<SignalReading[]>;
}

const TIMEOUT_MS = 5000;

async function settle(source: SignalReading["source"], fn: () => Promise<SignalReading["values"]>): Promise<SignalReading> {
  try {
    return { source, ok: true, values: await fn() };
  } catch {
    return { source, ok: false, values: {} };
  }
}

// ---- live ------------------------------------------------------------------------------------

async function fearGreed(): Promise<SignalReading["values"]> {
  const r = await fetchJson<{ data?: { value?: string; value_classification?: string }[] }>("https://api.alternative.me/fng/?limit=2", {
    timeoutMs: TIMEOUT_MS,
    maxBytes: 20_000,
  });
  const [today, yesterday] = r.data ?? [];
  const value = Number(today?.value);
  if (!Number.isFinite(value)) throw new Error("no value");
  const cls = String(today?.value_classification ?? "").replace(/[^A-Za-z ]/g, "").slice(0, 20);
  return { index: value, change1d: value - Number(yesterday?.value ?? value), classification: cls };
}

async function funding(): Promise<SignalReading["values"]> {
  const out: SignalReading["values"] = {};
  await Promise.all(
    (["SOL", "ETH", "NEAR"] as const).map(async (sym) => {
      const r = await fetchJson<{ lastFundingRate?: string }>(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${sym}USDT`, {
        timeoutMs: TIMEOUT_MS,
        maxBytes: 10_000,
      });
      const rate = Number(r.lastFundingRate);
      if (Number.isFinite(rate)) out[`${sym}_funding_bps`] = Math.round(rate * 1e4 * 100) / 100;
    }),
  );
  if (!Object.keys(out).length) throw new Error("no funding data");
  return out;
}

const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/** Refuse webhooks that resolve to loopback, link-local or private ranges (SSRF from the enclave). */
export async function assertPublicHost(url: URL): Promise<void> {
  if (url.protocol !== "https:") throw new Error("webhook must be https");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  for (const { address } of addrs) {
    const v6 = address.toLowerCase();
    if (PRIVATE_V4.some((r) => r.test(address)) || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80") || v6.startsWith("::ffff:")) {
      throw new Error("webhook resolves to a private address");
    }
  }
}

/** Keep only up to 20 top-level numeric or boolean fields with plain names. */
export function reduceWebhook(body: unknown): SignalReading["values"] {
  const out: SignalReading["values"] = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) return out;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (Object.keys(out).length >= 20) break;
    if (!/^[A-Za-z0-9_]{1,40}$/.test(k)) continue;
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

async function webhook(w: WebhookSignal): Promise<SignalReading["values"]> {
  const url = new URL(w.url);
  await assertPublicHost(url);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (w.headerName && w.headerValue) headers[w.headerName] = w.headerValue;
  return reduceWebhook(await fetchJson(url.toString(), { headers, timeoutMs: TIMEOUT_MS, maxBytes: 16_000 }));
}

export class LiveSignals implements Signals {
  async gather(t: SignalToggles): Promise<SignalReading[]> {
    const jobs: Promise<SignalReading>[] = [];
    if (t.fearGreed) jobs.push(settle("fearGreed", fearGreed));
    if (t.funding) jobs.push(settle("funding", funding));
    if (t.webhook) jobs.push(settle("webhook", () => webhook(t.webhook!)));
    return Promise.all(jobs);
  }
}

// ---- mock: slow deterministic waves, so behaviour changes over minutes in dev --------------

export class MockSignals implements Signals {
  constructor(private readonly now: () => number = Date.now) {}
  async gather(t: SignalToggles): Promise<SignalReading[]> {
    const phase = this.now() / 600_000; // 10-minute period
    const out: SignalReading[] = [];
    if (t.fearGreed) {
      const index = Math.round(50 + 35 * Math.sin(phase));
      out.push({ source: "fearGreed", ok: true, sample: true, values: { index, change1d: Math.round(10 * Math.cos(phase)), classification: index < 25 ? "Extreme Fear" : index < 45 ? "Fear" : index < 55 ? "Neutral" : index < 75 ? "Greed" : "Extreme Greed" } });
    }
    if (t.funding) {
      const f = (k: number) => Math.round(Math.sin(phase + k) * 150) / 100;
      out.push({ source: "funding", ok: true, sample: true, values: { SOL_funding_bps: f(0), ETH_funding_bps: f(1), NEAR_funding_bps: f(2) } });
    }
    if (t.webhook) out.push({ source: "webhook", ok: true, sample: true, values: { mock_signal: Math.round(Math.cos(phase) * 100) / 100 } });
    return out;
  }
}
