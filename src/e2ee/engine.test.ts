import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { ApiError } from '../api/errors'
import { Error_Code, MlsWelcomeSchema, SendResultSchema, SubmitCommitSchema, type SubmitCommit } from '../gen/orbits/v1/frame_pb'
import { ConversationSchema, PlainSchema } from '../gen/orbits/v1/timeline_pb'
import { E2ee, type EngineDeps } from './engine'

const conv = create(ConversationSchema, { id: 42n, e2ee: true })

function fixture(submit: (commit: SubmitCommit) => Promise<void>) {
  const secrets = new Map<string, Uint8Array>()
  const deps: EngineDeps = {
    db: {
      async secretGet(key) { return secrets.get(key) },
      async secretPut(key, value) { secrets.set(key, value) },
      async secretDelete(key) { secrets.delete(key) },
      async secretKeys(prefix) { return [...secrets.keys()].filter(k => k.startsWith(prefix)) },
    },
    me: () => ({ userId: 1n, deviceId: 10n }),
    conv: () => conv,
    notice: () => {},
    async request(op) {
      if (op.case === 'publishIdentityKey' || op.case === 'ackWelcomes') return { case: 'ok', value: { $typeName: 'orbits.v1.Ok' } }
      if (op.case !== 'submitCommit') throw new Error(`unexpected request: ${op.case}`)
      await submit(create(SubmitCommitSchema, op.value))
      return { case: 'sendResult', value: create(SendResultSchema, { conversationId: conv.id, seq: 1n }) }
    },
  }
  return { engine: new E2ee(deps), deps, secrets }
}

describe('MLS bootstrap', () => {
  it('retries a lost response with the same commit ID and never overwrites the accepted group', async () => {
    const commits: SubmitCommit[] = []
    const { engine, deps, secrets } = fixture(async op => {
      commits.push(op)
      if (commits.length === 1) throw new Error('connection lost')
    })
    await expect(engine.bootstrap(conv, true)).rejects.toThrow('connection lost')
    await expect(engine.seal('42', 3n, create(PlainSchema))).rejects.toThrow()
    expect(secrets.has('grp:42')).toBe(false)

    const reconnected = new E2ee(deps)
    const advanced = create(ConversationSchema, { ...conv, mlsEpoch: 1n, lastSeq: 1n })
    await expect(reconnected.bootstrap(advanced)).resolves.toBe(true)
    expect(commits).toEqual([commits[0], commits[0]])
    expect(commits[0].commit?.commit.length).toBeGreaterThan(0)
    const state = secrets.get('grp:42')
    await expect(reconnected.bootstrap(conv, true)).resolves.toBe(true)
    await expect(reconnected.onWelcome(create(MlsWelcomeSchema, { conversationId: 42n, id: 7n, epoch: 1n })))
      .resolves.toBe('42')
    expect(secrets.get('grp:42')).toBe(state)
    expect(secrets.has('bootstrap:42')).toBe(false)
  })

  it('leaves the losing device out of the group on epoch conflict', async () => {
    let attempts = 0
    const { engine, secrets } = fixture(async () => {
      attempts++
      throw new ApiError(Error_Code.EPOCH_CONFLICT, 'epoch has moved')
    })
    await expect(engine.bootstrap(conv, true)).resolves.toBe(false)
    expect(secrets.has('grp:42')).toBe(false)
    expect(secrets.has('bootstrap:42')).toBe(false)
    await expect(engine.bootstrap(create(ConversationSchema, { ...conv, mlsEpoch: 1n, lastSeq: 1n }), true)).resolves.toBe(false)
    await expect(engine.bootstrap(create(ConversationSchema, { ...conv, lastSeq: 1n }), true)).resolves.toBe(false)
    expect(attempts).toBe(1)
  })
})
