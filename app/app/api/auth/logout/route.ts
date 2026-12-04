import { handle, json } from "@/lib/server/http";
import { signOut } from "@/lib/server/session";

export const POST = handle(async () => {
  await signOut();
  return json({ ok: true });
});
