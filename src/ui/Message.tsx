import { memo, type ReactNode } from 'react'
import type { Content } from '../gen/orbits/v1/timeline_pb'
import { parseBlocks, parseInline, splitMentions, type Inline } from '../lib/text'

function renderInline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text': return n.v
      case 'code': return <code key={i}>{n.v}</code>
      case 'bold': return <strong key={i}>{renderInline(n.v)}</strong>
      case 'italic': return <em key={i}>{renderInline(n.v)}</em>
      case 'link': return <a key={i} href={n.href} target="_blank" rel="noopener noreferrer nofollow">{n.v}</a>
    }
  })
}

/** Message text as React nodes: lightweight markdown and mentions, never HTML (CG 7). */
export const MessageText = memo(function MessageText({ content, nameOf }: { content: Content; nameOf: (id: bigint) => string }) {
  if (content.mentions.length === 0) {
    return <>{parseBlocks(content.text).map((b, i) => (b.t === 'pre' ? <pre key={i}>{b.v}</pre> : <span key={i}>{renderInline(b.v)}</span>))}</>
  }
  // with mentions, markdown applies inside each text segment; mentions show the user's current name
  return (
    <>
      {splitMentions(content.text, content.mentions).map((s, i) => {
        if (!('mention' in s)) return <span key={i}>{renderInline(parseInline(s.text))}</span>
        const t = s.mention.target
        const label = t.case === 'userId' ? `@${nameOf(t.value)}` : t.case === 'channel' ? '@channel' : t.case === 'here' ? '@here' : s.text
        return <span key={i} className="mention">{label}</span>
      })}
    </>
  )
})
