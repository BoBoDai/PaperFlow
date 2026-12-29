import type { PaperFlags } from '../hooks/useLibrary';
import { formatRelativeDate } from '../lib/papers';
import type { Paper } from '../types';

interface PaperCardProps {
  paper: Paper;
  selected: boolean;
  flags?: PaperFlags;
  onSelect: (paper: Paper) => void;
}

export default function PaperCard({
  paper,
  selected,
  flags,
  onSelect,
}: PaperCardProps) {
  const isRead = flags?.is_read === true;
  const isSaved = flags?.is_saved === true;

  return (
    <button
      className={`mb-1.5 block w-full rounded-[10px] border px-3.5 py-3 text-left text-inherit transition-colors hover:bg-bg-hover ${
        selected ? 'border-accent bg-bg-hover' : 'border-transparent'
      }`}
      onClick={() => onSelect(paper)}
    >
      <div className="mb-1 flex items-start justify-between gap-2">
        <h3
          className={`m-0 text-sm font-semibold leading-snug ${
            isRead ? 'text-fg-dim' : 'text-fg'
          }`}
        >
          {paper.title}
        </h3>
        {isSaved && (
          <span
            className="shrink-0 text-xs text-accent"
            title="已收藏"
            aria-label="已收藏"
          >
            ★
          </span>
        )}
      </div>
      <p className="m-0 text-xs text-fg-dim">
        {paper.authors.slice(0, 3).join(', ')}
        {paper.authors.length > 3 && ' 等'}
        {' · '}
        <span title={paper.published.slice(0, 10)}>
          {formatRelativeDate(paper.published)}
        </span>
        {' · '}
        {paper.source}
        {isRead && ' · 已读'}
      </p>
      <p className="mt-1.5 line-clamp-2 text-[12.5px] leading-relaxed text-fg-dim">
        {paper.abstract_text}
      </p>
      {paper.categories.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {paper.categories.slice(0, 3).map((category) => (
            <span
              key={category}
              className="rounded-full border border-border px-[7px] py-px text-[10.5px] text-fg-dim"
            >
              {category}
            </span>
          ))}
        </div>
      )}
    </button>
  );
}
