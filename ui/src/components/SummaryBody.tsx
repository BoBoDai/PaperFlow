import { useI18n } from '../hooks/useI18n';
import type { Summary } from '../types';
import MarkdownText from './MarkdownText';

interface SummaryBodyProps {
  summary: Summary;
}

export default function SummaryBody({ summary }: SummaryBodyProps) {
  const { t } = useI18n();

  return (
    <div className="space-y-2.5">
      <MarkdownText content={summary.short} className="font-medium text-fg" />
      <MarkdownText content={summary.detailed} className="text-fg" />
      {summary.key_points.length > 0 && (
        <ul className="m-0 list-disc space-y-1 pl-5">
          {summary.key_points.map((point, index) => (
            <li key={index}>
              <MarkdownText content={point} inlineOnly />
            </li>
          ))}
        </ul>
      )}
      <p className="m-0 text-xs text-fg-dim">
        {t.summaryMeta(summary.model, summary.prompt_version)}
      </p>
    </div>
  );
}
