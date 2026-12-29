import { memo, type ReactNode } from 'react'
import type { Content } from '../gen/orbits/v1/timeline_pb'
import { isSingleEmoji, parseBlocks, parseInline, splitMentions, type Inline } from '../lib/text'
import { Conversation_Kind } from '../gen/orbits/v1/timeline_pb'
import { openMessageLink, selectConversation, useStore } from '../store/client'
import { ProfileTrigger } from './MemberProfile'

function ChannelMention({ id, wsId, label }: { id: bigint; wsId?: string; label: string }) {
  const channel = useStore(s => s.convs.get(String(id)))
  if (channel?.kind !== Conversation_Kind.CHANNEL || String(channel.workspaceId) !== wsId) return <span className="mention">{label}</span>
  return <button className="mention mention-link" onClick={() => void selectConversation(String(id))}>#{channel.name}</button>
}

function renderInline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text': return n.v
      case 'code': return <code key={i}>{n.v}</code>
      case 'bold': return <strong key={i}>{renderInline(n.v)}</strong>
      case 'italic': return <em key={i}>{renderInline(n.v)}</em>
      // ORB-49: a link to a message on this server opens it here instead of a new tab
      case 'link': return <a key={i} href={n.href} target="_blank" rel="noopener noreferrer nofollow"
        onClick={e => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey && openMessageLink(n.href)) e.preventDefault() }}>{n.v}</a>
    }
  })
}

/** Message text as React nodes: lightweight markdown and mentions, never HTML (CG 7). */
export const MessageText = memo(function MessageText({ content, nameOf, wsId, encrypted }: { content: Content; nameOf: (id: bigint) => string; wsId?: string; encrypted?: boolean }) {
  if (content.mentions.length === 0) {
    if (!content.attachments.length && !content.blocks.length && isSingleEmoji(content.text)) {
      return <span className="single-emoji">{content.text.trim()}</span>
    }
    return <>{parseBlocks(content.text).map((b, i) => (b.t === 'pre' ? <pre key={i}>{b.v}</pre> : <span key={i}>{renderInline(b.v)}</span>))}</>
  }
  // with mentions, markdown applies inside each text segment; mentions show the user's current name
  return (
    <>
      {splitMentions(content.text, content.mentions).map((s, i) => {
        if (!('mention' in s)) return <span key={i}>{renderInline(parseInline(s.text))}</span>
        const t = s.mention.target
        if (t.case === 'channelId') return <ChannelMention key={i} id={t.value} wsId={wsId} label={s.text} />
        if (t.case === 'userId' && wsId && t.value) return <ProfileTrigger key={i} wsId={wsId} id={t.value}
          name={`@${nameOf(t.value)}`} encrypted={encrypted} className="mention mention-link" />
        const label = t.case === 'channel' ? '@channel' : t.case === 'here' ? '@here' : s.text
        return <span key={i} className="mention">{label}</span>
      })}
    </>
  )
})
