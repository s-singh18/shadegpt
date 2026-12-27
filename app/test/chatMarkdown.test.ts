import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "@/lib/client/chatMarkdown";

describe("chat markdown", () => {
  it("parses bold, italic and code inline", () => {
    expect(parseInline("a **b** *c* `d` __e__ _f_")).toEqual([
      { kind: "text", text: "a " },
      { kind: "bold", text: "b" },
      { kind: "text", text: " " },
      { kind: "italic", text: "c" },
      { kind: "text", text: " " },
      { kind: "code", text: "d" },
      { kind: "text", text: " " },
      { kind: "bold", text: "e" },
      { kind: "text", text: " " },
      { kind: "italic", text: "f" },
    ]);
  });

  it("leaves snake_case, a lone asterisk and links as text", () => {
    expect(parseInline("max_trade_usd is 5 * 2")).toEqual([{ kind: "text", text: "max_trade_usd is 5 * 2" }]);
    expect(parseInline("[click](https://evil.example)")).toEqual([{ kind: "text", text: "[click](https://evil.example)" }]);
  });

  it("splits the reply from the screenshot into heading-like bold, list and paragraph", () => {
    const blocks = parseMarkdown(
      "**What to watch:**\n- Slippage and spread can eat the edge,\n  especially in low-liquidity hours\n- The daily loss limit protects you\n\nWant me to sketch it?",
    );
    expect(blocks.map((b) => b.kind)).toEqual(["paragraph", "list", "paragraph"]);
    const list = blocks[1] as Extract<(typeof blocks)[number], { kind: "list" }>;
    expect(list.items).toHaveLength(2);
    expect(list.items[0]!.map((p) => p.text).join("")).toBe("Slippage and spread can eat the edge, especially in low-liquidity hours");
  });

  it("parses headings, numbered lists and code fences", () => {
    const blocks = parseMarkdown("### Plan\n1. Buy\n2) Sell\n```\nlevers: { cap: 5 }\n```\n<script>x</script>");
    expect(blocks[0]).toMatchObject({ kind: "heading", level: 3 });
    expect(blocks[1]).toMatchObject({ kind: "list", ordered: true, start: 1 });
    expect(blocks[2]).toEqual({ kind: "code", text: "levers: { cap: 5 }" });
    // HTML is just text: the renderer puts it in a text node.
    expect(blocks[3]).toEqual({ kind: "paragraph", lines: [[{ kind: "text", text: "<script>x</script>" }]] });
  });

  it("keeps single line breaks inside a paragraph", () => {
    expect(parseMarkdown("one\ntwo")).toEqual([{ kind: "paragraph", lines: [[{ kind: "text", text: "one" }], [{ kind: "text", text: "two" }]] }]);
  });
});
