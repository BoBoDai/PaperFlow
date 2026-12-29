import { Fragment } from 'react';

import { parseInlineMarkdown, parseMarkdownBlocks } from '../lib/markdown';

interface MarkdownTextProps {
  content: string;
  className?: string;
  inlineOnly?: boolean;
}

function renderInline(text: string) {
  const tokens = parseInlineMarkdown(text);
  return tokens.map((token, idx) => {
    switch (token.type) {
      case 'code':
        return (
          <code
            key={idx}
            className="rounded bg-bg-hover px-1 py-0.5 font-mono text-[0.9em] text-fg"
          >
            {token.text}
          </code>
        );
      case 'bold':
        return (
          <strong key={idx} className="font-semibold text-fg">
            {token.text}
          </strong>
        );
      case 'italic':
        return (
          <em key={idx} className="italic">
            {token.text}
          </em>
        );
      case 'math':
        return (
          <code
            key={idx}
            className="rounded bg-accent/10 px-1 py-0.5 font-mono text-[0.9em] text-fg"
          >
            {token.text}
          </code>
        );
      default:
        return <Fragment key={idx}>{token.text}</Fragment>;
    }
  });
}

function renderLines(lines: string[]) {
  return lines.map((line, idx) => (
    <Fragment key={idx}>
      {idx > 0 && <br />}
      {renderInline(line)}
    </Fragment>
  ));
}

export default function MarkdownText({
  content,
  className = '',
  inlineOnly = false,
}: MarkdownTextProps) {
  if (inlineOnly) {
    return <span className={className}>{renderInline(content)}</span>;
  }

  const blocks = parseMarkdownBlocks(content);
  if (blocks.length === 0) return null;

  return (
    <div className={`space-y-2 break-words ${className}`}>
      {blocks.map((block, index) => {
        switch (block.type) {
          case 'heading': {
            const size =
              block.level === 1
                ? 'text-[15px] font-semibold'
                : block.level === 2
                  ? 'text-[14px] font-semibold'
                  : 'text-[13px] font-semibold';
            return (
              <div key={index} className={`${size} mt-1 text-fg`}>
                {renderInline(block.text)}
              </div>
            );
          }
          case 'code':
            return (
              <pre
                key={index}
                className="overflow-x-auto rounded-md border border-border bg-bg p-2.5 font-mono text-xs leading-relaxed text-fg"
              >
                <code>{block.text}</code>
              </pre>
            );
          case 'blockquote':
            return (
              <blockquote
                key={index}
                className="m-0 border-l-2 border-accent/60 pl-3 text-fg-dim"
              >
                {renderLines(block.lines)}
              </blockquote>
            );
          case 'ul':
            return (
              <ul key={index} className="m-0 list-disc space-y-1 pl-5">
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx}>{renderInline(item)}</li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={index} className="m-0 list-decimal space-y-1 pl-5">
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx}>{renderInline(item)}</li>
                ))}
              </ol>
            );
          case 'paragraph':
            return (
              <p key={index} className="m-0">
                {renderLines(block.lines)}
              </p>
            );
        }
      })}
    </div>
  );
}
