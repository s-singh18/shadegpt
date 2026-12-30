"use client";
// An announced change to a pool's perps settings, for traders and liquidity providers: it is public a day
// before it applies so that they can leave first (perps.rs `set_perp_params`).
import { useShadePool } from "@/lib/client/hooks";
import { describeChange } from "@/lib/perps/chain";
import { useNow } from "../ui";

export function SettingsNotice() {
  const book = useShadePool().data?.perps;
  const now = useNow(5_000);
  const changes = book?.next ? describeChange(book, book.next) : [];
  if (!book?.next || changes.length === 0) return null;
  const at = Number(book.next.at) * 1000;
  return (
    <div role="status" className="mb-4 rounded-sm border border-warn/40 bg-warn/5 px-3 py-2 text-sm text-warn">
      <p>{at > now ? `This pool's trading settings change on ${new Date(at).toLocaleString("en-US")}.` : "This pool's trading settings are about to change."}</p>
      <ul className="mt-1 list-disc pl-5 text-dim">
        {changes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
    </div>
  );
}
