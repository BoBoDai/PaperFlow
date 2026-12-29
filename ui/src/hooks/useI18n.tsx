import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

import {
  loadLocale,
  loadTranslationLanguage,
  messages,
  saveLocale,
  saveTranslationLanguage,
  type Locale,
  type Messages,
} from '../lib/i18n';
import type { TranslationLanguage } from '../types';

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  translationLanguage: TranslationLanguage;
  setTranslationLanguage: (language: TranslationLanguage) => void;
  t: Messages;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'zh',
  setLocale: () => {},
  toggleLocale: () => {},
  translationLanguage: 'zh-CN',
  setTranslationLanguage: () => {},
  t: messages.zh,
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => loadLocale());
  const [translationLanguage, setTranslationLanguageState] =
    useState<TranslationLanguage>(() => loadTranslationLanguage());

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    saveLocale(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((current) => {
      const next: Locale = current === 'zh' ? 'en' : 'zh';
      saveLocale(next);
      return next;
    });
  }, []);

  const setTranslationLanguage = useCallback((next: TranslationLanguage) => {
    setTranslationLanguageState(next);
    saveTranslationLanguage(next);
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }, [locale]);

  const value = useMemo(
    () => ({
      locale,
      setLocale,
      toggleLocale,
      translationLanguage,
      setTranslationLanguage,
      t: messages[locale],
    }),
    [
      locale,
      setLocale,
      toggleLocale,
      translationLanguage,
      setTranslationLanguage,
    ],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
