"use client";
// A left-side "on this page" nav for the agent dashboard, docs-site style: jump to a section and
// see which one you're looking at as you scroll.
import { useEffect, useState } from "react";
import { cx } from "../ui";

export function AgentToc({ items, className }: { items: { id: string; label: string }[]; className?: string }) {
  const [active, setActive] = useState(items[0]?.id);
  const ids = items.map((i) => i.id).join(",");

  useEffect(() => {
    const els = ids
      .split(",")
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => !!el);
    if (els.length === 0) return;
    const visible = new Map<string, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) visible.set(e.target.id, e.isIntersecting ? e.intersectionRatio : 0);
        const top = [...visible.entries()].filter(([, ratio]) => ratio > 0).sort((a, b) => b[1] - a[1])[0];
        if (top) setActive(top[0]);
      },
      { rootMargin: "-80px 0px -70% 0px", threshold: [0, 0.25, 0.5, 0.75, 1] },
    );
    for (const el of els) observer.observe(el);
    return () => observer.disconnect();
  }, [ids]);

  return (
    <nav aria-label="On this page" className={className}>
      <p className="mb-2 font-mono text-[10px] uppercase text-faint">On this page</p>
      <ul className="space-y-1 border-l border-line">
        {items.map((i) => (
          <li key={i.id}>
            <a
              href={`#${i.id}`}
              className={cx(
                "-ml-px block border-l-2 py-1 pl-3 text-sm transition",
                active === i.id ? "border-accent text-accent" : "border-transparent text-dim hover:text-text",
              )}
            >
              {i.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
