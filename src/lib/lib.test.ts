import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { EventSchema, MentionSchema, type Event } from '../gen/orbits/v1/timeline_pb'
import { fold, foldAll, visiblePosts } from './fold'
import { buildMentions, firstPreviewUrl, mentionQuery, parseBlocks, parseInline, safeHref, splitMentions } from './text'

const ev = (seq: number, sender: number, kind: Record<string, unknown>): Event =>
  create(EventSchema, { conversationId: 1n, seq: BigInt(seq), senderId: BigInt(sender), body: { case: 'plain', value: { kind } } } as never)
const msg = (text: string, threadRootSeq = 0n) => ({ case: 'message', value: { content: { text }, threadRootSeq } })
const redacted = (seq: bigint) => create(EventSchema, { seq, body: { case: 'redacted', value: {} } })

describe('fold', () => {
  it('applies edits, deletes and reactions, even when they arrive before the target', () => {
    const events = [
      ev(5, 2, { case: 'reaction', value: { targetSeq: 1n, emoji: '👍' } }),
      ev(3, 1, { case: 'edit', value: { targetSeq: 1n, content: { text: 'v2' } } }),
      ev(4, 1, { case: 'edit', value: { targetSeq: 1n, content: { text: 'v3' } } }),
      ev(1, 1, msg('v1')),
      ev(2, 2, msg('bye')),
      ev(6, 2, { case: 'delete', value: { targetSeq: 2n } }),
      ev(7, 3, { case: 'reaction', value: { targetSeq: 1n, emoji: '👍' } }),
      ev(8, 3, { case: 'reaction', value: { targetSeq: 1n, emoji: '👍', removed: true } }),
      ev(9, 2, { case: 'edit', value: { targetSeq: 1n, content: { text: 'hijack' } } }), // not the sender: ignored
    ]
    const visible = fold(events)
    expect(visible.map(m => m.seq)).toEqual([1n])
    const [a] = visible
    expect(a.content?.text).toBe('v3')
    expect(a.edited).toBe(true)
    expect([...a.reactions.get('👍')!]).toEqual(['2'])
  })

  it('counts thread replies on the root and hides them from the main timeline', () => {
    const out = fold([ev(1, 1, msg('root')), ev(2, 2, msg('r1', 1n)), ev(3, 2, msg('r2', 1n)), ev(4, 1, msg('next'))])
    expect(out.map(m => m.content?.text)).toEqual(['root', 'next'])
    expect(out[0].replyCount).toBe(2)
  })

  it('hides blocked posts and reactions without losing threads or mutating history', () => {
    const history = foldAll([
      ev(1, 1, msg('blocked root')), ev(2, 1, msg('blocked reply', 1n)), ev(3, 2, msg('visible reply', 1n)),
      ev(4, 1, msg('blocked standalone')), ev(5, 2, msg('visible')), ev(6, 1, { case: 'reaction', value: { targetSeq: 5n, emoji: '👍' } }),
    ])
    const shown = visiblePosts(history, new Map([[1n, true]]))
    expect(shown.top.map(m => m.seq)).toEqual([1n, 5n])
    expect(shown.top[0].replyCount).toBe(1)
    expect(shown.threads.get('1')?.map(m => m.seq)).toEqual([3n])
    expect(shown.top[1].reactions.size).toBe(0)
    expect(history.top[2].reactions.size).toBe(1)
  })

  it('keeps membership but shows a redacted message only when it anchors a visible thread', () => {
    const events = [
      create(EventSchema, { seq: 1n, body: { case: 'membership', value: { change: 1, userId: 7n, actorId: 7n } } }),
      redacted(2n), redacted(3n), ev(4, 2, msg('reply', 3n)),
    ]
    const out = fold(events)
    expect(out.map(m => m.seq)).toEqual([1n, 3n])
    expect(out[0].system?.userId).toBe(7n)
    expect(out[1]).toMatchObject({ deleted: true, replyCount: 1 })
    const deletedReply = ev(5, 2, { case: 'delete', value: { targetSeq: 4n } })
    expect(fold([...events, deletedReply]).map(m => m.seq)).toEqual([1n])
  })
})

describe('moderation', () => {
  const marker = (seq: bigint, targetSeq = 0n, threadRootSeq = 0n) => create(EventSchema, {
    seq, body: { case: 'redacted', value: { moderationReason: 'Spam', targetSeq, threadRootSeq } },
  })

  it('ignores a peer delete but keeps one moderator placeholder after a live removal or reload', () => {
    const original = ev(1, 1, msg('removed'))
    const forged = ev(2, 2, { case: 'delete', value: { targetSeq: 1n } })
    expect(fold([original, forged])[0].content?.text).toBe('removed')
    for (const first of [original, marker(1n)]) {
      const visible = fold([first, marker(3n, 1n)])
      expect(visible).toHaveLength(1)
      expect(visible[0]).toMatchObject({ seq: 1n, deleted: true, moderationReason: 'Spam' })
      expect(visible[0].content).toBeUndefined()
    }
  })

  it('keeps a removed reply in its plain thread after history reload', () => {
    const { top, threads } = foldAll([ev(1, 1, msg('root')), marker(2n, 0n, 1n), marker(3n, 2n)])
    expect(top.map(m => m.seq)).toEqual([1n])
    expect(top[0].replyCount).toBe(1)
    expect(threads.get('1')?.[0]).toMatchObject({ seq: 2n, moderationReason: 'Spam' })
  })
})

describe('text', () => {
  it('splits mentions at UTF-8 byte offsets', () => {
    const text = '안녕 @민지 hi'
    const offset = new TextEncoder().encode('안녕 ').length
    const length = new TextEncoder().encode('@민지').length
    const segs = splitMentions(text, [create(MentionSchema, { offset, length, target: { case: 'userId', value: 9n } })])
    expect(segs.map(s => s.text)).toEqual(['안녕 ', '@민지', ' hi'])
    expect('mention' in segs[1]).toBe(true)
  })

  it('suggests #channels without treating a URL fragment as a mention', () => {
    expect(mentionQuery('봐요 #공지', 6)).toEqual({ start: 3, prefix: '#', query: '공지' })
    expect(mentionQuery('https://ex.test/#공지', 19)).toBeNull()
    expect(buildMentions('봐요 #공지', [{ label: '#공지', target: { case: 'channelId', value: 9n } }]))
      .toEqual([{ target: { case: 'channelId', value: 9n }, offset: 7, length: 7 }])
  })

  it('selects one public-looking HTTP link to preview, ignoring links in code or with credentials', () => {
    expect(firstPreviewUrl('`https://skip.example` https://u:p@skip.example **https://first.example/photo** https://other.example'))
      .toBe('https://first.example/photo')
    expect(firstPreviewUrl('```\nhttps://skip.example\n``` mailto:foo@example.com')).toBeUndefined()
  })

  it('links bare domains on well-known TLDs only', () => {
    expect(parseInline('see youtube.com/watch?v=x, ok')).toEqual([
      { t: 'text', v: 'see ' }, { t: 'link', v: 'youtube.com/watch?v=x', href: 'https://youtube.com/watch?v=x' }, { t: 'text', v: ', ok' },
    ])
    expect(parseInline('naver.co.kr.')[0]).toEqual({ t: 'link', v: 'naver.co.kr', href: 'https://naver.co.kr/' })
    for (const plain of ['notes.txt', 'install.sh', 'a@b.com', 'v0.1.5', 'example.community', 'foo.combo'])
      expect(parseInline(plain)).toEqual([{ t: 'text', v: plain }])
    expect(firstPreviewUrl('watch youtu.be/abc')).toBe('https://youtu.be/abc')
  })

  it('parses lightweight markdown without HTML', () => {
    expect(parseInline('a **b** `c` *d* https://x.io/p.')).toEqual([
      { t: 'text', v: 'a ' }, { t: 'bold', v: [{ t: 'text', v: 'b' }] }, { t: 'text', v: ' ' }, { t: 'code', v: 'c' },
      { t: 'text', v: ' ' }, { t: 'italic', v: [{ t: 'text', v: 'd' }] }, { t: 'text', v: ' ' },
      { t: 'link', v: 'https://x.io/p', href: 'https://x.io/p' }, { t: 'text', v: '.' },
    ])
    expect(parseInline('<b>x</b>')).toEqual([{ t: 'text', v: '<b>x</b>' }])
    expect(parseBlocks('x\n```ts\nlet a\n```')).toEqual([{ t: 'para', v: [{ t: 'text', v: 'x\n' }] }, { t: 'pre', v: 'let a\n' }])
  })

  it('only allows http(s) and mailto links', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeHref('mailto:a@b.c')).toBe('mailto:a@b.c')
  })
})

describe('phase 2', () => {
  it('builds UTF-8 mention ranges from picks, in text order, dropping deleted labels', () => {
    const text = '@밥 그리고 @앨리스 또 @밥'
    const m = buildMentions(text, [
      { label: '@앨리스', target: { case: 'userId', value: 1n } },
      { label: '@밥', target: { case: 'userId', value: 2n } },
      { label: '@밥', target: { case: 'userId', value: 2n } },
      { label: '@지워짐', target: { case: 'userId', value: 3n } },
    ])
    const enc = new TextEncoder()
    expect(m.map(x => [x.offset, x.length])).toEqual([
      [0, enc.encode('@밥').length],
      [enc.encode('@밥 그리고 ').length, enc.encode('@앨리스').length],
      [enc.encode('@밥 그리고 @앨리스 또 ').length, enc.encode('@밥').length],
    ])
    // round trip through splitMentions
    const segs = splitMentions(text, m.map(x => create(MentionSchema, { offset: x.offset, length: x.length, target: x.target })))
    expect(segs.filter(s => 'mention' in s).map(s => s.text)).toEqual(['@밥', '@앨리스', '@밥'])
  })

  it('collects thread replies per root', () => {
    const { threads } = foldAll([ev(1, 1, msg('root')), ev(2, 2, msg('r1', 1n)), ev(3, 2, { case: 'delete', value: { targetSeq: 2n } }), ev(4, 1, msg('r2', 1n))])
    expect(threads.get('1')!.map(m => m.content?.text)).toEqual(['r2'])
  })
})
