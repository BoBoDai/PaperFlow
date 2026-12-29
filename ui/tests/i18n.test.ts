import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  LOCALE_KEY,
  TRANSLATION_LANGUAGES,
  TRANSLATION_LANG_KEY,
  detectSystemLocale,
  detectSystemTranslationLanguage,
  formatHealthMessage,
  loadLocale,
  loadTranslationLanguage,
  messages,
  saveLocale,
  saveTranslationLanguage,
} from '../src/lib/i18n.ts';
import { formatRelativeDate } from '../src/lib/papers.ts';

const HAN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

describe('i18n dictionaries and negative guards', () => {
  it('keeps identical key sets across zh and en with non-empty values', () => {
    const zhKeys = Object.keys(messages.zh).sort();
    const enKeys = Object.keys(messages.en).sort();
    assert.deepEqual(enKeys, zhKeys);

    for (const key of zhKeys) {
      const zhVal = messages.zh[key as keyof typeof messages.zh];
      const enVal = messages.en[key as keyof typeof messages.en];
      assert.equal(typeof enVal, typeof zhVal, `type mismatch on key ${key}`);
      if (typeof zhVal === 'string' && typeof enVal === 'string') {
        assert.ok(zhVal.trim().length > 0, `empty zh value for ${key}`);
        assert.ok(enVal.trim().length > 0, `empty en value for ${key}`);
      }
    }
  });

  it('guarantees zero untranslated Chinese characters in English UI messages', () => {
    const en = messages.en;
    for (const [key, value] of Object.entries(en)) {
      if (key === 'switchLanguageTooltip' || key === 'languageZhOption') {
        // Intentional Chinese endonym for switching back to Chinese.
        continue;
      }
      if (typeof value === 'string') {
        assert.equal(
          HAN_RE.test(value),
          false,
          `unexpected CJK in en.${key}: ${value}`,
        );
      }
    }

    // Exercise dynamic English formatters including error/recovery branches.
    const dynamicOutputs = [
      en.removeInterestAria('llm'),
      en.maxInterestsHint(8),
      en.libraryFilterLabel('all'),
      en.libraryFilterLabel('saved'),
      en.libraryFilterLabel('read'),
      en.feedSubtitle(2, 'arxiv', '10:00'),
      en.sourceDisplayName('arxiv'),
      en.sourceDisplayName('openalex'),
      en.sourceDisplayName('local'),
      en.sourceLabel('arXiv'),
      en.summaryMeta('gpt-4o-mini', 'v1'),
      en.pageProgress(2, 10),
      en.pdfSearchMatches(1, 3, 7),
      en.scopePageIndicator(4),
      en.modelLabel('sonnet'),
      en.contextTruncatedNotice(40000),
      en.selectionCount(120),
      en.extractingFullText(3, 12),
      en.personaMeta('rigor').label,
      en.personaMeta('repro').subtitle,
      en.personaMeta('insight').label,
      en.stanceLabel('support'),
      en.stanceLabel('borderline'),
      en.stanceLabel('oppose'),
      en.verdictLabel({ kind: 'consensus', stance: 'support' }),
      en.verdictLabel({ kind: 'majority', stance: 'oppose' }),
      en.verdictLabel({ kind: 'split' }),
      en.verdictLabel({ kind: 'incomplete' }),
      en.verifyClaimPrompt('claim'),
      en.reviewReportTitle('Paper'),
      en.reviewReportFailed('timeout'),
      en.reviewReportStanceLine('Support', 80),
      en.providerPresetName('claude_cli', 'fallback'),
      en.providerPresetName('gemini_cli', 'fallback'),
      en.fetchedModelsCount(5),
      en.connectionOk(120, 'sonnet'),
      en.followPreset('On'),
      en.thinkingModeValue('default'),
      en.thinkingModeValue('disabled'),
      en.thinkingModeValue('adaptive'),
      en.themeModeLabel('system'),
      en.themeModeLabel('light'),
      en.themeModeLabel('dark'),
      en.themeModeLabel('paper'),
      en.switchThemeTooltip(en.themeModeLabel('paper')),
      en.lastReadPage(7),
      en.mdPreviewStats(1280, 42),
      en.mdPageLabel(4),
      en.notesCount(1),
      en.notesCount(3),
      en.notesAttachPage(5),
      en.notesJumpToPage(5),
      en.notesJumpToPageTitle(5),
      en.trendingPeriodLabel('day'),
      en.trendingPeriodLabel('week'),
      en.trendingPeriodLabel('month'),
      en.trendingSourceLabel('hugging_face'),
      en.trendingSourceLabel('open_alex'),
      en.trendingSubtitle(20, '2026-W52'),
      en.citationsSummaryMeta(128, 34),
      en.citingPapersTab(15),
      en.referencedPapersTab(12),
      en.translateAllProgress(3, 12),
      en.translatedPagesBadge(12, 12),
      en.translatingPageNotice(4),
      en.pdfPageBadge(4),
      en.translateEngineProviderOption('MiniMax'),
      ...TRANSLATION_LANGUAGES.map((lang) => en.translationLanguageName(lang)),
      formatHealthMessage('paperflow 0.1.0 就绪', 'en'),
    ];

    for (const rendered of dynamicOutputs) {
      assert.equal(
        HAN_RE.test(rendered),
        false,
        `unexpected CJK in rendered English string: ${rendered}`,
      );
    }
  });

  it('keeps zero hardcoded Chinese UI copy in React component files', () => {
    const componentsDir = join(import.meta.dirname, '..', 'src', 'components');
    const files = [
      join(import.meta.dirname, '..', 'src', 'App.tsx'),
      ...readdirSync(componentsDir)
        .filter((name) => name.endsWith('.tsx'))
        .map((name) => join(componentsDir, name)),
    ];

    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      const match = source.match(HAN_RE);
      assert.equal(
        match,
        null,
        `hardcoded Chinese text found in ${file}: ${match?.[0] ?? ''}`,
      );
    }
  });

  it('persists locale safely, detects system locale, and localizes relative dates', () => {
    assert.equal(detectSystemLocale('zh-CN'), 'zh');
    assert.equal(detectSystemLocale('zh-Hans-TW'), 'zh');
    assert.equal(detectSystemLocale('en-US'), 'en');
    assert.equal(detectSystemLocale('ja-JP'), 'en');
    assert.equal(detectSystemLocale(undefined), 'zh');

    assert.equal(detectSystemTranslationLanguage('zh-CN'), 'zh-CN');
    assert.equal(detectSystemTranslationLanguage('zh-TW'), 'zh-TW');
    assert.equal(detectSystemTranslationLanguage('zh-Hant-HK'), 'zh-TW');
    assert.equal(detectSystemTranslationLanguage('ja-JP'), 'ja');
    assert.equal(detectSystemTranslationLanguage('ko-KR'), 'ko');
    assert.equal(detectSystemTranslationLanguage('de-DE'), 'de');
    assert.equal(detectSystemTranslationLanguage('fr-FR'), 'fr');
    assert.equal(detectSystemTranslationLanguage('es-ES'), 'es');
    assert.equal(detectSystemTranslationLanguage('en-US'), 'en');
    assert.equal(detectSystemTranslationLanguage('pt-BR'), 'en');
    assert.equal(detectSystemTranslationLanguage(undefined), 'zh-CN');

    const store = new Map<string, string>();
    const originalStorage = globalThis.localStorage;
    const originalNavDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'navigator',
    );
    const setNavLang = (language: string) => {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { language },
      });
    };

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    });

    try {
      setNavLang('en-US');
      assert.equal(loadLocale(), 'en');
      setNavLang('zh-CN');
      assert.equal(loadLocale(), 'zh');

      saveLocale('en');
      assert.equal(store.get(LOCALE_KEY), 'en');
      assert.equal(loadLocale(), 'en');

      store.set(LOCALE_KEY, 'fr');
      assert.equal(loadLocale(), 'zh');

      setNavLang('ja-JP');
      assert.equal(loadTranslationLanguage(), 'ja');
      saveTranslationLanguage('de');
      assert.equal(store.get(TRANSLATION_LANG_KEY), 'de');
      assert.equal(loadTranslationLanguage(), 'de');
      store.set(TRANSLATION_LANG_KEY, 'invalid');
      assert.equal(loadTranslationLanguage(), 'ja');
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalStorage,
      });
      if (originalNavDesc) {
        Object.defineProperty(globalThis, 'navigator', originalNavDesc);
      }
    }

    const now = Date.parse('2026-04-10T12:00:00Z');
    assert.equal(formatRelativeDate('2026-04-10T01:00:00Z', now, 'en'), 'Today');
    assert.equal(
      formatRelativeDate('2026-04-09T01:00:00Z', now, 'en'),
      'Yesterday',
    );
    assert.equal(
      formatRelativeDate('2026-04-05T01:00:00Z', now, 'en'),
      '5d ago',
    );
    assert.equal(
      formatHealthMessage('paperflow 0.1.0 就绪', 'en'),
      'PaperFlow 0.1.0 ready',
    );
    assert.equal(
      formatHealthMessage('paperflow 0.1.0 就绪', 'zh'),
      'paperflow 0.1.0 就绪',
    );
  });
});
