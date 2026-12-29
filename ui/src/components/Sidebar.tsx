import { useRef, type ChangeEvent } from 'react';

import type { AppView } from '../hooks/useFeed';
import { useI18n } from '../hooks/useI18n';
import { MAX_INTERESTS } from '../lib/papers';

interface SidebarProps {
  view: AppView;
  onSelectView: (view: AppView) => void;
  interests: string[];
  interestDraft: string;
  onInterestDraftChange: (value: string) => void;
  selectedInterest: string | null;
  onSelectInterest: (interest: string | null) => void;
  onAddInterest: () => void;
  onRemoveInterest: (interest: string) => void;
  onLocalPdfChange: (event: ChangeEvent<HTMLInputElement>) => void;
  localPdfError: string | null;
  onOpenSettings: () => void;
}

export default function Sidebar({
  view,
  onSelectView,
  interests,
  interestDraft,
  onInterestDraftChange,
  selectedInterest,
  onSelectInterest,
  onAddInterest,
  onRemoveInterest,
  onLocalPdfChange,
  localPdfError,
  onOpenSettings,
}: SidebarProps) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  return (
    <aside className="flex w-50 flex-none flex-col gap-3 overflow-y-auto border-r border-border bg-bg-raised px-2.5 py-3 max-[960px]:w-44">
      <nav className="flex shrink-0 flex-col gap-0.5">
        {(
          [
            ['feed', '▤', t.navFeed],
            ['trending', '▲', t.navTrending],
            ['search', '⌕', t.navSearch],
            ['library', '★', t.navLibrary],
          ] as const
        ).map(([id, icon, label]) => (
          <button
            key={id}
            className={`flex w-full items-center gap-2 overflow-hidden rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors ${
              view === id
                ? 'border-accent bg-bg-hover font-medium text-fg'
                : 'border-transparent text-fg-dim hover:bg-bg-hover hover:text-fg'
            }`}
            onClick={() => onSelectView(id)}
          >
            <span className="w-4 text-center opacity-80">{icon}</span>
            {label}
          </button>
        ))}
      </nav>

      <div className="flex shrink-0 flex-col gap-0.5">
        <div className="px-2.5 pb-1.5 pt-1 text-[11px] uppercase tracking-[0.6px] text-fg-dim">
          {t.interestsHeading}
        </div>
        <button
          className={`flex w-full items-center gap-2 overflow-hidden rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors ${
            view === 'feed' && selectedInterest === null
              ? 'border-accent bg-bg-hover font-medium text-fg'
              : 'border-transparent text-fg-dim hover:bg-bg-hover hover:text-fg'
          }`}
          onClick={() => {
            onSelectView('feed');
            onSelectInterest(null);
          }}
        >
          <span className="w-4 text-center opacity-80">✦</span>
          {t.allInterests}
          <span className="ml-auto text-[11px] text-fg-dim">
            {interests.length}
          </span>
        </button>

        {interests.map((interest) => (
          <div key={interest} className="group flex items-center gap-0.5">
            <button
              className={`min-w-0 flex-1 truncate rounded-lg border px-2.5 py-2 text-left text-[12.5px] ${
                view === 'feed' && selectedInterest === interest
                  ? 'border-transparent bg-bg-hover text-accent'
                  : 'border-transparent text-fg-dim hover:bg-bg-hover hover:text-fg'
              }`}
              onClick={() => {
                onSelectView('feed');
                onSelectInterest(interest);
              }}
              title={interest}
            >
              {interest}
            </button>
            <button
              className="h-[22px] w-[22px] flex-none rounded-md text-[13px] text-fg-dim opacity-0 transition-opacity hover:bg-[rgba(255,122,122,0.12)] hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
              onClick={() => onRemoveInterest(interest)}
              aria-label={t.removeInterestAria(interest)}
            >
              ×
            </button>
          </div>
        ))}

        <form
          className="mt-1.5 flex gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            onAddInterest();
          }}
        >
          <input
            className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2 py-1.5 text-xs text-fg outline-none focus:border-accent"
            value={interestDraft}
            onChange={(e) => onInterestDraftChange(e.target.value)}
            placeholder={t.addInterestPlaceholder}
            spellCheck={false}
            maxLength={80}
          />
          <button
            type="submit"
            className="w-7 flex-none rounded-md border border-border text-fg-dim hover:border-accent hover:text-accent disabled:opacity-40"
            disabled={!interestDraft.trim() || interests.length >= MAX_INTERESTS}
          >
            ＋
          </button>
        </form>
        {interests.length >= MAX_INTERESTS ? (
          <p className="mx-2.5 mt-0.5 text-[11px] text-fg-dim">
            {t.maxInterestsHint(MAX_INTERESTS)}
          </p>
        ) : (
          <p className="mx-2 mt-1 mb-0 text-[10.5px] leading-snug text-fg-dim">
            {t.addInterestHint}
          </p>
        )}
      </div>

      <div className="mt-auto shrink-0 space-y-1 border-t border-border pt-2">
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,application/pdf"
          className="hidden"
          onChange={onLocalPdfChange}
        />
        <button
          className="flex w-full items-center gap-2 overflow-hidden rounded-lg border border-transparent px-2.5 py-2 text-left text-[13px] text-fg-dim hover:bg-bg-hover hover:text-fg"
          onClick={() => fileInputRef.current?.click()}
        >
          <span className="w-4 text-center opacity-80">⇪</span>
          {t.openLocalPdf}
        </button>
        {localPdfError && (
          <p className="mx-2 my-0 text-[11px] text-danger">{localPdfError}</p>
        )}
        <button
          className="flex w-full items-center gap-2 overflow-hidden rounded-lg border border-transparent px-2.5 py-2 text-left text-[13px] text-fg-dim hover:bg-bg-hover hover:text-fg"
          onClick={onOpenSettings}
        >
          <span className="w-4 text-center opacity-80">⚙</span>
          {t.settings}
        </button>
      </div>
    </aside>
  );
}
