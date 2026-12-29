import type { Metadata } from "next";
import { Suspense } from "react";
import { CurvePoolDetail } from "@/components/pool/CurvePoolDetail";

export const metadata: Metadata = { title: "Curve pool" };

// Not async, like /pool/[pair]: the params promise resolves inside <Suspense> so the route keeps a static shell.
export default function CurvePoolPage({ params }: { params: Promise<{ address: string }> }) {
  return <Suspense>{params.then(({ address }) => <CurvePoolDetail address={address} />)}</Suspense>;
}
