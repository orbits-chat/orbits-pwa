import { describe, expect, it } from 'vitest'
import de from './de.json'
import { pickLocale, translate } from './index'
import ja from './ja.json'
import ko from './ko.json'

// Every source text in t('…') and msg('…') across src/ (backend docs/i18n.md: English is the key).
const files = import.meta.glob(['../**/*.ts', '../**/*.tsx', '!../gen/**', '!../**/*.test.ts'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>
function sources(): Set<string> {
  const out = new Set<string>()
  for (const code of Object.values(files)) {
    for (const m of code.matchAll(/\b(?:t|msg)\(\s*'((?:[^'\\]|\\.)*)'/g)) out.add(m[1].replace(/\\'/g, "'"))
  }
  return out
}

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort()

describe('i18n', () => {
  const texts = sources()
  for (const [lang, cat] of Object.entries({ ko, ja, de } as Record<string, Record<string, string>>)) {
    it(`${lang}: every text translated, nothing unused, placeholders kept`, () => {
      expect([...texts].filter(s => !(s in cat))).toEqual([])
      expect(Object.keys(cat).filter(k => !texts.has(k))).toEqual([])
      expect(Object.entries(cat).filter(([k, v]) => placeholders(k).join() !== placeholders(v).join()).map(([k]) => k)).toEqual([])
    })
  }

  it('fills placeholders and falls back to English', () => {
    expect(translate('ko', '{name} joined', { name: '밥' })).toBe('밥 님이 참여했습니다')
    expect(translate('de', 'not in any catalog')).toBe('not in any catalog')
    expect(pickLocale(['fr-FR', 'ja-JP'])).toBe('ja')
    expect(pickLocale(['fr'])).toBe('en')
  })
})
