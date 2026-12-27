// The small slice of markdown chat replies use: headings, bullet and numbered lists, code blocks,
// paragraphs, and inline bold, italic and code. It parses into plain data that the chat renders as
// React elements, so model output never becomes HTML. Links stay plain text on purpose: a model
// (or a prompt injected into it) shouldn't be able to put a clickable link in front of the user.

export type Inline = { kind: "text" | "bold" | "italic" | "code"; text: string };

export type Block =
  | { kind: "heading"; level: 1 | 2 | 3; inline: Inline[] }
  | { kind: "paragraph"; lines: Inline[][] }
  | { kind: "list"; ordered: boolean; start: number; items: Inline[][] }
  | { kind: "code"; text: string };

// Bold first (** or __), then code, then single-marker italic. Italic with _ needs word boundaries,
// so snake_case words stay as they are.
const INLINE = /\*\*(.+?)\*\*|__(.+?)__|`([^`]+)`|\*(?!\s)([^*]+?)\*|(?<![\w])_(?!\s)([^_]+?)_(?![\w])/g;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
    if (m[1] !== undefined || m[2] !== undefined) out.push({ kind: "bold", text: (m[1] ?? m[2])! });
    else if (m[3] !== undefined) out.push({ kind: "code", text: m[3] });
    else out.push({ kind: "italic", text: (m[4] ?? m[5])! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

const BULLET = /^\s*[-*+•]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,3})[.)]\s+(.*)$/;
const HEADING = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*```/;

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: Inline[][] = [];
  let list: Extract<Block, { kind: "list" }> | null = null;
  const flush = () => {
    if (para.length) blocks.push({ kind: "paragraph", lines: para });
    if (list) blocks.push(list);
    para = [];
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (FENCE.test(line)) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !FENCE.test(lines[i]!); i++) body.push(lines[i]!);
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      blocks.push({ kind: "heading", level: Math.min(h[1]!.length, 3) as 1 | 2 | 3, inline: parseInline(h[2]!) });
      continue;
    }
    const b = BULLET.exec(line);
    const n = b ? null : NUMBERED.exec(line);
    if (b || n) {
      const ordered = !!n;
      if (para.length || (list && list.ordered !== ordered)) flush();
      list ??= { kind: "list", ordered, start: n ? Number(n[1]) : 1, items: [] };
      list.items.push(parseInline(b ? b[1]! : n![2]!));
      continue;
    }
    // A line after a list item, indented or not, continues that item (models wrap long bullets).
    if (list && /^\s+\S/.test(line)) {
      const item = list.items[list.items.length - 1]!;
      item.push({ kind: "text", text: " " }, ...parseInline(line.trim()));
      continue;
    }
    if (list) flush();
    para.push(parseInline(line));
  }
  flush();
  return blocks;
}
