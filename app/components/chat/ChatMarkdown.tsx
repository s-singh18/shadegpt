// Renders a chat reply's markdown (lib/client/chatMarkdown.ts) as React elements. No HTML is ever
// injected: every piece of model text ends up as a text node.
import { Fragment } from "react";
import { type Inline, parseMarkdown } from "@/lib/client/chatMarkdown";

function Inlines({ parts }: { parts: Inline[] }) {
  return parts.map((p, i) =>
    p.kind === "bold" ? (
      <strong key={i} className="font-semibold text-text">
        {p.text}
      </strong>
    ) : p.kind === "italic" ? (
      <em key={i}>{p.text}</em>
    ) : p.kind === "code" ? (
      <code key={i} className="rounded-sm bg-panel px-1 font-mono text-[0.85em] text-text">
        {p.text}
      </code>
    ) : (
      <Fragment key={i}>{p.text}</Fragment>
    ),
  );
}

export function ChatMarkdown({ text }: { text: string }) {
  return (
    <div className="space-y-2">
      {parseMarkdown(text).map((b, i) => {
        switch (b.kind) {
          case "heading":
            return (
              <p key={i} className={b.level === 1 ? "font-semibold text-text" : "font-semibold text-text/90"}>
                <Inlines parts={b.inline} />
              </p>
            );
          case "paragraph":
            return (
              <p key={i}>
                {b.lines.map((l, j) => (
                  <Fragment key={j}>
                    {j > 0 && <br />}
                    <Inlines parts={l} />
                  </Fragment>
                ))}
              </p>
            );
          case "list": {
            const items = b.items.map((it, j) => (
              <li key={j}>
                <Inlines parts={it} />
              </li>
            ));
            return b.ordered ? (
              <ol key={i} start={b.start} className="list-decimal space-y-1 pl-5">
                {items}
              </ol>
            ) : (
              <ul key={i} className="list-disc space-y-1 pl-5">
                {items}
              </ul>
            );
          }
          case "code":
            return (
              <pre key={i} className="overflow-x-auto rounded-sm bg-panel px-2 py-1.5 font-mono text-xs text-text">
                {b.text}
              </pre>
            );
        }
      })}
    </div>
  );
}
