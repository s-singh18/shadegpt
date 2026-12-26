import type { Metadata } from "next";
import { Suspense } from "react";
import { PoolDetail } from "@/components/pool/PoolDetail";

export async function generateMetadata({ params }: { params: Promise<{ pair: string }> }): Promise<Metadata> {
  const { pair } = await params;
  return { title: `${pair.toUpperCase().replace("-", " / ")} pool` };
}

// Not async: the params promise is resolved inside <Suspense>, so the route keeps a static shell
// (Cache Components). The pool list lives in the browser bundle (it follows NEXT_PUBLIC_* config),
// so the client component resolves the pair and says so when it doesn't exist.
export default function PoolPage({ params }: { params: Promise<{ pair: string }> }) {
  return <Suspense>{params.then(({ pair }) => <PoolDetail pair={pair} />)}</Suspense>;
}
