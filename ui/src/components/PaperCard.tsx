import { useI18n } from '../hooks/useI18n';
import type { PaperFlags } from '../hooks/useLibrary';
import { formatCompactCount, formatRelativeDate } from '../lib/papers';
import type { Paper } from '../types';

export interface PaperCardTrendingMeta {
  rank: number;
  upvotes?: number | null;
  githubStars?: number | null;
  citedByCount?: number | null;
  highlight?: string | null;
}

interface PaperCardProps {
  paper: Paper;
  selected: boolean;
  flags?: PaperFlags;
  trending?: PaperCardTrendingMeta;
  onSelect: (paper: Paper) => void;
}

export default function PaperCard({
  paper,
  selected,
  flags,
  trending,
  onSelect,
}: PaperCardProps) {
  const { locale, t } = useI18n();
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
          {trending && (
            <span className="mr-1.5 font-mono text-xs font-medium text-accent">
              #{trending.rank}
            </span>
          )}
          {paper.title}
        </h3>
        {isSaved && (
          <span
            className="shrink-0 text-xs text-accent"
            title={t.savedBadge}
            aria-label={t.savedBadge}
          >
            ★
          </span>
        )}
      </div>
      {trending &&
        (trending.upvotes != null ||
          trending.githubStars != null ||
          trending.citedByCount != null) && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
            {trending.upvotes != null && (
              <span
                className="rounded-full border border-accent/40 px-1.5 py-px font-medium text-accent"
                title={t.trendingUpvotesTitle}
              >
                ▲ {formatCompactCount(trending.upvotes)}
              </span>
            )}
            {trending.githubStars != null && (
              <span
                className="rounded-full border border-border px-1.5 py-px text-fg-dim"
                title={t.trendingStarsTitle}
              >
                ★ {formatCompactCount(trending.githubStars)}
              </span>
            )}
            {trending.citedByCount != null && (
              <span
                className="rounded-full border border-border px-1.5 py-px text-fg-dim"
                title={t.trendingCitationsTitle}
              >
                ❞ {formatCompactCount(trending.citedByCount)}
              </span>
            )}
          </div>
        )}
      <p className="m-0 text-xs text-fg-dim">
        {paper.authors.length > 0 && (
          <>
            {paper.authors.slice(0, 3).join(', ')}
            {paper.authors.length > 3 && t.etAl}
            {' · '}
          </>
        )}
        <span title={paper.published.slice(0, 10)}>
          {formatRelativeDate(paper.published, Date.now(), locale)}
        </span>
        {' · '}
        {t.sourceDisplayName(paper.source)}
        {isRead && ` · ${t.readBadge}`}
      </p>
      <p className="mt-1.5 line-clamp-2 text-[12.5px] leading-relaxed text-fg-dim">
        {trending?.highlight || paper.abstract_text}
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
