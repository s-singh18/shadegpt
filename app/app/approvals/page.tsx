import { redirect } from "next/navigation";

// Copilot approvals now live on each agent's page.
export default function ApprovalsRedirect() {
  redirect("/agents/mine");
}
