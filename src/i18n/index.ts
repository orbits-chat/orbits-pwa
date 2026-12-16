// UI languages (backend docs/i18n.md): English is the source text and the key; <locale>.json maps it, anything
// missing stays English. Placeholders are {name}. i18n.test.ts checks every catalog against the source.
import { useSyncExternalStore } from 'react'
import de from './de.json'
import ja from './ja.json'
import ko from './ko.json'

export const LOCALES = ['en', 'ko', 'ja', 'de'] as const
export type Locale = (typeof LOCALES)[number]
const catalogs: Record<Locale, Record<string, string>> = { en: {}, ko, ja, de }

/** The first supported language of a list (BCP 47 tags, e.g. navigator.languages), else English. */
export function pickLocale(tags: readonly string[]): Locale {
  for (const tag of tags) {
    const base = tag.toLowerCase().split('-')[0]
    if ((LOCALES as readonly string[]).includes(base)) return base as Locale
  }
  return 'en'
}

export function translate(locale: Locale, text: string, params?: Record<string, string | number | bigint>): string {
  const s = catalogs[locale][text] ?? text
  return params ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m)) : s
}

let current: Locale = pickLocale(typeof navigator === 'undefined' ? [] : navigator.languages ?? [navigator.language])
const listeners = new Set<() => void>()

export function setLocale(l: Locale) {
  if (l === current) return
  current = l
  if (typeof document !== 'undefined') document.documentElement.lang = l
  listeners.forEach(f => f())
}

export const locale = () => current

/** Translates in the current UI language. */
export const t = (text: string, params?: Record<string, string | number | bigint>) => translate(current, text, params)

/** Re-renders when the language changes. */
export function useLocale(): Locale {
  return useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l) }, () => current)
}

/** Marks a source text for the catalogs where it is translated later with t(variable). */
export const msg = (text: string) => text
