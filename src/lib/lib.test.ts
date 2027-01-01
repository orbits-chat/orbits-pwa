import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { EventSchema, MentionSchema, type Event } from '../gen/orbits/v1/timeline_pb'
import { fold, foldAll, visiblePosts } from './fold'
import { applyInlineFormat, buildMentions, isSingleEmoji, firstPreviewUrl, mentionQuery, messageLinkPath, parseBlocks, parseInline, parseMessageLink, safeHref, splitMentions, type Pick } from './text'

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
  it('enlarges only a single emoji grapheme', () => {
    for (const s of ['🔥', ' 👩🏽‍💻 ', '🇰🇷', '1️⃣', '❤️']) expect(isSingleEmoji(s)).toBe(true)
    for (const s of ['', '#', '1', 'a', '🔥🔥', '반가워 👋', '♥︎']) expect(isSingleEmoji(s)).toBe(false)
  })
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

describe('composer formatting (ORB-2)', () => {
  const format = (text: string, selected: string, f: 'bold' | 'italic' | 'code', picks: Pick[] = []) => {
    const start = text.indexOf(selected)
    return applyInlineFormat(text, start, start + selected.length, f, picks)
  }

  it('wraps the selection in markers the renderer reads', () => {
    expect(format('hello world', 'world', 'bold')).toEqual({ text: 'hello **world**', start: 8, end: 13 })
    expect(parseBlocks('hello **world**')).toEqual([{ t: 'para', v: [{ t: 'text', v: 'hello ' }, { t: 'bold', v: [{ t: 'text', v: 'world' }] }] }])
    expect(format('hello world', 'world', 'italic')?.text).toBe('hello _world_')
    const code = format('run make test now', 'make test', 'code')!
    expect(code.text).toBe('run `make test` now')
    expect(code.text.slice(code.start, code.end)).toBe('make test')
    expect(format('**a** b', 'b', 'bold')?.text).toBe('**a** **b**')
    expect(format('**hello** world', 'hello', 'code')?.text).toBe('**`hello`** world') // code inside bold still renders
  })

  it('refuses empty, blank and unparseable selections', () => {
    expect(applyInlineFormat('hello', 2, 2, 'bold')).toBeNull()
    expect(applyInlineFormat('hello', 3, 1, 'bold')).toBeNull()
    expect(format('a   b', '   ', 'bold')).toBeNull()
    expect(format('x a*b y', 'a*b', 'bold')).toBeNull()
    expect(format('x a`b y', 'a`b', 'code')).toBeNull()
    expect(format('x snake_case y', 'snake_case', 'italic')).toBeNull()
    expect(format('one\ntwo', 'one\ntwo', 'bold')).toBeNull()
    expect(format('**hello world**', 'world', 'bold')).toBeNull()
    expect(format('`hello world`', 'world', 'bold')).toBeNull()
    expect(format('```\nhello\n```', 'hello', 'code')).toBeNull()
  })

  it('keeps mentions intact and their UTF-8 offsets right', () => {
    const picks: Pick[] = [{ label: '@민아', target: { case: 'userId', value: 5n } }]
    const text = '안녕 @민아 오늘 😀 회의'
    expect(format(text, '@민아', 'bold', picks)).toBeNull()
    expect(format(text, '녕 @민', 'bold', picks)).toBeNull()
    expect(format(text, '아 오', 'italic', picks)).toBeNull()
    const emoji = text.indexOf('😀')
    expect(applyInlineFormat(text, emoji + 1, emoji + 2, 'code', picks)).toBeNull() // splits a surrogate pair

    const before = format(text, '안녕', 'bold', picks)!
    expect(before.text).toBe('**안녕** @민아 오늘 😀 회의')
    const [m] = buildMentions(before.text, picks)
    expect(m).toMatchObject({ offset: new TextEncoder().encode('**안녕** ').length, length: new TextEncoder().encode('@민아').length })
    const segs = splitMentions(before.text, [create(MentionSchema, { offset: m.offset, length: m.length, target: { case: 'userId', value: 5n } })])
    expect(segs.map(s => s.text)).toEqual(['**안녕** ', '@민아', ' 오늘 😀 회의'])

    const after = format(text, '😀', 'code', picks)!
    expect(after.text).toBe('안녕 @민아 오늘 `😀` 회의')
    expect(buildMentions(after.text, picks)[0].offset).toBe(new TextEncoder().encode('안녕 ').length)
    expect(after.text.slice(after.start, after.end)).toBe('😀')
  })
})

describe('message links and quotes (ORB-49)', () => {
  const origin = 'https://web.orbits-chat.team'
  it('round-trips a link to a message and to a thread reply', () => {
    expect(messageLinkPath({ convId: '12', seq: '34' })).toBe('/?c=12&seq=34')
    expect(messageLinkPath({ convId: '12', seq: '40', thread: '34' })).toBe('/?c=12&seq=40&thread=34')
    expect(messageLinkPath({ convId: '12', seq: '34', thread: '34' })).toBe('/?c=12&seq=34') // the root itself
    expect(parseMessageLink(origin + '/?c=12&seq=40&thread=34', origin)).toEqual({ convId: '12', seq: '40', thread: '34' })
    expect(parseMessageLink(origin + '/?seq=34&c=12', origin)).toEqual({ convId: '12', seq: '34', thread: undefined })
  })
  it('opens canonical workspace sources only from official origins', () => {
    const link = origin + '/?c=12&seq=40&thread=34'
    expect(parseMessageLink(link, 'https://orbits-app.startupme.me')).toEqual({ convId: '12', seq: '40', thread: '34' })
    expect(parseMessageLink(link, 'https://chat.example')).toBeNull()
    expect(parseMessageLink(link, 'https://api.orbits-chat.team:8443')).toBeNull()
  })
  it('ignores other servers, paths and malformed ids', () => {
    expect(parseMessageLink('https://evil.example/?c=12&seq=34', origin)).toBeNull()
    expect(parseMessageLink(origin + '/admin/?c=12&seq=34', origin)).toBeNull()
    expect(parseMessageLink(origin + '/?c=12', origin)).toBeNull()
    expect(parseMessageLink(origin + '/?c=0&seq=34', origin)).toBeNull()
    expect(parseMessageLink(origin + '/?c=12&seq=3e4', origin)).toBeNull()
    expect(parseMessageLink(origin + '/?c=12&seq=34&thread=x', origin)).toBeNull()
    expect(parseMessageLink('not a url', origin)).toBeNull()
  })
  it('keeps the quoted seq on the folded message', () => {
    const m = foldAll([ev(1, 1, msg('hi')), ev(2, 2, { case: 'message', value: { content: { text: 'quoted' }, replyToSeq: 1n } })]).top
    expect(m.map(x => x.replyToSeq)).toEqual([undefined, 1n])
  })
})
