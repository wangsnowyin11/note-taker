/**
 * A small Markdown reader for meeting notes: headings, bullet and numbered
 * lists (nested by indentation), paragraphs, bold, italic (`*…*` only: an
 * underscore is far more often part of a name than emphasis), code and links.
 * It produces a tree, never HTML, so nothing the model wrote can become markup.
 * Anything it does not know is shown as plain text.
 */
export type Inline =
  | { type: 'text'; text: string }
  | { type: 'strong'; children: Inline[] }
  | { type: 'em'; children: Inline[] }
  | { type: 'code'; text: string }
  | { type: 'link'; href: string; children: Inline[] };

export type ListItem = { content: Inline[]; children: Block[] };
export type Block =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; content: Inline[] }
  | { type: 'paragraph'; content: Inline[] }
  | { type: 'list'; ordered: boolean; items: ListItem[] }
  | { type: 'rule' };

const INLINE = /(\*\*([^*]+?)\*\*)|(`([^`]+?)`)|(\[([^\]]+?)\]\(([^)\s]+?)\))|(\*([^*\s][^*]*?)\*)/;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let rest = text;
  while (rest.length > 0) {
    const m = INLINE.exec(rest);
    if (!m) {
      out.push({ type: 'text', text: rest });
      break;
    }
    if (m.index > 0) out.push({ type: 'text', text: rest.slice(0, m.index) });
    if (m[1]) out.push({ type: 'strong', children: parseInline(m[2]!) });
    else if (m[3]) out.push({ type: 'code', text: m[4]! });
    else if (m[5]) out.push({ type: 'link', href: m[7]!, children: parseInline(m[6]!) });
    else out.push({ type: 'em', children: parseInline(m[9]!) });
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*$/;
const ITEM = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;

type Open = { indent: number; list: Extract<Block, { type: 'list' }> };

export function parseMarkdown(source: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let lists: Open[] = [];

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    blocks.push({ type: 'paragraph', content: parseInline(paragraph.join(' ')) });
    paragraph = [];
  };
  const closeLists = (): void => {
    lists = [];
  };

  for (const raw of source.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\t/g, '    ');
    if (line.trim() === '') {
      flushParagraph();
      continue;
    }
    const heading = HEADING.exec(line.trim());
    if (heading) {
      flushParagraph();
      closeLists();
      blocks.push({ type: 'heading', level: Math.min(4, heading[1]!.length) as 1 | 2 | 3 | 4, content: parseInline(heading[2]!) });
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushParagraph();
      closeLists();
      blocks.push({ type: 'rule' });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      flushParagraph();
      const indent = item[1]!.length;
      const ordered = /\d/.test(item[2]!);
      while (lists.length > 0 && lists.at(-1)!.indent > indent) lists.pop();
      let open = lists.at(-1);
      if (!open || open.indent < indent) {
        const list: Extract<Block, { type: 'list' }> = { type: 'list', ordered, items: [] };
        const parentItem = open?.list.items.at(-1);
        if (open && parentItem) parentItem.children.push(list);
        else blocks.push(list);
        open = { indent, list };
        lists.push(open);
      }
      open.list.items.push({ content: parseInline(item[3]!), children: [] });
      continue;
    }
    // A line that continues the last list item (indented under it), or a paragraph.
    const open = lists.at(-1);
    const lastItem = open?.list.items.at(-1);
    if (open && lastItem && /^\s+/.test(line) && paragraph.length === 0) {
      lastItem.content = [...lastItem.content, { type: 'text', text: ' ' }, ...parseInline(line.trim())];
      continue;
    }
    closeLists();
    paragraph.push(line.trim());
  }
  flushParagraph();
  return blocks;
}
