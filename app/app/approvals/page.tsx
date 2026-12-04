import type { Metadata } from "next";
import { ApprovalList } from "@/components/approvals/ApprovalList";
import { Gate } from "@/components/Gate";

export const metadata: Metadata = { title: "Approvals" };

export default function ApprovalsPage() {
  return (
    <Gate>
      <h1 className="mb-6 text-2xl font-semibold">Copilot approvals</h1>
      <ApprovalList />
    </Gate>
  );
}
