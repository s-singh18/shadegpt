// Rate limits on a public RPC are routine, and mean "ask again in a moment", not "it failed".
import { type RpcTransport, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, isSolanaError } from "@solana/kit";

const DELAYS_MS = [1000, 2000, 4000];

/** Still rate limited after every retry. */
export class RateLimitedError extends Error {
  constructor(cause: unknown) {
    super("The Solana network is busy (too many requests). Try again in a moment.", { cause });
  }
}

/** The RPC refused the request before running it (HTTP 429), so asking again can't do it twice. */
export function isRateLimited(e: unknown): boolean {
  return e instanceof RateLimitedError || (isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) && e.context.statusCode === 429);
}

/**
 * No usable answer came back: a dropped connection or an HTTP error, as opposed to the RPC
 * answering with a refusal (a failed simulation, say). For a send, the transaction may have gone out.
 */
export function isNoAnswer(e: unknown): boolean {
  return isRateLimited(e) || isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) || e instanceof TypeError;
}

/** Retries rate-limited requests, waiting longer each time, then gives up with a RateLimitedError. */
export function withRateLimitRetry(transport: RpcTransport, delays: number[] = DELAYS_MS): RpcTransport {
  return (async (config: Parameters<RpcTransport>[0]) => {
    for (let i = 0; ; i++) {
      try {
        return await transport(config);
      } catch (e) {
        if (!isRateLimited(e) || config.signal?.aborted) throw e;
        if (i >= delays.length) throw new RateLimitedError(e);
        // Jitter, so the page's pollers don't all come back at the same instant.
        await new Promise((r) => setTimeout(r, delays[i]! * (0.75 + Math.random() / 2)));
      }
    }
  }) as RpcTransport;
}
