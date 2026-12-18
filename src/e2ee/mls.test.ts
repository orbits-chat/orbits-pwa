import { describe, expect, it } from 'vitest'
import {
  createGroupWith, decodeState, encodeState, encrypt, epochOf, identityOf, join, keyPackageIdentity, leaves, newIdentityKey, newKeyPackage,
  process, setVerifier, welcomeRefs, addMembers,
} from './mls'

const te = new TextEncoder()
const td = new TextDecoder()

describe('mls', () => {
  it('creates a group, joins by Welcome, exchanges messages, survives serialization, removes a user', async () => {
    const keys = new Map<string, Uint8Array>()
    const device = async (u: bigint, d: bigint) => {
      const k = await newIdentityKey()
      keys.set(`${u}:${d}`, k.publicKey)
      return newKeyPackage(identityOf(u, d), k)
    }
    // the directory (ListUserDevices): only these devices with these keys are accepted
    setVerifier(async (who, key) => keys.get(`${who.userId}:${who.deviceId}`)?.every((b, i) => b === key[i]) ?? false)
    const aliceKp = await device(1n, 10n)
    const bobKp = await device(2n, 20n)
    const carolKp = await device(3n, 30n)
    expect(keyPackageIdentity(bobKp.wire)).toMatchObject({ userId: 2n, deviceId: 20n })
    const initial = await createGroupWith(42n, aliceKp.keep, [])
    expect(initial.epoch).toBe(0n)
    const first = await addMembers(initial.state, [])
    expect(first.welcome).toBeUndefined()
    expect(epochOf(first.state)).toBe(1n)
    const earlier = await encrypt(first.state, te.encode('before approval'))
    const g = await addMembers(earlier.state, [bobKp.wire, carolKp.wire])
    expect(epochOf(g.state)).toBe(2n)
    const refs = welcomeRefs(g.welcome!)
    expect(refs).toContain(bobKp.keep.ref)

    let alice = decodeState(encodeState(g.state)) // as if reloaded from storage
    let bob = await join(g.welcome!, bobKp.keep)
    const carol = await join(g.welcome!, carolKp.keep)
    expect(epochOf(bob)).toBe(2n)
    expect(leaves(bob).map(l => l.deviceId)).toEqual([10n, 20n, 30n])
    await expect(process(bob, earlier.message)).rejects.toThrow()

    const m1 = await encrypt(alice, te.encode('안녕 🔐'))
    alice = m1.state
    const r1 = await process(bob, m1.message)
    bob = decodeState(encodeState(r1.state))
    expect(td.decode(r1.plaintext!)).toBe('안녕 🔐')

    // bob removes carol; alice applies the commit and can still talk to bob, carol cannot read
    const rm = await addMembers(bob, [], leaves(bob).filter(l => l.userId === 3n).map(l => l.leaf))
    bob = rm.state
    alice = (await process(alice, rm.commit)).state
    expect(epochOf(alice)).toBe(3n)
    const m2 = await encrypt(bob, te.encode('carol 없이'))
    expect(td.decode((await process(alice, m2.message)).plaintext!)).toBe('carol 없이')
    await expect(process(carol, m2.message)).rejects.toThrow()
  }, 30_000)

  it('refuses a Welcome into a group holding a device whose key the directory does not list', async () => {
    const keys = new Map<string, Uint8Array>()
    setVerifier(async (who, key) => keys.get(`${who.userId}:${who.deviceId}`)?.every((b, i) => b === key[i]) ?? false)
    const a = await newIdentityKey(), b = await newIdentityKey(), evil = await newIdentityKey()
    keys.set('1:10', a.publicKey)
    keys.set('2:20', b.publicKey)
    // the server lists bob's device 20 with key b, but hands out a KeyPackage for it signed with another key
    const forged = await newKeyPackage(identityOf(2n, 20n), evil)
    const own = await newKeyPackage(identityOf(1n, 10n), a)
    await expect(createGroupWith(7n, own.keep, [forged.wire])).rejects.toThrow()
  }, 30_000)
})

describe('files', () => {
  it('seals and opens a file; a wrong key fails', async () => {
    const { sealFile, openFile } = await import('./files')
    const s = await sealFile(new TextEncoder().encode('사진 바이트'))
    expect(new TextDecoder().decode(await openFile(s.data, s.key, s.nonce))).toBe('사진 바이트')
    await expect(openFile(s.data, crypto.getRandomValues(new Uint8Array(32)), s.nonce)).rejects.toThrow()
  })
})
