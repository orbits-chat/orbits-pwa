import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { EventSchema, MentionSchema, type Event } from '../gen/orbits/v1/timeline_pb'
import { fold, foldAll } from './fold'
import { buildMentions, parseBlocks, parseInline, safeHref, splitMentions } from './text'

const ev = (seq: number, sender: number, kind: Record<string, unknown>): Event =>
  create(EventSchema, { conversationId: 1n, seq: BigInt(seq), senderId: BigInt(sender), body: { case: 'plain', value: { kind } } } as never)
const msg = (text: string, threadRootSeq = 0n) => ({ case: 'message', value: { content: { text }, threadRootSeq } })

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
    const [a, b] = fold(events)
    expect(a.content?.text).toBe('v3')
    expect(a.edited).toBe(true)
    expect([...a.reactions.get('👍')!]).toEqual(['2'])
    expect(b.deleted).toBe(true)
  })

  it('counts thread replies on the root and hides them from the main timeline', () => {
    const out = fold([ev(1, 1, msg('root')), ev(2, 2, msg('r1', 1n)), ev(3, 2, msg('r2', 1n)), ev(4, 1, msg('next'))])
    expect(out.map(m => m.content?.text)).toEqual(['root', 'next'])
    expect(out[0].replyCount).toBe(2)
  })

  it('shows membership and redacted events', () => {
    const out = fold([
      create(EventSchema, { seq: 1n, body: { case: 'membership', value: { change: 1, userId: 7n, actorId: 7n } } }),
      create(EventSchema, { seq: 2n, body: { case: 'redacted', value: {} } }),
    ])
    expect(out[0].system?.userId).toBe(7n)
    expect(out[1].deleted).toBe(true)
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
    expect(threads.get('1')!.map(m => [m.content?.text, m.deleted])).toEqual([[undefined, true], ['r2', false]])
  })
})
