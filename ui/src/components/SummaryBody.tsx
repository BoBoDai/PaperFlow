import type { Summary } from '../types';

interface SummaryBodyProps {
  summary: Summary;
}

export default function SummaryBody({ summary }: SummaryBodyProps) {
  return (
    <>
      <p className="mb-2.5 whitespace-pre-wrap">{summary.short}</p>
      <p className="mb-2.5 whitespace-pre-wrap">{summary.detailed}</p>
      <ul className="m-0 pl-5">
        {summary.key_points.map((point, index) => (
          <li key={index} className="mb-1">
            {point}
          </li>
        ))}
      </ul>
      <p className="m-0 text-xs text-fg-dim">
        模型 {summary.model} · prompt {summary.prompt_version}
      </p>
    </>
  );
}
