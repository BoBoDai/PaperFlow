export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'code'; text: string }
  | { type: 'math'; text: string };

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'code'; lang: string; text: string }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'paragraph'; lines: string[] };

const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const FENCE_RE = /^```([\w+-]*)\s*$/;
const UL_RE = /^\s*(?:[-*•])\s+(.+)$/;
const OL_RE = /^\s*\d+[.)]\s+(.+)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;

/**
 * Parse a lightweight subset of Markdown into structured blocks.
 *
 * Handles streaming LLM output gracefully (including unclosed code fences)
 * and never emits raw HTML.
 */
export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  if (!input) return [];
  const rawLines = input.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < rawLines.length) {
    const line = rawLines[i] ?? '';
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fenceMatch = line.trim().match(FENCE_RE);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < rawLines.length) {
        const nextLine = rawLines[i] ?? '';
        if (nextLine.trim().startsWith('```')) break;
        codeLines.push(nextLine);
        i += 1;
      }
      if (i < rawLines.length) {
        i += 1;
      }
      blocks.push({ type: 'code', lang, text: codeLines.join('\n') });
      continue;
    }

    const headingMatch = line.trim().match(HEADING_RE);
    if (headingMatch && headingMatch[1] && headingMatch[2]) {
      const level = Math.min(4, Math.max(1, headingMatch[1].length)) as
        | 1
        | 2
        | 3
        | 4;
      blocks.push({ type: 'heading', level, text: headingMatch[2].trim() });
      i += 1;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const lines: string[] = [];
      while (i < rawLines.length) {
        const nextLine = rawLines[i] ?? '';
        const m = nextLine.match(QUOTE_RE);
        if (!m) break;
        lines.push(m[1] ?? '');
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines });
      continue;
    }

    if (UL_RE.test(line)) {
      const items: string[] = [];
      while (i < rawLines.length) {
        const nextLine = rawLines[i] ?? '';
        const m = nextLine.match(UL_RE);
        if (!m?.[1]) break;
        items.push(m[1].trim());
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    if (OL_RE.test(line)) {
      const items: string[] = [];
      while (i < rawLines.length) {
        const nextLine = rawLines[i] ?? '';
        const m = nextLine.match(OL_RE);
        if (!m?.[1]) break;
        items.push(m[1].trim());
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < rawLines.length) {
      const nextLine = rawLines[i] ?? '';
      const trimmed = nextLine.trim();
      if (
        trimmed === '' ||
        FENCE_RE.test(trimmed) ||
        HEADING_RE.test(trimmed) ||
        QUOTE_RE.test(nextLine) ||
        UL_RE.test(nextLine) ||
        OL_RE.test(nextLine)
      ) {
        break;
      }
      paraLines.push(nextLine);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', lines: paraLines });
    }
  }

  return blocks;
}

/**
 * Tokenize inline Markdown (`code`, **bold**, *italic*, and $math$) safely.
 */
export function parseInlineMarkdown(text: string): InlineNode[] {
  if (!text) return [];
  const nodes: InlineNode[] = [];
  // Match inline code, bold, italic, or LaTeX-style inline math (avoiding plain
  // currency numbers like "$50 and $100").
  const pattern =
    /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|\*([^*\n]+?)\*|\$([^\s$][^$\n]*?[^\s$]|[^\s$0-9])\$/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    // Reject currency spans such as "$50" or "$12.50" in math capture group.
    if (match[4] !== undefined && /^\d+(?:[.,]\d+)?$/.test(match[4])) {
      continue;
    }

    if (match.index > lastIndex) {
      nodes.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    }

    if (match[1] !== undefined) {
      nodes.push({ type: 'code', text: match[1] });
    } else if (match[2] !== undefined) {
      nodes.push({ type: 'bold', text: match[2] });
    } else if (match[3] !== undefined) {
      nodes.push({ type: 'italic', text: match[3] });
    } else if (match[4] !== undefined) {
      nodes.push({ type: 'math', text: match[4] });
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push({ type: 'text', text: text.slice(lastIndex) });
  }

  return nodes;
}
