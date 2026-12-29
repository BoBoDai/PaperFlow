import type { Messages } from './i18n';
import { formatBibtex, paperPrimaryUrl } from './papers.ts';
import type { Paper, PaperNote, ReviewResult, Summary } from '../types';

export interface MarkdownExportSections {
  frontmatter: boolean;
  abstract: boolean;
  summary: boolean;
  review: boolean;
  notes: boolean;
  bibtex: boolean;
}

export const DEFAULT_EXPORT_SECTIONS: MarkdownExportSections = {
  frontmatter: true,
  abstract: true,
  summary: true,
  review: true,
  notes: true,
  bibtex: true,
};

export interface ReadingNoteExportInput {
  paper: Paper;
  summary: Summary | null;
  review: ReviewResult | null;
  notes: PaperNote[];
  t: Messages;
  sections?: Partial<MarkdownExportSections>;
}

/** Escape a scalar string for safe single-line YAML frontmatter output. */
export function yamlString(value: string): string {
  const cleaned = value.replace(/\r?\n+/g, ' ').trim();
  const escaped = cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function formatBlockquote(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
}

/**
 * Format a complete Obsidian/Notion-ready Markdown reading note for a paper.
 */
export function formatReadingNoteMarkdown({
  paper,
  summary,
  review,
  notes,
  t,
  sections: sectionOverrides,
}: ReadingNoteExportInput): string {
  const include: MarkdownExportSections = {
    ...DEFAULT_EXPORT_SECTIONS,
    ...sectionOverrides,
  };
  const primaryUrl = paperPrimaryUrl(paper);
  const frontmatter: string[] = [
    '---',
    `title: ${yamlString(paper.title)}`,
    `id: ${yamlString(paper.id)}`,
    `source: ${yamlString(paper.source)}`,
    `published: ${yamlString(paper.published.slice(0, 10))}`,
  ];

  if (paper.authors.length > 0) {
    frontmatter.push('authors:');
    for (const author of paper.authors) {
      frontmatter.push(`  - ${yamlString(author)}`);
    }
  }
  if (paper.venue) {
    frontmatter.push(`venue: ${yamlString(paper.venue)}`);
  }
  if (primaryUrl) {
    frontmatter.push(`url: ${yamlString(primaryUrl)}`);
  }
  if (paper.categories.length > 0) {
    frontmatter.push('tags:');
    for (const category of paper.categories) {
      frontmatter.push(`  - ${yamlString(category)}`);
    }
  }
  frontmatter.push('---');

  const sections: string[] = [];
  if (include.frontmatter) {
    sections.push(frontmatter.join('\n'));
  }
  sections.push(`# ${paper.title}`);

  const metaParts: string[] = [];
  if (paper.authors.length > 0) metaParts.push(paper.authors.join(', '));
  if (paper.venue) metaParts.push(paper.venue);
  if (paper.published) metaParts.push(paper.published.slice(0, 10));
  if (metaParts.length > 0) {
    sections.push(metaParts.join(' · '));
  }

  if (include.abstract && paper.abstract_text.trim()) {
    sections.push(`## ${t.abstractHeading}\n\n${paper.abstract_text.trim()}`);
  }

  if (include.summary && summary) {
    const summaryLines: string[] = [
      `## ${t.mdSummaryHeading}`,
      '',
      summary.short.trim(),
    ];
    if (summary.detailed.trim()) {
      summaryLines.push(
        '',
        `### ${t.mdDetailedHeading}`,
        '',
        summary.detailed.trim(),
      );
    }
    if (summary.key_points.length > 0) {
      summaryLines.push('', `### ${t.mdKeyPointsHeading}`, '');
      for (const point of summary.key_points) {
        summaryLines.push(`- ${point}`);
      }
    }
    sections.push(summaryLines.join('\n'));
  }

  if (include.review && review) {
    const scopeLabel =
      review.context === 'full_text'
        ? t.reviewScopeFull
        : t.reviewScopeAbstract;
    const reviewLines: string[] = [
      `## ${t.mdReviewHeading}`,
      '',
      `- **${t.reviewReportVerdict}**: ${t.verdictLabel(review.verdict)}`,
      `- **${t.reviewReportScope}**: ${scopeLabel}`,
    ];
    if (review.model) {
      reviewLines.push(`- **${t.reviewReportModel}**: ${review.model}`);
    }
    for (const outcome of review.outcomes) {
      if (outcome.status === 'failed') {
        const meta = t.personaMeta(outcome.persona);
        reviewLines.push(
          '',
          `### ${meta.label} (${t.failedBadge})`,
          '',
          t.reviewReportFailed(outcome.message),
        );
        continue;
      }
      const item = outcome.review;
      const meta = t.personaMeta(item.persona);
      reviewLines.push(
        '',
        `### ${meta.label}`,
        '',
        t.reviewReportStanceLine(t.stanceLabel(item.stance), item.confidence),
        `- **${t.reviewReportSummary}**: ${item.summary}`,
      );
      if (item.riskiest_claim) {
        reviewLines.push(`- **${t.riskiestClaim}**: ${item.riskiest_claim}`);
      }
      if (item.concerns.length > 0) {
        reviewLines.push(`- **${t.concernsHeading}**:`);
        for (const concern of item.concerns) {
          reviewLines.push(`  - ${concern}`);
        }
      }
      if (item.strengths.length > 0) {
        reviewLines.push(`- **${t.strengthsHeading}**:`);
        for (const strength of item.strengths) {
          reviewLines.push(`  - ${strength}`);
        }
      }
      if (item.would_change_mind) {
        reviewLines.push(
          `- **${t.wouldChangeMindLabel}**${item.would_change_mind}`,
        );
      }
    }
    sections.push(reviewLines.join('\n'));
  }

  if (include.notes && notes.length > 0) {
    const noteBlocks: string[] = [`## ${t.mdNotesHeading}`];
    // Order chronologically so exported reading notes follow reading progression.
    const ordered = [...notes].reverse();
    for (const item of ordered) {
      const headerParts: string[] = [];
      if (item.page != null && item.page > 0) {
        headerParts.push(t.mdPageLabel(item.page));
      }
      if (item.created_at) {
        headerParts.push(item.created_at.slice(0, 10));
      }
      const parts: string[] = [];
      if (headerParts.length > 0) {
        parts.push(`### ${headerParts.join(' · ')}`);
      }
      if (item.quote.trim()) {
        parts.push(formatBlockquote(item.quote));
      }
      if (item.note.trim()) {
        parts.push(item.note.trim());
      }
      if (parts.length > 0) {
        noteBlocks.push(parts.join('\n\n'));
      }
    }
    sections.push(noteBlocks.join('\n\n'));
  }

  if (include.bibtex) {
    sections.push(
      `## ${t.mdBibtexHeading}\n\n\`\`\`bibtex\n${formatBibtex(paper)}\n\`\`\``,
    );
  }

  return `${sections.join('\n\n')}\n`;
}

/** Build a filesystem-safe `.md` filename derived from a paper's title or ID. */
export function suggestedMarkdownFilename(paper: Paper): string {
  const raw = (paper.title || paper.id || 'paper-note')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = raw
    .slice(0, 72)
    .replace(/[. ]+$/g, '')
    .trim();
  return `${base || 'paper-note'}.md`;
}

/** Trigger a client-side file download for plain-text/Markdown exports. */
export function downloadTextFile(filename: string, content: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return false;
  }
  try {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}
