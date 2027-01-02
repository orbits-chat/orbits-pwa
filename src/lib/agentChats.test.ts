import { create } from '@bufbuild/protobuf'
import { expect, it } from 'vitest'
import { AnswersConsent, MemberSchema } from '../gen/orbits/v1/auth_pb'
import { Conversation_Kind, ConversationSchema } from '../gen/orbits/v1/timeline_pb'
import { externalAnswers, splitAgentChats, workspaceAnswersSince } from './agentChats'

it('only the workspace assistant DM can opt into the disclosed answer window', () => {
  const directory = { wsId: '1', assistant: 9n, answersSince: 123n }
  const dm = create(ConversationSchema, { workspaceId: 1n, kind: Conversation_Kind.DM, memberIds: [1n, 9n] })
  expect(workspaceAnswersSince(dm, directory)).toBe(123n)
  expect(workspaceAnswersSince(dm, { ...directory, answersSince: 0n })).toBe(0n)
  expect(workspaceAnswersSince(dm, { ...directory, assistant: 7n })).toBeUndefined()
  expect(workspaceAnswersSince(dm, { ...directory, wsId: '2' })).toBeUndefined()
  expect(workspaceAnswersSince({ ...dm, e2ee: true }, directory)).toBeUndefined()
  expect(workspaceAnswersSince({ ...dm, kind: Conversation_Kind.GROUP }, directory)).toBeUndefined()
})

it('uses the external provider only after this person agreed to the named provider', () => {
  const directory = { answersSince: 123n, provider: 'OpenAI', consent: AnswersConsent.UNASKED }
  expect(externalAnswers(undefined)).toBe('none')
  expect(externalAnswers(directory)).toBe('ask')
  expect(externalAnswers({ ...directory, consent: AnswersConsent.AGREED })).toBe('agreed')
  expect(externalAnswers({ ...directory, consent: AnswersConsent.DECLINED })).toBe('declined')
  expect(externalAnswers({ ...directory, answersSince: 0n, consent: AnswersConsent.AGREED })).toBe('none')
  expect(externalAnswers({ ...directory, provider: '', consent: AnswersConsent.AGREED })).toBe('none')
})

it('keeps existing agent DMs once with unread state; apps, groups and encrypted DMs stay separate', () => {
  const members = new Map([2n, 3n, 4n, 5n].map(id => [String(id), create(MemberSchema, { user: { id, isBot: true, isAgent: id !== 3n } })]))
  const dm = (id: bigint, kind = Conversation_Kind.DM, e2ee = false) => create(ConversationSchema, { id, kind, e2ee, memberIds: [1n, id], unreadCount: 3 })
  const live = dm(2n), paused = dm(4n), app = dm(3n), group = dm(5n, Conversation_Kind.GROUP), secure = dm(5n, Conversation_Kind.DM, true)
  // Refreshing the regular member page can temporarily drop an agent outside the first 500.
  expect(splitAgentChats([live], new Map(), [2n])).toEqual({ direct: [], agents: [live], start: [] })
  expect(splitAgentChats([live, app, paused, group, secure], members, [2n, 5n])).toEqual({
    direct: [app, group, secure], agents: [live, paused], start: [5n],
  })
})
