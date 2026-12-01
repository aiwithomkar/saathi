import { createContext, useContext, useState } from 'react';
import { hindi } from './hindi';

type Language = 'en' | 'hi';
const preference = 'saathi-worker-language';
const WorkerLanguage = createContext({ language: 'en' as Language, choose: (_: Language) => {}, t: (text: string) => text });

export function WorkerLanguageProvider({ children }: { children: React.ReactNode }) {
  const [language, setLanguage] = useState<Language>(() => {
    try { return localStorage.getItem(preference) === 'en' ? 'en' : 'hi'; }
    catch { return 'hi'; }
  });
  const choose = (next: Language) => {
    setLanguage(next);
    try { localStorage.setItem(preference, next); } catch { /* The choice still applies to this visit. */ }
  };
  const t = (text: string) => language === 'hi' && Object.hasOwn(hindi, text) ? hindi[text] : text;
  return <WorkerLanguage.Provider value={{ language, choose, t }}>{children}</WorkerLanguage.Provider>;
}

export const useWorkerLanguage = () => useContext(WorkerLanguage);
