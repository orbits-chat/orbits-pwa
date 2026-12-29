import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { ApiError } from '../api/errors'
import {
  ConversationMembersSchema, Error_Code, KeyPackagesSchema, MlsWelcomeSchema, SendResultSchema,
  SubmitCommitSchema, UserDevicesSchema, type SubmitCommit,
} from '../gen/orbits/v1/frame_pb'
import { identityOf, newIdentityKey, newKeyPackage } from './mls'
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

describe('encrypted conversation membership', () => {
  it('pages the roster, batches directory and package requests, and routes new devices through approval', async () => {
    const { engine, deps } = fixture(async () => {})
    await engine.bootstrap(conv, true)
    const large = create(ConversationSchema, { ...conv, memberCount: 501 })
    deps.conv = () => large
    const ids = Array.from({ length: 501 }, (_, i) => BigInt(i + 1))
    const pages: bigint[] = [], reads: number[] = [], claims: number[] = []
    deps.request = async op => {
      if (op.case === 'listConversationMembers') {
        const after = op.value.afterId ?? 0n
        pages.push(after)
        return { case: 'conversationMembers', value: create(ConversationMembersSchema, {
          userIds: after ? ids.slice(500) : ids.slice(0, 500), nextAfterId: after ? 0n : 500n,
        }) }
      }
      if (op.case === 'listUserDevices') {
        const users = op.value.userIds!
        reads.push(users.length)
        const devices = users.filter(u => u > 1n && u <= 120n).map(userId => ({ userId, deviceId: userId * 10n, signatureKey: new Uint8Array([1]) }))
        return { case: 'userDevices', value: create(UserDevicesSchema, { devices }) }
      }
      if (op.case === 'claimKeyPackages') {
        claims.push(op.value.userIds!.length)
        return { case: 'keyPackages', value: create(KeyPackagesSchema) }
      }
      throw new Error(`unexpected ${op.case}`)
    }
    await engine.reconcile('42')
    expect(engine.membersOf(large)).toEqual(ids)
    expect(reads).toEqual([100, 100, 100, 100, 100, 1])
    expect(claims).toEqual([100, 19])
    engine.deviceAdded(120n, 1234n, new Uint8Array([2]))
    expect(await engine.pendingDevices(['42'])).toEqual([{ userId: 120n, deviceId: 1234n }])
    engine.deviceRemoved(120n, 1234n)
    expect(await engine.pendingDevices(['42'])).toEqual([])
    expect(pages).toEqual([0n, 500n])
  })

  it('keeps the group intact on a partial roster, then removes a departed device on a complete refresh', async () => {
    const commits: SubmitCommit[] = []
    const { engine, deps, secrets } = fixture(async op => { commits.push(op) })
    await engine.bootstrap(conv, true)
    const submit = deps.request
    const large = create(ConversationSchema, { ...conv, memberCount: 51 })
    deps.conv = () => large
    const key = await newIdentityKey(), kp = await newKeyPackage(identityOf(51n, 510n), key)
    const ids = Array.from({ length: 51 }, (_, i) => BigInt(i + 1))
    deps.request = async op => {
      if (op.case === 'listConversationMembers') return { case: 'conversationMembers', value: create(ConversationMembersSchema, { userIds: [...ids] }) }
      if (op.case === 'listUserDevices') return { case: 'userDevices', value: create(UserDevicesSchema, {
        devices: [{ userId: 51n, deviceId: 510n, signatureKey: key.publicKey }],
      }) }
      if (op.case === 'claimKeyPackages') return { case: 'keyPackages', value: create(KeyPackagesSchema, {
        items: [{ userId: 51n, deviceId: 510n, keyPackage: kp.wire }],
      }) }
      return submit(op)
    }
    await engine.reconcile('42')
    expect(commits[1].welcomeDeviceIds).toEqual([510n])
    // A recipient of a Welcome has the group but may never have added this member itself.
    secrets.delete('seen:51')
    engine.deviceAdded(51n, 511n, new Uint8Array([2]))
    expect(await engine.pendingDevices(['42'])).toEqual([{ userId: 51n, deviceId: 511n }])
    await engine.reconcile('42')
    expect(commits).toHaveLength(2)
    engine.forgetMembers('42')
    ids.pop()
    await expect(engine.reconcile('42')).rejects.toThrow('Incomplete conversation membership')
    expect(commits).toHaveLength(2)
    ids.push(52n)
    await engine.reconcile('42')
    expect(commits).toHaveLength(3)
    expect(commits[2].welcomeDeviceIds).toEqual([])
  })
})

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
