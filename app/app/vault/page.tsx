import { redirect } from "next/navigation";

// The old private-vault page. Your balance and keys now live in the account sidebar, and each
// agent's activity is on its own page.
export default function VaultRedirect() {
  redirect("/agents/mine");
}
