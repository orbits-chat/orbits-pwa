// MLS (RFC 9420) through ts-mls (CG 13). Pure functions over byte arrays: storage, the server and ordering live in
// the store. All clients use cipher suite 0x0001, as the backend's examples/e2ee demo does.
import {
  clientStateDecoder, clientStateEncoder, createApplicationMessage, createCommit, createGroup, decode, defaultCredentialTypes,
  defaultProposalTypes, encode, generateKeyPackageWithKey, generateSignatureKeyPair, getCiphersuiteImpl, joinGroup,
  keyPackageDecoder, keyPackageEncoder, makeKeyPackageRef, mlsMessageDecoder, mlsMessageEncoder, nodeTypes,
  privateKeyPackageDecoder, privateKeyPackageEncoder, processKeyPackage, processMessage, protocolVersions, wireformats,
  zeroOutUint8Array, type AuthenticationService, type ClientState, type Credential, type MlsContext,
} from 'ts-mls'

export type GroupState = ClientState

/**
 * Decides whether a leaf (credential + signature key) is a real device of that user (CG 13 Identity). The engine
 * checks it against the server's device list (ListUserDevices): the identity key must be the one that device
 * published. People then compare safety numbers to know the list itself is honest.
 */
export type Verifier = (who: { userId: bigint; deviceId: bigint }, signatureKey: Uint8Array) => Promise<boolean>
let verifier: Verifier = async () => false
export function setVerifier(v: Verifier) { verifier = v }

const authService: AuthenticationService = {
  batchSize: 64,
  async validateCredentialBatch(batches) {
    for (const item of batches.flat()) {
      const who = 'identity' in item.credential ? parseIdentity(item.credential.identity) : null
      if (!who) return { kind: 'error', error: 'credential is not an orbits device' }
      if (!(await verifier(who, item.signaturePublicKey))) return { kind: 'error', error: `unknown key for device ${who.deviceId}` }
    }
    return { kind: 'ok' }
  },
}

let ctx: Promise<MlsContext> | undefined
function context(): Promise<MlsContext> {
  ctx ??= getCiphersuiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519').then(cipherSuite => ({ cipherSuite, authService }))
  return ctx
}

const hex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('')
const te = new TextEncoder()
const td = new TextDecoder()

/** The credential identity of a device: binds the leaf to an orbits user and device. */
export const identityOf = (userId: bigint, deviceId: bigint) => `u:${userId}:d:${deviceId}`
export function parseIdentity(id: Uint8Array): { userId: bigint; deviceId: bigint } | null {
  const m = /^u:(\d+):d:(\d+)$/.exec(td.decode(id))
  return m ? { userId: BigInt(m[1]), deviceId: BigInt(m[2]) } : null
}

/** A device's lifelong signature key pair: published once (PublishIdentityKey) and used in every KeyPackage. */
export interface IdentityKey { publicKey: Uint8Array; signKey: Uint8Array }

export async function newIdentityKey(): Promise<IdentityKey> {
  return generateSignatureKeyPair((await context()).cipherSuite)
}

/** A KeyPackage: the wire form for UploadKeyPackages, and the private part we keep (by its ref) for Welcomes. */
export interface KeyMaterial { ref: string; pub: Uint8Array; priv: Uint8Array }

export async function newKeyPackage(identity: string, key: IdentityKey): Promise<{ wire: Uint8Array; keep: KeyMaterial }> {
  const c = await context()
  const credential: Credential = { credentialType: defaultCredentialTypes.basic, identity: te.encode(identity) }
  const kp = await generateKeyPackageWithKey({ credential, signatureKeyPair: key, cipherSuite: c.cipherSuite })
  const ref = hex(await makeKeyPackageRef(kp.publicPackage, c.cipherSuite.hash))
  return {
    wire: encode(mlsMessageEncoder, { keyPackage: kp.publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10 }),
    keep: { ref, pub: encode(keyPackageEncoder, kp.publicPackage), priv: encode(privateKeyPackageEncoder, kp.privatePackage) },
  }
}

export const encodeState = (s: GroupState) => encode(clientStateEncoder, s)
export const decodeState = (b: Uint8Array): GroupState => decode(clientStateDecoder, b)!
export const epochOf = (s: GroupState): bigint => s.groupContext.epoch

function keyFrom(k: KeyMaterial) {
  return { publicPackage: decode(keyPackageDecoder, k.pub)!, privatePackage: decode(privateKeyPackageDecoder, k.priv)! }
}

/** Creates the group for a new E2EE conversation and a commit adding every given KeyPackage (wire form). */
export async function createGroupWith(convId: bigint, own: KeyMaterial, members: Uint8Array[]) {
  const c = await context()
  const k = keyFrom(own)
  let state = await createGroup({ context: c, groupId: te.encode(`orbits-conversation-${convId}`), keyPackage: k.publicPackage, privateKeyPackage: k.privatePackage })
  const epoch = epochOf(state)
  if (members.length === 0) return { state, epoch, commit: undefined, welcome: undefined }
  return { ...(await addMembers(state, members)), epoch }
}

/**
 * A commit adding devices (KeyPackages, wire form) and removing leaves; `state` is the group before it. The caller
 * submits it and keeps the new state only if the server accepts it.
 */
export async function addMembers(state: GroupState, members: Uint8Array[], removeLeafIndices: number[] = []) {
  const c = await context()
  const proposals = []
  for (const m of members) {
    const msg = decode(mlsMessageDecoder, m)
    if (!msg || !('keyPackage' in msg)) continue
    proposals.push(await processKeyPackage({ context: c, state, keyPackage: msg.keyPackage }))
  }
  for (const removed of removeLeafIndices) proposals.push({ proposalType: defaultProposalTypes.remove, remove: { removed } })
  const r = await createCommit({ context: c, state, extraProposals: proposals, ratchetTreeExtension: true })
  r.consumed.forEach(zeroOutUint8Array)
  return {
    state: r.newState,
    commit: encode(mlsMessageEncoder, r.commit),
    welcome: r.welcome ? encode(mlsMessageEncoder, r.welcome) : undefined,
  }
}

/** The devices in a group: leaf index, who, and the identity key they sign with. */
export function leaves(state: GroupState): { leaf: number; userId: bigint; deviceId: bigint; key: Uint8Array }[] {
  return state.ratchetTree.flatMap((node, i) => {
    if (i % 2 !== 0 || node?.nodeType !== nodeTypes.leaf) return []
    const cred = node.leaf.credential
    const who = 'identity' in cred ? parseIdentity(cred.identity) : null
    return who ? [{ leaf: i / 2, ...who, key: node.leaf.signaturePublicKey }] : []
  })
}

/** Who a claimed KeyPackage (wire form) says it is, and the key it is signed with: checked before adding it. */
export function keyPackageIdentity(wire: Uint8Array): { userId: bigint; deviceId: bigint; key: Uint8Array } | null {
  const msg = decode(mlsMessageDecoder, wire)
  if (!msg || !('keyPackage' in msg)) return null
  const cred = msg.keyPackage.leafNode.credential
  const who = 'identity' in cred ? parseIdentity(cred.identity) : null
  return who ? { ...who, key: msg.keyPackage.leafNode.signaturePublicKey } : null
}

/** The KeyPackage refs a Welcome is addressed to, to find our matching private KeyPackage. */
export function welcomeRefs(welcome: Uint8Array): string[] {
  const msg = decode(mlsMessageDecoder, welcome)
  return msg && 'welcome' in msg ? msg.welcome.secrets.map(s => hex(s.newMember)) : []
}

export async function join(welcome: Uint8Array, key: KeyMaterial): Promise<GroupState> {
  const c = await context()
  const msg = decode(mlsMessageDecoder, welcome)
  if (!msg || !('welcome' in msg)) throw new Error('not a Welcome')
  const k = keyFrom(key)
  return joinGroup({ context: c, welcome: msg.welcome, keyPackage: k.publicPackage, privateKeys: k.privatePackage })
}

export async function encrypt(state: GroupState, plaintext: Uint8Array) {
  const c = await context()
  const r = await createApplicationMessage({ context: c, state, message: plaintext })
  r.consumed.forEach(zeroOutUint8Array)
  return { state: r.newState, message: encode(mlsMessageEncoder, r.message) }
}

/** Applies a commit or decrypts an application message. `plaintext` is set for application messages. */
export async function process(state: GroupState, message: Uint8Array): Promise<{ state: GroupState; plaintext?: Uint8Array }> {
  const c = await context()
  const msg = decode(mlsMessageDecoder, message)
  if (!msg) throw new Error('malformed MLS message')
  const r = await processMessage({ context: c, state, message: msg as never })
  r.consumed.forEach(zeroOutUint8Array)
  return r.kind === 'applicationMessage' ? { state: r.newState, plaintext: r.message } : { state: r.newState }
}
