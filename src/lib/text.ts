import type { Mention } from '../gen/orbits/v1/timeline_pb'

/** Random uint64 for client_msg_id (CG 8). */
export function randomU64(): bigint {
  return crypto.getRandomValues(new BigUint64Array(1))[0]
}

export type Segment = { text: string } | { text: string; mention: Mention }

const enc = new TextEncoder()
const dec = new TextDecoder()

/**
 * Splits text at mention ranges. Mention offsets are UTF-8 byte ranges (CG 7); JS strings are UTF-16,
 * so the split works on the encoded bytes. Overlapping or out-of-range mentions are ignored.
 */
export function splitMentions(text: string, mentions: Mention[]): Segment[] {
  if (mentions.length === 0) return [{ text }]
  const bytes = enc.encode(text)
  const sorted = [...mentions].sort((a, b) => a.offset - b.offset)
  const out: Segment[] = []
  let pos = 0
  for (const m of sorted) {
    const end = m.offset + m.length
    if (m.offset < pos || end > bytes.length || m.length === 0) continue
    if (m.offset > pos) out.push({ text: dec.decode(bytes.subarray(pos, m.offset)) })
    out.push({ text: dec.decode(bytes.subarray(m.offset, end)), mention: m })
    pos = end
  }
  if (pos < bytes.length) out.push({ text: dec.decode(bytes.subarray(pos)) })
  return out
}

/** A mention picked in the composer: the label inserted into the text and what it points at. */
export interface Pick { label: string; target: { case: 'userId' | 'channelId'; value: bigint } | { case: 'channel' | 'here'; value: true } }

/** Ignore fragments inside URLs and never treat ## as a channel mention. */
export function mentionQuery(text: string, caret: number) {
  const m = /(^|\s)([@#])([^\s@#]{0,32})$/.exec(text.slice(0, caret))
  return m ? { start: caret - m[3].length - 1, prefix: m[2], query: m[3] } : null
}

/**
 * Turns picked mentions into UTF-8 byte ranges (CG 7). Each pick claims the next occurrence of its label after the
 * previous one; picks whose label the user deleted are dropped.
 */
export function buildMentions(text: string, picks: Pick[]): { target: Pick['target']; offset: number; length: number }[] {
  const found: { at: number; p: Pick }[] = []
  const used = new Set<number>()
  for (const p of picks) {
    let from = 0
    for (;;) {
      const at = text.indexOf(p.label, from)
      if (at < 0) break
      if (!used.has(at)) { used.add(at); found.push({ at, p }); break }
      from = at + 1
    }
  }
  return found
    .sort((a, b) => a.at - b.at)
    .map(({ at, p }) => ({ target: p.target, offset: enc.encode(text.slice(0, at)).length, length: enc.encode(p.label).length }))
}

/** Only http(s) and mailto links are clickable (CG 7, 16). */
export function safeHref(url: string): string | null {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:' ? u.href : null
  } catch {
    return null
  }
}

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'bold'; v: Inline[] }
  | { t: 'italic'; v: Inline[] }
  | { t: 'link'; v: string; href: string }

export type Block = { t: 'para'; v: Inline[] } | { t: 'pre'; v: string }

// Bare domains link only on well-known TLDs, so file names (`notes.txt`, `install.sh`) and words stay text.
const TLDS = 'com|net|org|edu|gov|io|dev|app|ai|co|me|kr|jp|de|uk|us|fr|cn|tw|hk|sg|eu|ca|au|tv|fm|gg|xyz|info|biz|page|site|blog|news|tech|cloud|online|store|shop|link|ly|be|ch|nl|es|se|fi|pl|ru|br|vn|th|ph|nz'
const BARE = `(?<![\\w@./:-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${TLDS})(?::\\d{1,5})?(?:[/?#][^\\s<>]*[^\\s<>.,;:!?)\\]'"])?)(?![\\w-])`
const INLINE = new RegExp(String.raw`(\`[^\`\n]+\`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*|_[^_\n]+_)|((?:https?:\/\/|mailto:)[^\s<>]+[^\s<>.,;:!?)\]'"])|` + BARE, 'i')

/** Lightweight markdown (CG 7): code blocks, inline code, bold, italics, autolinks. Produces data, never HTML. */
export function parseInline(s: string): Inline[] {
  const out: Inline[] = []
  while (s) {
    const m = INLINE.exec(s)
    if (!m) { out.push({ t: 'text', v: s }); break }
    if (m.index > 0) out.push({ t: 'text', v: s.slice(0, m.index) })
    const tok = m[0]
    if (m[1]) out.push({ t: 'code', v: tok.slice(1, -1) })
    else if (m[2]) out.push({ t: 'bold', v: parseInline(tok.slice(2, -2)) })
    else if (m[3]) out.push({ t: 'italic', v: parseInline(tok.slice(1, -1)) })
    else {
      const href = safeHref(m[5] ? `https://${tok}` : tok)
      out.push(href ? { t: 'link', v: tok, href } : { t: 'text', v: tok })
    }
    s = s.slice(m.index + tok.length)
  }
  return out
}

export function firstPreviewUrl(text: string): string | undefined {
  function fromInline(nodes: Inline[]): string | undefined {
    for (const node of nodes) {
      if (node.t === 'bold' || node.t === 'italic') {
        const url = fromInline(node.v)
        if (url) return url
      } else if (node.t === 'link' && /^https?:\/\//.test(node.href)) {
        const url = new URL(node.href)
        if (!url.username && !url.password) return url.href
      }
    }
  }
  for (const block of parseBlocks(text)) {
    const url = block.t === 'para' ? fromInline(block.v) : undefined
    if (url) return url
  }
}

export function parseBlocks(s: string): Block[] {
  const out: Block[] = []
  const parts = s.split(/```/)
  parts.forEach((p, i) => {
    // odd parts are inside a fence; an unclosed fence (last odd part) stays text
    if (i % 2 === 1 && i < parts.length - 1) out.push({ t: 'pre', v: p.replace(/^[^\n]*\n/, m => (m.trim().includes(' ') ? m : '')) })
    else if (p) out.push({ t: 'para', v: parseInline(i % 2 === 1 ? '```' + p : p) })
  })
  return out
}
