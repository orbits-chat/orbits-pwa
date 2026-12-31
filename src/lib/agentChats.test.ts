import { create } from '@bufbuild/protobuf'
import { expect, it } from 'vitest'
import { MemberSchema } from '../gen/orbits/v1/auth_pb'
import { Conversation_Kind, ConversationSchema } from '../gen/orbits/v1/timeline_pb'
import { splitAgentChats } from './agentChats'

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
