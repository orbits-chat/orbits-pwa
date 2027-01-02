import type { Member } from '../gen/orbits/v1/auth_pb'
import { Conversation_Kind, type Conversation } from '../gen/orbits/v1/timeline_pb'

export function workspaceAnswersSince(conv?: Conversation, directory?: { wsId: string; assistant: bigint; answersSince: bigint }) {
  if (conv?.kind === Conversation_Kind.DM && !conv.e2ee && directory?.wsId === String(conv.workspaceId) &&
      directory.assistant > 0n && conv.memberIds.includes(directory.assistant)) return directory.answersSince
}

/** A choice belongs to one answer window: the window when agreed, minus the window when declined, anything else is unanswered. */
export function externalAnswers(directory: { answersSince: bigint; choice: bigint }): 'none' | 'ask' | 'agreed' | 'declined' {
  const { answersSince, choice } = directory
  return answersSince <= 0n ? 'none' : choice === answersSince ? 'agreed' : choice === -answersSince ? 'declined' : 'ask'
}

/** Keep history accessible even when an agent no longer accepts new chats. */
export function splitAgentChats(dms: Conversation[], members: Map<string, Member> | undefined, available: bigint[]) {
  const agents: Conversation[] = [], direct: Conversation[] = []
  const start = new Set(available)
  for (const dm of dms) {
    const peer = dm.kind === Conversation_Kind.DM && !dm.e2ee
      ? dm.memberIds.find(id => start.has(id) || members?.get(String(id))?.user?.isAgent) : undefined
    if (peer === undefined) direct.push(dm)
    else { agents.push(dm); start.delete(peer) }
  }
  return { direct, agents, start: [...start] }
}
