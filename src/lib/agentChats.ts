import type { Member } from '../gen/orbits/v1/auth_pb'
import { Conversation_Kind, type Conversation } from '../gen/orbits/v1/timeline_pb'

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
