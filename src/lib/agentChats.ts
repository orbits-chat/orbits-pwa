import { AnswersConsent, type Member } from '../gen/orbits/v1/auth_pb'
import { Conversation_Kind, type Conversation } from '../gen/orbits/v1/timeline_pb'

export function workspaceAnswersSince(conv?: Conversation, directory?: { wsId: string; assistant: bigint; answersSince: bigint }) {
  if (conv?.kind === Conversation_Kind.DM && !conv.e2ee && directory?.wsId === String(conv.workspaceId) &&
      directory.assistant > 0n && conv.memberIds.includes(directory.assistant)) return directory.answersSince
}

/** Servers that do not name the provider cannot ask for consent, so they answer by themselves. */
export function externalAnswers(directory?: { answersSince: bigint; provider: string; consent: AnswersConsent }): 'none' | 'ask' | 'agreed' | 'declined' {
  if (!directory || directory.answersSince <= 0n || !directory.provider) return 'none'
  return directory.consent === AnswersConsent.AGREED ? 'agreed' : directory.consent === AnswersConsent.DECLINED ? 'declined' : 'ask'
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
