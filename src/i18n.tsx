import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ProjectGroup } from "./types";

export type Lang = "ko" | "en";

const STORAGE_KEY = "bridge.lang";

function detectInitialLang(): Lang {
  try {
    const params = new URLSearchParams(window.location.search);
    const q = params.get("lang")?.toLowerCase();
    if (q === "en" || q === "ko") return q;
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "ko") return saved;
    const nav = (window.navigator?.language || "").toLowerCase();
    if (nav.startsWith("ko")) return "ko";
    return "en";
  } catch {
    return "en";
  }
}

let activeLang: Lang = detectInitialLang();

export function getCurrentLang(): Lang {
  return activeLang;
}

export function tr(ko: string, en: string, lang: Lang = activeLang): string {
  return lang === "en" ? en : ko;
}

const GROUP_EN_MAP: Record<ProjectGroup, string> = {
  Main: "Main",
  회사: "Work",
  개발: "Dev",
  학교: "School",
  생활: "Personal",
};

export function formatGroupLabel(group: ProjectGroup, lang: Lang = activeLang): string {
  return lang === "en" ? GROUP_EN_MAP[group] || group : group;
}

interface I18nContextValue {
  lang: Lang;
  setLang: (next: Lang) => void;
  toggleLang: () => void;
  t: (ko: string, en: string) => string;
  groupLabel: (group: ProjectGroup) => string;
}

const I18nContext = createContext<I18nContextValue>({
  lang: "en",
  setLang: () => {},
  toggleLang: () => {},
  t: (ko, en) => tr(ko, en),
  groupLabel: (g) => formatGroupLabel(g),
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => detectInitialLang());

  const setLang = useCallback((next: Lang) => {
    activeLang = next;
    setLangState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
      document.documentElement.lang = next;
    } catch {
      // ignore storage failure
    }
  }, []);

  useEffect(() => {
    activeLang = lang;
    try {
      document.documentElement.lang = lang;
    } catch {
      // ignore
    }
  }, [lang]);

  const toggleLang = useCallback(() => {
    setLang(lang === "ko" ? "en" : "ko");
  }, [lang, setLang]);

  const t = useCallback((ko: string, en: string) => (lang === "en" ? en : ko), [lang]);
  const groupLabel = useCallback((group: ProjectGroup) => formatGroupLabel(group, lang), [lang]);

  const value = useMemo(
    () => ({ lang, setLang, toggleLang, t, groupLabel }),
    [lang, setLang, toggleLang, t, groupLabel]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
