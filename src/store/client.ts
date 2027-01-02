import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { useSyncExternalStore } from 'react'
import { ApiError, rest, setOnUnauthenticated } from '../api/rest'
import { SharedConnection } from '../api/shared'
import type { ConnState, Op } from '../api/socket'
import {
  AuthResultSchema, BlockedUsersSchema, LoginRequestSchema, MeSchema, MemberSchema, MembersSchema, SignupRequestSchema,
  CreateInviteSchema, InviteSchema, InvitesSchema, UpdateWorkspaceSchema, WorkspaceDirectorySchema, WorkspaceSchema, WorkspacesSchema,
  AnswersConsent, ChangePasswordSchema, DevicesSchema, SendFeedbackSchema, UpdateMeSchema, UpdateProfileSchema, type Device,
  type Invite, type InviteInfo, type Me, type Member, type Workspace,
} from '../gen/orbits/v1/auth_pb'
import { SearchResultsSchema, type SearchResults } from '../gen/orbits/v1/search_pb'
import { BotsSchema } from '../gen/orbits/v1/bot_pb'
import { version as APP_VERSION } from '../../package.json'
import { DeleteAccountSchema } from '../gen/orbits/v1/admin_pb'
import { Error_Code, PresenceStatus, SendSchema, Typing_Kind, type ServerFrame } from '../gen/orbits/v1/frame_pb'
import { Conversation_Kind, ConversationSchema, MessageStyle, PlainSchema, type Conversation, type Event, type Plain, type User } from '../gen/orbits/v1/timeline_pb'
import { buildMentions, messageLinkPath, parseMessageLink, randomU64, type Pick } from '../lib/text'
import { platform, type OpenTarget } from '../platform'
import { inQuietHours } from '../lib/notifications'
import { externalAnswers, workspaceAnswersSince } from '../lib/agentChats'
import { LOCALES, locale, pickLocale, setLocale, t, type Locale } from '../i18n'
import {
  BadgeCountSchema, NotificationLevel, NotificationSettingsSchema, PushRegistration_Channel, PushRegistrationSchema, UpdateNotificationSettingsSchema, VapidKeySchema,
  type NotificationSettings,
} from '../gen/orbits/v1/notify_pb'
import { E2ee, withPlain, type PendingDevice } from '../e2ee/engine'
import { LocalDb, type OutboxAttachment, type OutboxItem } from './db'

export interface Timeline {
  events: Map<string, Event> // by seq
  cursor: bigint             // highest seq held without gaps (CG 6)
  oldest: bigint
  hasMore: boolean           // older events exist on the server
  loading: boolean
  fromStart?: boolean        // E2EE: held from seq 1, the cursor never skips ahead to the oldest event held
}

/** An agent reply being streamed: ephemeral deltas, replaced by the stored message with the same stream_id. */
export interface Stream {
  convId: string
  streamId: bigint
  senderId: bigint
  threadRootSeq: bigint
  text: string
  ended?: 'stopped' | 'died'
}

/**
 * Showing a message out of the held timeline: a window of history around it (GetHistory around_seq, CG 7).
 * Without `events` the message is in the held timeline and the view only scrolls to it.
 */
export interface Jump {
  convId: string
  seq: bigint
  flash: number // changes on every jump, so jumping to the same message scrolls again
  events?: Map<string, Event>
  oldest: bigint
  hasMore: boolean
  loading: boolean
}

export interface State {
  phase: 'boot' | 'signed-out' | 'ready'
  conn: ConnState
  notice?: string
  me?: User
  account?: Me // email, verification, locale
  deviceId: bigint
  serverScopes: string[]
  workspaces: Workspace[]
  blocked: ReadonlyMap<bigint, User>
  wsId?: string
  convId?: string
  convs: Map<string, Conversation>
  drafts: Map<string, { text: string; picks: Pick[] }> // Session memory only, including encrypted conversations.
  timelines: Map<string, Timeline>
  members: Map<string, Map<string, Member>> // workspace id -> user id -> member
  agentChats?: { wsId: string; ids: bigint[]; personal: boolean; brief: boolean; assistant: bigint; answersSince: bigint; provider: string; consent: AnswersConsent }
  presence: Map<string, PresenceStatus>
  typing: Map<string, Map<string, { exp: number; kind: Typing_Kind; thread: bigint }>> // conversation id -> user id
  streams: Map<string, Stream> // `${conv}:${stream}`: live agent replies (CG 14)
  outbox: OutboxItem[]
  thread?: { convId: string; rootSeq: bigint }
  threadEvents: Map<string, Map<string, Event>> // `${conv}:${root}` -> GetThread events by seq
  panel?: 'browse' | 'settings' | 'search' | 'safety' // main area shows one of these instead of a conversation
  pendingInvite?: string // from an invite link (?invite=CODE): prefilled at signup, accepted when signed in
  jump?: Jump // showing a past message (search hit, notification)
  membersOpen: boolean // small screens: the members panel as an overlay
  e2eePending: PendingDevice[] // listed devices waiting for this user's approval (safety number check)
  e2eeWaiting: string[] // E2EE conversations this device asked to join and is not in yet
  safetyConv?: string // the conversation whose members the safety panel shows
  push: ReturnType<typeof platform.push.permission>
  desktopMuted?: boolean
  pushRegistered: boolean
  pushBusy: boolean
  notif?: NotificationSettings
  e2eeBlocked: boolean // another tab or window of this browser owns the MLS state
  joinedWorkspace?: string // just joined: the UI offers a notification preset (ORB-54)
  quoting?: { convId: string; seq: string; thread?: string } // the message the next send quotes (ORB-49)
}

const initial: State = {
  phase: 'boot', conn: 'offline', deviceId: 0n, serverScopes: [], workspaces: [],
  convs: new Map(), drafts: new Map(), timelines: new Map(), members: new Map(), blocked: new Map(), presence: new Map(), typing: new Map(), outbox: [],
  threadEvents: new Map(), push: 'unsupported', pushRegistered: false, pushBusy: false, streams: new Map(), e2eeBlocked: false, membersOpen: false, e2eePending: [], e2eeWaiting: [],
}

// ---- tiny store: immutable snapshots, React reads them with useSyncExternalStore
let state = initial
const listeners = new Set<() => void>()
function set(patch: Partial<State>) {
  state = { ...state, ...patch }
  listeners.forEach(l => l())
}
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l) }
export const getState = () => state
/** Select a value from the state. The selector must return existing references, not new arrays/objects. */
export const useStore = <T,>(sel: (s: State) => T): T => useSyncExternalStore(subscribe, () => sel(state))

/**
 * The state for components that show names, avatars and scopes: re-renders when members, the account or the
 * workspaces change, not on every typing event or stream delta. Read anything else with its own useStore.
 */
export function useView(): State {
  useStore(s => s.members)
  useStore(s => s.me)
  useStore(s => s.workspaces)
  return state
}

const withEntry = <K, V>(m: Map<K, V>, k: K, v: V) => new Map(m).set(k, v)
const without = <K, V>(m: Map<K, V>, k: K) => { const n = new Map(m); n.delete(k); return n }
const key = (id: bigint) => String(id)
const isTopLevelMessage = (e: Event) =>
  e.body.case === 'plain' && e.body.value.kind.case === 'message' && e.body.value.kind.value.threadRootSeq === 0n

// ---- session-scoped objects
let socket: SharedConnection | undefined
let db: LocalDb | undefined
let e2ee: E2ee | undefined // undefined while another tab holds the E2EE lock
const cleanups: (() => void)[] = []
const timers = new Set<number>()
function later(ms: number, fn: () => void) {
  const t = window.setTimeout(() => { timers.delete(t); fn() }, ms)
  timers.add(t)
}

export function notice(msg?: string) { set({ notice: msg }) }
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

// ================= boot, sign-in, sign-out (CG 3)

/** The UI follows the account's language (Me.locale), else the browser's (backend docs/i18n.md). */
function applyLocale(accountLocale: string | undefined) {
  const l = accountLocale && (LOCALES as readonly string[]).includes(accountLocale) ? (accountLocale as Locale) : pickLocale(navigator.languages ?? [])
  setLocale(l)
  platform.setItem('locale', l) // for the sign-in screen next time
}

let booted = false

export function openWorkspaceOnboarding() { window.location.assign('/onboarding/workspace/') }

function resumeWorkspaceOnboarding() {
  if (new URLSearchParams(window.location.search).get('createWorkspace') === '1') window.location.replace('/onboarding/workspace/')
}

/** Starts the app once (React StrictMode runs effects twice in development). */
export async function boot() {
  if (booted) return
  booted = true
  const language = new URLSearchParams(window.location.search).get('lang') ?? platform.getItem('locale')
  if (language && (LOCALES as readonly string[]).includes(language)) setLocale(language as Locale)
  setOnUnauthenticated(() => endSession(t('Your session expired. Sign in again.')))
  const invite = platform.takeUrlParam('invite') ?? undefined
  const workspace = platform.takeUrlParam('workspace')
  const token = platform.getItem('token')
  if (!token) return set({ phase: 'signed-out', pendingInvite: invite })
  try {
    await startSession(token, BigInt(platform.getItem('deviceId') ?? '0'), workspace)
    if (invite) await acceptInvite(invite).catch(e => notice(t('Could not accept the invite: {error}', { error: errText(e) })))
    resumeWorkspaceOnboarding()
  } catch (e) {
    // offline at start: without /v1/me we do not know the account, so ask to sign in again later
    if (!(e instanceof ApiError && e.status === 401)) set({ phase: 'signed-out', notice: t('Cannot reach the server: {error}', { error: errText(e) }) })
  }
}

export async function login(handle: string, password: string) {
  const r = await rest('POST', '/v1/auth/login', AuthResultSchema, {
    schema: LoginRequestSchema, value: { handle, password, deviceName: platform.deviceName() },
  })
  await adopt(r.token, r.deviceId)
}

export async function signup(v: { handle: string; displayName: string; email: string; password: string; inviteCode: string }) {
  const r = await rest('POST', '/v1/auth/signup', AuthResultSchema, {
    schema: SignupRequestSchema, value: { ...v, deviceName: platform.deviceName(), locale: locale() }, // mail and pushes in this language
  })
  await adopt(r.token, r.deviceId, !!v.inviteCode && v.inviteCode === state.pendingInvite)
}

async function adopt(token: string, deviceId: bigint, joinedBySignup = false) {
  platform.setItem('token', token)
  platform.setItem('deviceId', String(deviceId))
  const invite = state.pendingInvite
  set({ pendingInvite: undefined })
  await startSession(token, deviceId)
  if (invite && !joinedBySignup) await acceptInvite(invite).catch(e => notice(t('Could not accept the invite: {error}', { error: errText(e) })))
  resumeWorkspaceOnboarding()
}

export async function logout() {
  await rest('POST', '/v1/auth/logout', null).catch(() => {})
  await endSession()
}

async function endSession(message?: string) {
  pendingOpen = undefined
  const me = state.me
  void platform.push.unsubscribe()
  platform.shareSession(null)
  socket?.close()
  socket = undefined
  e2ee = undefined
  db?.close()
  db = undefined
  cleanups.splice(0).forEach(f => f())
  timers.forEach(clearTimeout)
  timers.clear()
  for (const { timer } of readTimers.values()) clearTimeout(timer)
  readTimers.clear()
  threadReads.clear()
  platform.removeItem('token')
  platform.removeItem('deviceId')
  platform.removeItem('userId')
  platform.setBadge(0)
  if (me) await LocalDb.wipe(me.id)
  state = { ...initial, phase: 'signed-out', notice: message, pendingInvite: state.pendingInvite }
  listeners.forEach(l => l())
}

async function startSession(token: string, deviceId: bigint, preferredWorkspace?: string | null) {
  let me: Me, workspaces: Workspace[]
  try {
    me = await rest('GET', '/v1/me', MeSchema)
    const ws = await rest('GET', '/v1/workspaces', WorkspacesSchema)
    workspaces = ws.workspaces
    platform.setItem('userId', String(me.user!.id))
    db = await LocalDb.open(me.user!.id)
    void db.saveAccount(me, ws)
  } catch (e) {
    // server unreachable: start from the cached account and data; the socket keeps retrying (GUIDE 8)
    const uid = platform.getItem('userId')
    if (!unreachable(e) || !uid) throw e
    db = await LocalDb.open(BigInt(uid))
    const acc = await db.loadAccount()
    if (!acc) throw e
    me = acc.me
    workspaces = acc.workspaces.workspaces
  }
  applyLocale(me.locale)
  const convs = new Map((await db.loadConvs()).map(c => [key(c.id), c]))
  const outbox = (await db.loadOutbox()).map(o => (o.state === 'sending' ? { ...o, state: 'pending' as const } : o))
  const cachedBlocks = await db.loadBlocks()
  set({
    phase: 'ready', me: me.user, account: me, drafts: new Map(), deviceId, serverScopes: me.scopes, workspaces, convs, outbox, push: platform.push.permission(),
    desktopMuted: !!platform.notify && platform.getItem(`desktopMuted:${me.user?.id}`) === '1',
    blocked: new Map(cachedBlocks?.users.map(user => [user.id, user])),
    wsId: workspaces.find(w => key(w.id) === preferredWorkspace)?.id.toString() ?? workspaces[0]?.id.toString(),
  })
  if (state.wsId) void loadMembers(state.wsId)
  restoreOnConnect = true // after the first sync, once E2EE is ready to read the timeline

  // MLS state must advance in one place: only one tab of this browser handles E2EE (GUIDE 9). A reload briefly
  // overlaps with the old page, so wait a moment before telling the user another tab has it.
  const session = db
  const blockedTimer = window.setTimeout(() => set({ e2eeBlocked: true }), 1500)
  cleanups.push(() => clearTimeout(blockedTimer))
  const e2eeLock = platform.exclusive(`orbits-e2ee-${me.user!.id}`)
  cleanups.push(e2eeLock.release)
  void e2eeLock.acquired.then(() => {
    clearTimeout(blockedTimer)
    if (db !== session) return // signed out meanwhile
    e2ee = new E2ee({
      db: session!,
      request,
      me: () => ({ userId: state.me!.id, deviceId: state.deviceId }),
      conv: id => state.convs.get(id),
      notice,
    })
    set({ e2eeBlocked: false })
    for (const id of state.timelines.keys()) if (state.convs.get(id)?.e2ee) void processE2ee(id)
    if (state.conn === 'online') void maintainE2ee()
  })

  socket = new SharedConnection(token, key(me.user!.id), {
    onReady: r => {
      set({ deviceId: r.deviceId })
      presenceActivity(platform.isActive())
      platform.shareSession({ token, userId: key(me.user!.id), deviceId: key(r.deviceId), locale: locale() })
      void onConnected()
    },
    onPush,
    onState: conn => set({ conn }),
    onSessionEnded: reason => void endSession(t('Your session ended ({reason}). Sign in again.', { reason: reason || 'unauthenticated' })),
  })
  socket.connect()
  cleanups.push(
    platform.onOnline(() => socket?.wake()),
    platform.onActiveChange(active => {
      if (active) { socket?.wake(); if (state.conn === 'online') void refreshBlocks().catch(() => {}) }
      else for (const id of readTimers.keys()) flushBatchedRead(id)
      presenceActivity(active)
    }),
    platform.onDecryptRequest((convId, seq) => textForPush(convId, seq)),
    platform.onOpenConversation(openNotification),
  )
  const sweep = window.setInterval(expireTyping, 1000)
  cleanups.push(() => clearInterval(sweep))
}

// ================= connection lifecycle (CG 6)

let pendingOpen: OpenTarget | undefined
let restoreOnConnect = false

function openNotification(target: OpenTarget) {
  pendingOpen = target
  socket?.wake()
  if (state.convs.has(target.convId)) return openPending()
  // Push can beat the membership update on an already connected socket.
  if (state.conn === 'online') void refreshConversations().catch(e => { if (!unreachable(e)) notice(errText(e)) })
}

function openPending() {
  const target = pendingOpen
  if (!target || !state.convs.has(target.convId)) return
  pendingOpen = undefined
  set({ thread: undefined, membersOpen: false })
  void openMessage(target)
}

async function onConnected() {
  set({ streams: new Map() }) // deltas sent while we were away are gone; finals come with Sync
  flushOutbox(true) // what people typed goes first; encrypted messages need the current group state below
  try {
    await refreshAccount()
    await refreshBlocks().catch(() => {}) // an older server may not support personal blocks
    await refreshConversations()
    // catch up the timelines we hold; far-behind ones reload their newest page instead
    const ids = [...state.timelines.keys()]
    await Promise.all(ids.map(id => catchUp(id)))
    void maintainE2ee()
    if (restoreOnConnect && !state.convId && !state.panel && state.wsId) restoreView(state.wsId)
    restoreOnConnect = false
    flushOutbox()
    void subscribePresence()
    // register this device for pushes on every start: cheap and idempotent (GUIDE 5)
    if (!state.pushRegistered && platform.push.permission() === 'granted') void enablePush(false)
    void loadNotificationSettings()
  } catch (e) {
    if (!unreachable(e)) notice(t('Sync failed: {error}', { error: errText(e) }))
  }
}

const isOffline = (e: unknown) => e instanceof ApiError && e.code === Error_Code.CODE_UNSPECIFIED
/** Network failure, or a proxy in front of a server that is down. */
const unreachable = (e: unknown) => isOffline(e) || (e instanceof ApiError && e.status >= 500)

async function request(op: Op): Promise<ServerFrame['body']> {
  if (!socket) throw new ApiError(Error_Code.CODE_UNSPECIFIED, 'offline')
  return (await socket.request(op)).body
}

async function refreshConversations() {
  const all: Conversation[] = []
  let cursor = ''
  do {
    const b = await request({ case: 'listConversations', value: { workspaceId: 0n, cursor, limit: 500 } })
    if (b.case !== 'conversations') break
    all.push(...b.value.conversations)
    cursor = b.value.nextCursor
  } while (cursor)
  const convs = new Map(all.map(c => [key(c.id), c]))
  // conversations we no longer have: drop them locally
  for (const id of state.convs.keys()) if (!convs.has(id)) void db?.deleteConv(id)
  for (const k of state.drafts.keys()) if (!convs.has(k.split(':')[0])) state.drafts.delete(k)
  const timelines = new Map([...state.timelines].filter(([id]) => convs.has(id)))
  set({ convs, timelines, convId: state.convId && convs.has(state.convId) ? state.convId : undefined })
  openPending()
  await db?.saveConvs(all)
  updateBadge()
}

// ================= timelines

function newTimeline(): Timeline {
  return { events: new Map(), cursor: 0n, oldest: 0n, hasMore: true, loading: false }
}

/** Puts events into a timeline (upsert by seq) and moves the gap-free cursor. Returns the new timeline. */
function addEvents(tl: Timeline, events: Event[]): Timeline {
  const map = new Map(tl.events)
  for (const e of events) {
    // a decrypted event stays decrypted when its ciphertext arrives again (Sync, echo)
    if (e.body.case === 'ciphertext' && map.get(key(e.seq))?.body.case === 'plain') continue
    map.set(key(e.seq), e)
  }
  let { cursor, oldest } = tl
  for (const e of events) if (oldest === 0n || e.seq < oldest) oldest = e.seq
  if (cursor === 0n && oldest !== 0n && !tl.fromStart) cursor = oldest - 1n
  while (map.has(key(cursor + 1n))) cursor++
  return { ...tl, events: map, cursor, oldest }
}

function setTimeline(id: string, tl: Timeline) {
  set({ timelines: withEntry(state.timelines, id, tl) })
}

const FAR_BEHIND = 200n

// Where the user was in each workspace, so switching back (or reloading) reopens it. Per account, in this browser.
type LastView = { convId: string; threadRootSeq?: string }
const lastViewKey = () => `orbits:lastView:${state.me?.id ?? ''}`
function lastViews(): Record<string, LastView> {
  try { return JSON.parse(localStorage.getItem(lastViewKey()) ?? '{}') ?? {} } catch { return {} }
}
function rememberView() {
  const conv = state.convId ? state.convs.get(state.convId) : undefined
  if (!conv) return
  const thread = state.thread?.convId === state.convId ? String(state.thread!.rootSeq) : undefined
  try { localStorage.setItem(lastViewKey(), JSON.stringify({ ...lastViews(), [key(conv.workspaceId)]: { convId: state.convId, threadRootSeq: thread } })) } catch { /* storage full or blocked */ }
}
function restoreView(wsId: string) {
  const v = lastViews()[wsId]
  const conv = v && state.convs.get(v.convId)
  if (!conv || key(conv.workspaceId) !== wsId || conv.archived) return
  void selectConversation(v.convId)
  if (v.threadRootSeq) void openThread(v.convId, BigInt(v.threadRootSeq))
}

export async function selectConversation(id: string) {
  const conv = state.convs.get(id)
  if (conv) {
    if (state.wsId !== key(conv.workspaceId)) void loadMembers(key(conv.workspaceId))
    set({
      convId: id, wsId: key(conv.workspaceId), panel: undefined,
      thread: state.thread?.convId === id ? state.thread : undefined, jump: state.jump?.convId === id ? state.jump : undefined,
    })
    rememberView()
  }
  if (state.timelines.has(id)) {
    void subscribePresence()
    return
  }
  const loading = ensureTimeline(id)
  void subscribePresence()
  await loading.catch(e => { if (!unreachable(e)) notice(errText(e)) })
}

/** Loads a conversation's timeline (cache, then the server) without opening it; E2EE maintenance needs this too. */
async function ensureTimeline(id: string) {
  if (state.timelines.has(id)) return catchUp(id)
  const conv = state.convs.get(id)
  let tl: Timeline = { ...newTimeline(), loading: true, fromStart: !!conv?.e2ee }
  setTimeline(id, tl)
  const cached = (await db?.loadEvents(id)) ?? []
  if (conv?.e2ee) {
    // E2EE timelines are held from the first event: every commit must be applied in order (CG 13)
    tl.hasMore = false
    const plains = (await e2ee?.plaintexts(id)) ?? new Map<bigint, Plain>()
    for (let i = 0; i < cached.length; i++) {
      const p = plains.get(cached[i].seq)
      if (p && cached[i].body.case === 'ciphertext') cached[i] = withPlain(cached[i], p)
    }
  }
  if (cached.length) {
    tl = addEvents(tl, cached)
    tl.hasMore = !conv?.e2ee && tl.oldest > 1n
    setTimeline(id, tl)
  }
  await catchUp(id)
}

/** Brings a held timeline up to the conversation's last_seq: Sync if close, newest page if empty or far behind. */
async function catchUp(id: string) {
  const conv = state.convs.get(id)
  let tl = state.timelines.get(id)
  if (!conv || !tl) return
  if (conv.e2ee) {
    if (conv.lastSeq > tl.cursor) await syncConversations([id])
    await processE2ee(id)
  } else if (tl.events.size === 0 || conv.lastSeq - tl.cursor > FAR_BEHIND) {
    // shortcut: a far-behind cache is dropped and reloaded instead of tracking holes (CG 6 step 4); add hole
    // tracking if users complain about losing scrollback after long offline periods.
    if (tl.events.size) await db?.clearEvents(id)
    const b = await request({ case: 'getHistory', value: { conversationId: conv.id, beforeSeq: 0n, limit: 50 } })
    if (b.case !== 'events') return
    tl = { ...addEvents(newTimeline(), b.value.events), hasMore: b.value.hasMore }
    setTimeline(id, tl)
    afterEvents(b.value.events)
  } else if (conv.lastSeq > tl.cursor) {
    await syncConversations([id])
  }
  const cur = state.timelines.get(id)
  if (cur?.loading) setTimeline(id, { ...cur, loading: false })
}

async function syncConversations(ids: string[]) {
  for (let round = 0; round < 20; round++) {
    const cursors = ids.flatMap(id => {
      const tl = state.timelines.get(id)
      return tl ? [{ conversationId: BigInt(id), lastSeq: tl.cursor }] : []
    })
    if (!cursors.length) return
    const b = await request({ case: 'sync', value: { cursors } })
    if (b.case !== 'events') return
    handleEvents(b.value.events, false)
    if (!b.value.hasMore || b.value.events.length === 0) return
  }
}

// ================= E2EE devices (docs/e2ee-devices.md)

/**
 * After every connect: publish the identity key and KeyPackages, reload the device list of everyone we share an
 * E2EE conversation with, bring each group in line, and ask to join the ones this device is not in yet.
 */
async function maintainE2ee() {
  if (!e2ee) return
  try {
    await e2ee.onConnected()
    const convs = [...state.convs.values()].filter(c => c.e2ee)
    await e2ee.refreshDevices(convs.flatMap(c => c.memberIds))
    // shortcut: loads every E2EE timeline on connect; fine for tens of conversations, page it beyond that
    for (const c of convs) {
      const id = key(c.id)
      await ensureTimeline(id).catch(() => {})
      if (await e2ee.bootstrap(c)) await reconcileE2ee(id, !c.memberIds.length)
    }
    // Welcomes are re-sent right after Auth: give them a moment before asking to be added
    later(2000, () => void requestMissingJoins())
    await refreshPending()
  } catch (err) {
    if (!unreachable(err)) console.warn('e2ee maintenance', err)
  }
}

async function requestMissingJoins() {
  if (!e2ee) return
  const waiting: string[] = []
  for (const c of state.convs.values()) {
    const id = key(c.id)
    if (c.e2ee && !(await e2ee.hasGroup(id))) { waiting.push(id); void e2ee.requestJoin(id) }
  }
  set({ e2eeWaiting: waiting })
}

/** Reconcile, retrying once after catching up when another member's commit landed first. */
async function reconcileE2ee(id: string, refresh = false) {
  if (!e2ee) return
  for (let attempt = 0; attempt < 2; attempt++) {
    await catchUp(id).catch(() => {})
    try { await e2ee.reconcile(id, refresh); break } catch (err) {
      if (attempt > 0 || !(err instanceof ApiError && err.code === Error_Code.EPOCH_CONFLICT)) { console.warn('reconcile', err); break }
    }
  }
  await refreshPending()
}

async function refreshPending() {
  if (!e2ee) return
  const ids = [...state.convs.values()].filter(c => c.e2ee).map(c => key(c.id))
  set({ e2eePending: await e2ee.pendingDevices(ids) })
}

export const encryptionMembers = (c: Conversation) => e2ee?.membersOf(c) ?? c.memberIds

/** The E2EE conversations a user is in with us. */
const sharedE2ee = (userId: bigint) => [...state.convs.values()].filter(c => c.e2ee && encryptionMembers(c).includes(userId)).map(c => key(c.id))

/**
 * For the service worker's push: this tab owns the MLS state, so it decrypts the event (it gets it anyway) and
 * answers with one line, null for nothing to show, undefined when it cannot tell (CG 12).
 */
async function textForPush(convId: string, seq: bigint): Promise<string | null | undefined> {
  if (!e2ee) return undefined
  await ensureTimeline(convId).catch(() => {})
  for (let i = 0; i < 25; i++) {
    const e = state.timelines.get(convId)?.events.get(key(seq))
    if (e?.body.case === 'plain') {
      const k = e.body.value.kind
      if (k.case !== 'message') return null
      return k.value.content?.text || (k.value.content?.attachments.length ? t('📎 Attachment') : null)
    }
    await new Promise(r => setTimeout(r, 200))
    if (i === 5) await catchUp(convId).catch(() => {}) // the push may come before the WebSocket event
  }
  return undefined
}

/** Safety numbers to show: each user's number and whether it matches the one confirmed earlier. */
export async function safetyInfo(userIds: bigint[]) {
  if (!e2ee) return []
  await e2ee.refreshDevices(userIds)
  return Promise.all(userIds.map(async userId => ({
    userId, number: await e2ee!.safetyNumber(userId), status: await e2ee!.verification(userId), devices: e2ee!.devicesOf(userId).length,
  })))
}

/** The user compared this number with the other person: approve their current devices and add them. */
export async function confirmSafetyNumber(userId: bigint) {
  if (!e2ee) return
  await e2ee.markVerified(userId)
  for (const id of sharedE2ee(userId)) await reconcileE2ee(id)
  await refreshPending()
}

export function openSafety(convId?: string) { set({ panel: 'safety', safetyConv: convId ?? state.convId, convId: undefined, thread: undefined }) }

/** Runs the gap-free part of an E2EE timeline through MLS and shows the plaintexts. */
async function processE2ee(id: string) {
  const conv = state.convs.get(id)
  const tl = state.timelines.get(id)
  if (!e2ee || !conv?.e2ee || !tl) return
  const events = [...tl.events.values()].filter(e => e.seq <= tl.cursor)
  const { plains, membership, commits } = await e2ee.process(id, events)
  if (membership) {
    e2ee.forgetMembers(id)
    void reconcileE2ee(id)
  } else if (commits) void refreshPending() // a device may have been added by someone else
  if (plains.size === 0) return
  const cur = state.timelines.get(id)
  if (!cur) return
  const map = new Map(cur.events)
  for (const [seq, p] of plains) {
    const e = map.get(key(seq))
    if (!e || e.body.case !== 'ciphertext') continue
    map.set(key(seq), withPlain(e, p))
    maybeNotify(id, withPlain(e, p))
  }
  setTimeline(id, { ...cur, events: map })
}

export async function loadOlder(id: string) {
  const conv = state.convs.get(id)
  const tl = state.timelines.get(id)
  if (!conv || !tl || tl.loading || !tl.hasMore || tl.oldest === 0n) return
  setTimeline(id, { ...tl, loading: true })
  try {
    const b = await request({ case: 'getHistory', value: { conversationId: conv.id, beforeSeq: tl.oldest, limit: 50 } })
    if (b.case !== 'events') return
    const cur = state.timelines.get(id) ?? tl
    setTimeline(id, { ...addEvents(cur, b.value.events), hasMore: b.value.hasMore, loading: false })
    afterEvents(b.value.events)
  } catch (e) {
    const cur = state.timelines.get(id)
    if (cur) setTimeline(id, { ...cur, loading: false })
    if (!unreachable(e)) notice(errText(e))
  }
}

const gapTimers = new Map<string, number>()

/** Events from Sync or live pushes (CG 6). Live events also move previews and unread counts. */
function handleEvents(events: Event[], live: boolean) {
  let convs = state.convs
  let timelines = state.timelines
  let needsRefresh = false
  let jump = state.jump
  const changedConvs: Conversation[] = []
  const gaps = new Set<string>()
  for (const e of events) {
    const id = key(e.conversationId)
    const conv = convs.get(id)
    if (!conv) { needsRefresh = true; continue }
    const moderatedSeq = e.body.case === 'redacted' && e.body.value.moderationReason ? e.body.value.targetSeq : 0n
    if (moderatedSeq) {
      needsRefresh = true // the wiped message no longer contributes to previews or unread counts
      if (jump?.convId === id && jump.events?.has(key(moderatedSeq))) jump = { ...jump, events: withEntry(jump.events, key(e.seq), e) }
    }
    if (live && e.seq > conv.lastSeq) {
      const c = create(ConversationSchema, { ...conv, lastSeq: e.seq, lastActivityAt: e.createdAt })
      if (moderatedSeq && c.lastMessage?.seq === moderatedSeq) c.lastMessage = undefined
      // shortcut: a ciphertext from someone else counts as unread before we know what it is (could be a reaction);
      // ReadState and the next ListConversations correct it, since the server counts with counts_as_unread
      if (isTopLevelMessage(e) || (e.body.case === 'ciphertext' && e.senderId !== state.me?.id)) {
        c.lastMessage = e
        if (e.senderId !== state.me?.id) {
          c.unreadCount++
          const k = e.body.case === 'plain' && e.body.value.kind.case === 'message' ? e.body.value.kind.value : undefined
          const mentioned = k?.content?.mentions.some(m =>
            (m.target.case === 'userId' && m.target.value === state.me?.id) || m.target.case === 'channel')
          if (mentioned) c.mentionCount++
        }
      }
      convs = withEntry(convs, id, c)
      changedConvs.push(c)
    }
    const tl = timelines.get(id)
    if (tl) {
      const next = addEvents(tl, [e])
      timelines = withEntry(timelines, id, next)
      if (next.cursor < e.seq) gaps.add(id)
    }
  }
  // a stored message with a stream_id is the final form of a live bubble (CG 14)
  let streams = state.streams
  for (const e of events) {
    const k = e.body.case === 'plain' && e.body.value.kind.case === 'message' ? e.body.value.kind.value.streamId : 0n
    if (k !== 0n) streams = without(streams, `${key(e.conversationId)}:${k}`)
  }
  set({ convs, timelines, streams, jump })
  void db?.saveConvs(changedConvs)
  afterEvents(events.filter(e => state.timelines.has(key(e.conversationId))))
  if (live) updateBadge()
  if (needsRefresh) void refreshConversations().catch(() => {})
  for (const id of new Set(events.map(e => key(e.conversationId)))) {
    if (state.convs.get(id)?.e2ee) void processE2ee(id).catch(err => console.warn('e2ee', err))
  }
  if (live) for (const e of events) if (!state.convs.get(key(e.conversationId))?.e2ee) maybeNotify(key(e.conversationId), e)
  // an earlier event may still be in flight (D4): wait briefly, then Sync the gap
  for (const id of gaps) {
    if (gapTimers.has(id)) continue
    gapTimers.set(id, window.setTimeout(() => {
      gapTimers.delete(id)
      const tl = state.timelines.get(id)
      const conv = state.convs.get(id)
      if (tl && conv && conv.lastSeq > tl.cursor) void syncConversations([id]).catch(() => {})
    }, 800))
  }
}

/** Persists events and settles outbox entries whose echo arrived. */
function afterEvents(events: Event[]) {
  if (!events.length) return
  void db?.saveEvents(events)
  const mine = new Set(events.filter(e => e.senderDeviceId === state.deviceId && e.clientMsgId !== 0n).map(e => key(e.clientMsgId)))
  if (!mine.size) return
  const done = state.outbox.filter(o => mine.has(o.id))
  if (!done.length) return
  done.forEach(o => void db?.deleteOutbox(o.id))
  set({ outbox: state.outbox.filter(o => !mine.has(o.id)) })
}

// ================= sending (CG 8)

type Draft = Omit<OutboxItem, 'id' | 'createdAt' | 'state'>

async function enqueue(draft: Draft) {
  const item: OutboxItem = { ...draft, id: key(randomU64()), createdAt: Date.now(), state: 'pending' }
  await db?.putOutbox(item) // before the first attempt, so a retry reuses the id
  set({ outbox: [...state.outbox, item] })
  void trySend(item)
}

const toMentions = (text: string, picks: Pick[]): OutboxItem['mentions'] =>
  buildMentions(text, picks).map(m => ({
    offset: m.offset, length: m.length,
    ...(m.target.case === 'userId' || m.target.case === 'channelId'
      ? { [m.target.case]: key(m.target.value) } : { [m.target.case]: true }),
  }))

export async function sendMessage(convId: string, text: string, picks: Pick[] = [], threadRootSeq?: bigint, attachments: OutboxAttachment[] = []) {
  stopTyping(convId)
  if (!threadRootSeq && state.jump?.convId === convId) set({ jump: undefined }) // show where the message goes
  const thread = threadRootSeq ? key(threadRootSeq) : undefined
  const q = state.quoting
  const replyToSeq = q && q.convId === convId && q.thread === thread ? q.seq : undefined
  if (replyToSeq) set({ quoting: undefined })
  await enqueue({
    convId, kind: 'message', text, mentions: toMentions(text, picks), threadRootSeq: thread, replyToSeq,
    workspaceAnswersSince: agreedAnswersSince(convId)?.toString(),
    attachments: attachments.length ? attachments : undefined,
  })
}

/** ORB-49: the next message sent where `thread` is (undefined: the main timeline) quotes this one. */
export function quoteMessage(convId: string, seq: bigint, thread?: bigint) {
  set({ quoting: { convId, seq: key(seq), thread: thread ? key(thread) : undefined } })
}
export function clearQuote() { set({ quoting: undefined }) }

/** ORB-49: a shareable link to one message on this server. */
export const messageLink = (convId: string, seq: bigint, thread?: bigint) =>
  platform.appLink(messageLinkPath({ convId, seq: key(seq), thread: thread ? key(thread) : undefined }))

/** Opens a message: jumps to it, or to its thread root and opens the thread. */
export async function openMessage(target: OpenTarget) {
  if (!state.convs.has(target.convId)) return notice(t('You cannot open this message.'))
  if (target.thread) {
    await jumpTo(target.convId, BigInt(target.thread))
    if (state.convId === target.convId && state.jump?.seq === BigInt(target.thread)) await openThread(target.convId, BigInt(target.thread))
  } else if (target.seq) await jumpTo(target.convId, BigInt(target.seq))
  else await selectConversation(target.convId)
}

/** A link in a message: true when it points to a message on this server and the app opened it in place. */
export function openMessageLink(href: string): boolean {
  const l = parseMessageLink(href, new URL(platform.appLink('/')).origin)
  if (!l) return false
  void openMessage(l)
  return true
}

/** Edits keep text and mentions only; attachments cannot change (CG 8). */
export async function editMessage(convId: string, seq: bigint, text: string, picks: Pick[]) {
  await enqueue({ convId, kind: 'edit', text, mentions: toMentions(text, picks), targetSeq: key(seq) })
}

export async function deleteMessage(convId: string, seq: bigint) {
  await enqueue({ convId, kind: 'delete', text: '', targetSeq: key(seq) })
}

export async function moderateMessage(convId: string, seq: bigint, moderationReason: string) {
  try {
    await request({ case: 'redact', value: { conversationId: BigInt(convId), seq, moderationReason } })
  } catch (e) { notice(errText(e)) }
}

/** Any member may stop an agent's reply; the agent may still store the partial answer. */
export async function stopStream(st: Stream) {
  try {
    await request({ case: 'streamCancel', value: { conversationId: BigInt(st.convId), streamId: st.streamId } })
  } catch (e) {
    notice(errText(e))
  }
}

/** A click on a bot's button or select (CG 14). The server checks the action exists; the bot reacts to it. */
export async function invokeAction(convId: string, seq: bigint, actionId: string, value: string) {
  await enqueue({ convId, kind: 'action', text: '', targetSeq: key(seq), actionId, value })
}

export async function react(convId: string, seq: bigint, emoji: string, removed: boolean) {
  await enqueue({ convId, kind: 'reaction', text: '', targetSeq: key(seq), emoji, removed })
}

function plainOf(o: OutboxItem): MessageInitShape<typeof PlainSchema> {
  const content = () => ({
    text: o.text,
    // in E2EE the server never sees this: name, type and size travel encrypted, next to each file's key
    attachments: (o.attachments ?? []).map(a => ({
      uploadId: BigInt(a.uploadId), width: a.width, height: a.height, blurhash: a.blurhash, sha256: a.sha256,
      thumbnailUploadId: a.thumbnailUploadId ? BigInt(a.thumbnailUploadId) : 0n,
      ...(a.key ? { name: a.name, mime: a.mime, size: BigInt(a.size), key: a.key } : {}),
    })),
    mentions: (o.mentions ?? []).map(m => ({
      offset: m.offset, length: m.length,
      target: m.userId ? { case: 'userId' as const, value: BigInt(m.userId) }
        : m.channelId ? { case: 'channelId' as const, value: BigInt(m.channelId) }
          : m.channel ? { case: 'channel' as const, value: true } : { case: 'here' as const, value: true },
    })),
  })
  const target = BigInt(o.targetSeq ?? '0')
  switch (o.kind ?? 'message') {
    case 'edit': return { kind: { case: 'edit', value: { targetSeq: target, content: content() } } }
    case 'delete': return { kind: { case: 'delete', value: { targetSeq: target } } }
    case 'reaction': return { kind: { case: 'reaction', value: { targetSeq: target, emoji: o.emoji, removed: o.removed } } }
    case 'action': return { kind: { case: 'action', value: { targetSeq: target, actionId: o.actionId, value: o.value } } }
    default: return { kind: { case: 'message', value: { content: content(), threadRootSeq: BigInt(o.threadRootSeq ?? '0'),
      replyToSeq: BigInt(o.replyToSeq ?? '0'), workspaceAnswersSince: BigInt(o.workspaceAnswersSince ?? '0') } } }
  }
}

function updateOutbox(id: string, patch: Partial<OutboxItem>) {
  const item = state.outbox.find(o => o.id === id)
  if (!item) return
  const next = { ...item, ...patch }
  void db?.putOutbox(next)
  set({ outbox: state.outbox.map(o => (o.id === id ? next : o)) })
}

function flushOutbox(plainOnly = false) {
  state.outbox.filter(o => o.state === 'pending' && !(plainOnly && state.convs.get(o.convId)?.e2ee !== false)).forEach(o => void trySend(o))
}

async function trySend(item: OutboxItem) {
  if (state.conn !== 'online') return // sent on the next connect
  const conv = state.convs.get(item.convId)
  if (!conv) return // Without metadata we can't tell whether the queued payload requires encryption.
  updateOutbox(item.id, { state: 'sending', error: undefined })
  try {
    let body: MessageInitShape<typeof SendSchema>['body']
    let countsAsUnread = false
    let uploadIds: bigint[] = []
    if (conv?.e2ee) {
      // E2EE: the server gets an MLS message for the current epoch, plus one bit: is this a top-level message (CG 13)
      if (!e2ee) throw new ApiError(Error_Code.INVALID, state.e2eeBlocked ? t('Another tab handles encrypted conversations') : t('Encryption is not available'))
      const sealed = await e2ee.seal(item.convId, BigInt(item.id), create(PlainSchema, plainOf(item)))
      body = { case: 'ciphertext', value: sealed }
      countsAsUnread = (item.kind ?? 'message') === 'message' && !item.threadRootSeq
      // the server cannot read the attachments: these ids bind the uploads to the conversation (CG 9)
      uploadIds = (item.attachments ?? []).flatMap(a => [BigInt(a.uploadId), ...(a.thumbnailUploadId ? [BigInt(a.thumbnailUploadId)] : [])])
    } else {
      body = { case: 'plain', value: plainOf(item) }
    }
    const b = await request({
      case: 'send',
      value: { conversationId: BigInt(item.convId), clientMsgId: BigInt(item.id), body, countsAsUnread, uploadIds },
    })
    if (b.case !== 'sendResult') return
    if (conv?.e2ee && item.kind === 'delete') void redactDeleted(item.convId, BigInt(item.targetSeq ?? '0'))
    // only new messages are shown while pending; other kinds are done once the server has them
    if ((item.kind ?? 'message') !== 'message') return discardSend(item.id)
    // the live echo may already be here; otherwise wait for it (afterEvents removes the entry)
    const tl = state.timelines.get(item.convId)
    if (tl?.events.has(key(b.value.seq))) afterEvents([tl.events.get(key(b.value.seq))!])
    else updateOutbox(item.id, { state: 'sent' })
  } catch (e) {
    const code = e instanceof ApiError ? e.code : Error_Code.INTERNAL
    if (code === Error_Code.EPOCH_CONFLICT) {
      // a commit landed first: apply it, then encrypt again for the new epoch
      updateOutbox(item.id, { state: 'pending' })
      await catchUp(item.convId).catch(() => {})
      const o = state.outbox.find(x => x.id === item.id)
      if (o?.state === 'pending') later(300, () => void trySend(o))
      return
    }
    if (code === Error_Code.INVALID || code === Error_Code.FORBIDDEN || code === Error_Code.NOT_FOUND) {
      if ((item.kind ?? 'message') !== 'message') {
        discardSend(item.id)
        return notice(t('The request was refused: {error}', { error: errText(e) }))
      }
      updateOutbox(item.id, { state: 'failed', error: errText(e) })
    } else {
      updateOutbox(item.id, { state: 'pending' })
      if (state.conn === 'online') later(2000, () => { const o = state.outbox.find(x => x.id === item.id); if (o?.state === 'pending') void trySend(o) })
    }
  }
}

/**
 * E2EE delete: the encrypted MessageDeleted says what it means; Redact makes the server forget the ciphertext and
 * its files (CG 13). Our own edits of the message are ciphertexts too, so they go as well.
 */
async function redactDeleted(convId: string, target: bigint) {
  const tl = state.timelines.get(convId)
  const edits = [...(tl?.events.values() ?? [])].filter(e =>
    e.senderId === state.me?.id && e.body.case === 'plain' && e.body.value.kind.case === 'edit' && e.body.value.kind.value.targetSeq === target)
  for (const seq of [target, ...edits.map(e => e.seq)]) {
    await request({ case: 'redact', value: { conversationId: BigInt(convId), seq } })
      .catch(e => { if (!(e instanceof ApiError && e.code === Error_Code.FORBIDDEN)) notice(t('Could not delete the ciphertext on the server: {error}', { error: errText(e) })) })
  }
}

export function retrySend(id: string) {
  const o = state.outbox.find(x => x.id === id)
  if (!o) return
  updateOutbox(id, { state: 'pending' })
  void trySend({ ...o, state: 'pending' })
}

export function discardSend(id: string) {
  void db?.deleteOutbox(id)
  set({ outbox: state.outbox.filter(o => o.id !== id) })
}

// ================= read state (CG 10)

export const BATCH_READ_MEMBERS = 50
const readTimers = new Map<string, { timer: number; seq: bigint; batch: boolean }>()

/** Called by the UI when the newest message of an open conversation is visible and the app is active. */
export function markRead(convId: string) {
  const conv = state.convs.get(convId)
  if (!conv || conv.lastSeq <= conv.lastReadSeq || state.conn !== 'online' || !platform.isActive()) return
  const batch = conv.memberCount >= BATCH_READ_MEMBERS
  if (batch && ((state.timelines.get(convId)?.cursor ?? 0n) < conv.lastSeq || state.e2eeWaiting.includes(convId))) return
  const pending = readTimers.get(convId)
  if (pending?.batch === batch) { pending.seq = conv.lastSeq; return }
  if (pending) clearTimeout(pending.timer)
  const timer = window.setTimeout(() => sendRead(convId), batch ? 10_000 : 1000)
  readTimers.set(convId, { timer, seq: conv.lastSeq, batch })
}

export function flushBatchedRead(id: string) {
  if (readTimers.get(id)?.batch) sendRead(id)
}

function sendRead(id: string) {
  const pending = readTimers.get(id)
  if (!pending) return
  clearTimeout(pending.timer)
  readTimers.delete(id)
  const c = state.convs.get(id)
  if (!c || !socket || state.conn !== 'online' || (!pending.batch && !platform.isActive())) return
  const seq = pending.seq
  if (seq <= c.lastReadSeq || state.e2eeWaiting.includes(id)) return
  socket.fire({ case: 'markRead', value: { conversationId: c.id, seq } })
  if (seq < c.lastSeq) return // Wait for the server's remaining unread count.
  platform.clearNotifications(`c:${id}`)
  const next = create(ConversationSchema, { ...c, lastReadSeq: seq, unreadCount: 0, mentionCount: 0 })
  set({ convs: withEntry(state.convs, id, next) })
  void db?.saveConvs([next])
  updateBadge()
}

/** ORB-44: reading a thread's newest reply drops its mentions from the badge; the conversation's read mark stays. */
const threadReads = new Map<string, bigint>()
export function markThreadRead(convId: string, rootSeq: bigint, seq: bigint) {
  const conv = state.convs.get(convId)
  const k = threadKey(convId, rootSeq)
  if (!conv || conv.e2ee || seq <= 0n || state.conn !== 'online' || !platform.isActive() || (threadReads.get(k) ?? 0n) >= seq) return
  threadReads.set(k, seq)
  socket?.fire({ case: 'markRead', value: { conversationId: conv.id, seq, threadRootSeq: rootSeq } })
}

let badgeTimer: number | undefined
/** The server counts the badge in the user's badge mode (ORB-44); ask it after anything that may change the count. */
function updateBadge() {
  if (badgeTimer !== undefined) return
  badgeTimer = window.setTimeout(async () => {
    badgeTimer = undefined
    if (!state.me) return
    try {
      platform.setBadge((await rest('GET', '/v1/notifications/badge', BadgeCountSchema)).count)
    } catch {
      let n = 0
      for (const c of state.convs.values()) n += c.unreadCount
      platform.setBadge(n)
    }
  }, 300)
}

// ================= typing and presence (CG 11)

const typingSent = new Map<string, number>()

export function typing(convId: string) {
  const now = Date.now()
  if (now - (typingSent.get(convId) ?? 0) < 3000) return
  typingSent.set(convId, now)
  socket?.fire({ case: 'typing', value: { conversationId: BigInt(convId), kind: Typing_Kind.TYPING } })
}

export function stopTyping(convId: string) {
  if (!typingSent.has(convId)) return
  typingSent.delete(convId)
  socket?.fire({ case: 'typing', value: { conversationId: BigInt(convId), kind: Typing_Kind.STOPPED } })
}

function expireTyping() {
  const now = Date.now()
  let changed = false
  const next: State['typing'] = new Map()
  for (const [c, users] of state.typing) {
    const live = new Map([...users].filter(([, t]) => t.exp > now))
    if (live.size !== users.size) changed = true
    if (live.size) next.set(c, live)
  }
  if (changed) set({ typing: next })
}

/** Reading a focused window counts as active. SharedConnection deduplicates votes. */
function presenceActivity(active: boolean) {
  const status = active ? PresenceStatus.ONLINE : PresenceStatus.AWAY
  socket?.fire({ case: 'setPresence', value: { status } })
}

/** Users on screen: the open conversation's members and the current workspace's DM partners (at most 500). */
async function subscribePresence() {
  if (state.conn !== 'online') return
  const ids = new Set<bigint>()
  const open = state.convId ? state.convs.get(state.convId) : undefined
  open?.memberIds.forEach(i => ids.add(i))
  for (const c of state.convs.values()) {
    if (c.kind === Conversation_Kind.DM && key(c.workspaceId) === state.wsId) c.memberIds.forEach(i => ids.add(i))
  }
  try {
    const b = await request({ case: 'subscribePresence', value: { userIds: [...ids].slice(0, 500) } })
    if (b.case === 'presences') {
      const presence = new Map(state.presence)
      b.value.presences.forEach(p => presence.set(key(p.userId), p.status))
      set({ presence })
    }
  } catch { /* best effort */ }
}

// ================= pushes

function onPush(f: ServerFrame) {
  const b = f.body
  switch (b.case) {
    case 'events': return handleEvents(b.value.events, true)
    case 'typing': {
      const t = b.value
      if (t.userId === state.me?.id) return
      const c = key(t.conversationId)
      const users = new Map(state.typing.get(c))
      if (t.kind === Typing_Kind.STOPPED) users.delete(key(t.userId))
      else users.set(key(t.userId), { exp: Date.now() + 6000, kind: t.kind, thread: t.threadRootSeq })
      return set({ typing: withEntry(state.typing, c, users) })
    }
    case 'presence':
      return set({ presence: withEntry(state.presence, key(b.value.userId), b.value.status) })
    case 'mlsWelcome': {
      if (!e2ee) return
      void e2ee.onWelcome(b.value).then(async convId => {
        if (!convId) return
        set({ e2eeWaiting: state.e2eeWaiting.filter(x => x !== convId) })
        await (state.timelines.has(convId) ? processE2ee(convId) : ensureTimeline(convId))
        if (state.convs.get(convId)?.memberIds.length === 0) await reconcileE2ee(convId)
      }).catch(err => notice(t('Could not join the encrypted conversation: {error}', { error: errText(err) })))
      return
    }
    case 'deviceAdded': {
      const v = b.value
      e2ee?.deviceAdded(v.userId, v.deviceId, v.signatureKey)
      for (const id of sharedE2ee(v.userId)) void reconcileE2ee(id)
      return void refreshPending()
    }
    case 'deviceRemoved': {
      const v = b.value
      e2ee?.deviceRemoved(v.userId, v.deviceId)
      for (const id of sharedE2ee(v.userId)) void reconcileE2ee(id)
      return void refreshPending()
    }
    case 'joinRequested': {
      const v = b.value
      if (v.deviceId === state.deviceId) return // our own request
      return void reconcileE2ee(key(v.conversationId), true)
    }
    case 'streamStart': {
      const v = b.value
      const conv = key(v.conversationId)
      // the agent is answering now: its "thinking" indicator is replaced by the bubble
      const users = state.typing.get(conv)
      const typing = users?.has(key(v.senderId)) ? withEntry(state.typing, conv, without(users, key(v.senderId))) : state.typing
      return set({
        typing,
        streams: withEntry(state.streams, `${conv}:${v.streamId}`, { convId: conv, streamId: v.streamId, senderId: v.senderId, threadRootSeq: v.threadRootSeq, text: '' }),
      })
    }
    case 'streamDelta': {
      const v = b.value
      const k = `${key(v.conversationId)}:${v.streamId}`
      const st = state.streams.get(k)
      // deltas of a stream that started before we connected are dropped: we show its final message (CG 14)
      if (!st || v.body.case !== 'text') return
      return set({ streams: withEntry(state.streams, k, { ...st, text: st.text + v.body.value }) })
    }
    case 'streamCancel': {
      const v = b.value
      const k = `${key(v.conversationId)}:${v.streamId}`
      const st = state.streams.get(k)
      if (!st) return
      return set({ streams: withEntry(state.streams, k, { ...st, ended: v.userId === 0n ? 'died' : 'stopped' }) })
    }
    case 'readState': {
      const r = b.value
      const c = state.convs.get(key(r.conversationId))
      if (!c) return
      if (r.userId !== state.me?.id && c.memberCount >= BATCH_READ_MEMBERS) return
      if (r.userId === state.me?.id && r.lastReadSeq < c.lastReadSeq) return
      if (r.userId === state.me?.id && !r.unreadCount) platform.clearNotifications(`c:${key(c.id)}`)
      const next = r.userId === state.me?.id
        ? create(ConversationSchema, { ...c, lastReadSeq: r.lastReadSeq, unreadCount: r.unreadCount, mentionCount: r.unreadCount ? c.mentionCount : 0 })
        : create(ConversationSchema, { ...c, memberLastReadSeq: { ...c.memberLastReadSeq, [key(r.userId)]: r.lastReadSeq } })
      set({ convs: withEntry(state.convs, key(c.id), next) })
      void db?.saveConvs([next])
      return r.userId === state.me?.id ? platform.setBadge(r.badge) : undefined
    }
    case 'messageStyleChanged':
      return applyMessageStyle(key(b.value.conversationId), b.value.style)
    case 'threadReadState': {
      const r = b.value
      const c = state.convs.get(key(r.conversationId))
      if (c) {
        const next = create(ConversationSchema, { ...c, mentionCount: r.mentionCount })
        set({ convs: withEntry(state.convs, key(c.id), next) })
        void db?.saveConvs([next])
      }
      return platform.setBadge(r.badge)
    }
    case 'conversationUpdated': {
      const u = b.value.conversation
      if (!u) return
      return upsertConversation(u)
    }
    case 'conversationRemoved': {
      return dropConversation(key(b.value.conversationId))
    }
    case 'profileUpdated': {
      const ws = key(b.value.workspaceId)
      const m = state.members.get(ws)?.get(key(b.value.userId))
      if (!m) return
      const next = create(MemberSchema, { ...m, profile: b.value.profile })
      return set({ members: withEntry(state.members, ws, withEntry(state.members.get(ws)!, key(b.value.userId), next)) })
    }
    case 'workspaceMemberJoined': {
      const m = b.value.member
      const ws = key(b.value.workspaceId)
      if (m?.user?.id === state.me?.id) return void refreshWorkspaces()
      if (m?.user && state.members.has(ws)) set({ members: withEntry(state.members, ws, withEntry(state.members.get(ws)!, key(m.user.id), m)) })
      if (m?.user?.isAgent) void loadAgentChats(ws)
      return
    }
    case 'workspaceMemberLeft':
      if (b.value.userId === state.me?.id) return void refreshWorkspaces()
      if (state.members.get(key(b.value.workspaceId))?.get(key(b.value.userId))?.user?.isAgent) void loadAgentChats(key(b.value.workspaceId))
      return
    case 'workspaceUpdated':
      void refreshWorkspaces().catch(e => notice(e instanceof Error ? e.message : String(e)))
      return
    case 'workspaceRemoved':
      return void refreshWorkspaces()
    default:
      // unknown or not-yet-handled pushes (streams, MLS) are ignored (CG 1)
      return
  }
}

/** Merges a conversation from a push or a management response; viewer-specific fields are not in those: keep ours. */
function upsertConversation(u: Conversation, viewerFields = false) {
  const c = state.convs.get(key(u.id))
  const next = c && !viewerFields
    ? create(ConversationSchema, { ...u, lastReadSeq: c.lastReadSeq, unreadCount: c.unreadCount, mentionCount: c.mentionCount, lastMessage: c.lastMessage, messageStyle: c.messageStyle, lastSeq: c.lastSeq > u.lastSeq ? c.lastSeq : u.lastSeq })
    : u
  set({ convs: withEntry(state.convs, key(u.id), next) })
  if (c?.e2ee && c.memberCount !== next.memberCount && (!c.memberIds.length || !next.memberIds.length)) {
    e2ee?.forgetMembers(key(u.id))
    void reconcileE2ee(key(u.id))
  }
  void db?.saveConvs([next])
  openPending()
  return next
}

/** ORB-50: this user's own message style for a conversation; the server syncs it to their other devices. */
export async function setMessageStyle(convId: string, style: MessageStyle) {
  const b = await request({ case: 'setMessageStyle', value: { conversationId: BigInt(convId), style } })
  if (b.case === 'conversations' && b.value.conversations[0]) applyMessageStyle(convId, b.value.conversations[0].messageStyle)
}

function applyMessageStyle(convId: string, style: MessageStyle) {
  const c = state.convs.get(convId)
  if (!c || c.messageStyle === style) return
  const next = create(ConversationSchema, { ...c, messageStyle: style })
  set({ convs: withEntry(state.convs, convId, next) })
  void db?.saveConvs([next])
}

function dropConversation(id: string) {
  clearTimeout(readTimers.get(id)?.timer)
  readTimers.delete(id)
  for (const k of state.drafts.keys()) if (k.startsWith(`${id}:`)) state.drafts.delete(k)
  e2ee?.forgetMembers(id)
  void db?.deleteConv(id)
  set({
    convs: without(state.convs, id), timelines: without(state.timelines, id),
    convId: state.convId === id ? undefined : state.convId, thread: state.thread?.convId === id ? undefined : state.thread,
  })
}

// ================= threads (CG 7)

export const threadKey = (convId: string, rootSeq: bigint) => `${convId}:${rootSeq}`

export async function openThread(convId: string, rootSeq: bigint) {
  set({ thread: { convId, rootSeq } })
  rememberView()
  const conv = state.convs.get(convId)
  if (!conv || conv.e2ee) return
  const k = threadKey(convId, rootSeq)
  let events = new Map(state.threadEvents.get(k))
  let after = 0n
  try {
    for (let page = 0; page < 20; page++) {
      const b = await request({ case: 'getThread', value: { conversationId: conv.id, rootSeq, afterSeq: after, limit: 500 } })
      if (b.case !== 'events' || b.value.events.length === 0) break
      b.value.events.forEach(e => events.set(key(e.seq), e))
      events = new Map(events)
      set({ threadEvents: withEntry(state.threadEvents, k, events) })
      after = b.value.events[b.value.events.length - 1].seq
      if (!b.value.hasMore && b.value.events.length < 500) break
    }
  } catch (e) {
    if (!unreachable(e)) notice(errText(e))
  }
}

export function closeThread() { set({ thread: undefined }); rememberView() }

// ================= channels, DMs, conversation management

export function openBrowser() { set({ panel: 'browse', convId: undefined, thread: undefined }) }

export async function listChannels(wsId: string, query: string): Promise<Conversation[]> {
  const b = await request({ case: 'listChannels', value: { workspaceId: BigInt(wsId), query, limit: 100 } })
  return b.case === 'conversations' ? b.value.conversations : []
}

export async function joinChannel(id: bigint) {
  const b = await request({ case: 'joinChannel', value: { conversationId: id } })
  if (b.case !== 'conversations' || !b.value.conversations[0]) return
  upsertConversation(b.value.conversations[0], true)
  await selectConversation(key(id))
}

/** Opens the DM with this user, creating it only if none exists (the server does not deduplicate DMs, CG 8). */
// ================= feedback (the server keeps it and relays it to its operator: ORBITS_FEEDBACK_URL)

/** Shown only when Me.feedbackEnabled. Do not attach the active workspace. */
export async function sendFeedback(text: string) {
  try {
    await rest('POST', '/v1/feedback', null, { schema: SendFeedbackSchema, value: {
      text, client: platform.apiBase ? 'desktop' : 'web', clientVersion: APP_VERSION,
    } })
  } catch (e) {
    throw e instanceof ApiError && e.code === Error_Code.RATE_LIMITED ? new Error(t('Too many messages, try again in a minute')) : e
  }
}

/** The workspace's bots (installed apps and custom bots), for the sidebar's Apps section. */
export async function listApps(wsId: string): Promise<User[]> {
  const { bots } = await rest('GET', `/v1/workspaces/${wsId}/bots`, BotsSchema)
  return bots.flatMap(b => (b.user ? [b.user] : []))
}

export async function openDm(wsId: string, userId: bigint, encrypted = false) {
  if (state.blocked.has(userId)) throw new Error(t('Direct messaging is unavailable'))
  const existing = [...state.convs.values()].find(c =>
    c.kind === Conversation_Kind.DM && c.e2ee === encrypted && key(c.workspaceId) === wsId && c.memberIds.includes(userId) &&
    (userId === state.me?.id ? c.memberIds.every(i => i === userId) : true))
  if (existing) return selectConversation(key(existing.id))
  const session = db, workspace = state.wsId
  let created: Conversation | undefined
  if (encrypted) {
    if (!e2ee) throw new Error(t('This tab cannot create encrypted conversations'))
    created = await e2ee.create({ kind: Conversation_Kind.DM, name: '', memberIds: [userId], workspaceId: BigInt(wsId) })
  } else {
    const b = await request({ case: 'createConversation', value: { kind: Conversation_Kind.DM, memberIds: [userId], workspaceId: BigInt(wsId) } })
    created = b.case === 'conversations' ? b.value.conversations[0] : undefined
  }
  if (!created || db !== session) return
  const c = upsertConversation(created, true)
  if (state.wsId === workspace) await selectConversation(key(c.id))
  if (c.e2ee) await reconcileE2ee(key(c.id), true)
}

export async function setTopic(convId: string, topic: string) {
  const b = await request({ case: 'updateConversation', value: { conversationId: BigInt(convId), topic } })
  if (b.case === 'conversations' && b.value.conversations[0]) upsertConversation(b.value.conversations[0])
}

export async function leaveConversation(convId: string) {
  await request({ case: 'removeMember', value: { conversationId: BigInt(convId), userId: state.me!.id } })
  dropConversation(convId)
}

export async function searchMembers(wsId: string, query: string): Promise<Member[]> {
  const { members } = await rest('GET', `/v1/workspaces/${wsId}/members?query=${encodeURIComponent(query)}&limit=8`, MembersSchema)
  // remember them, so names resolve without another fetch
  const known = new Map(state.members.get(wsId))
  members.forEach(m => m.user && known.set(key(m.user.id), m))
  set({ members: withEntry(state.members, wsId, known) })
  return members
}

// ================= push and notification settings (CG 12)

export function setDesktopMuted(muted: boolean) {
  if (!platform.notify || !state.me) return
  const key = `desktopMuted:${state.me.id}`
  if (muted) platform.setItem(key, '1')
  else platform.removeItem(key)
  set({ desktopMuted: muted })
}

/**
 * Where there is no push service (the desktop shell, platform.notify), new messages notify from the WebSocket while
 * the window is not in use, following the notification settings: pause, per-conversation and workspace levels
 * (default: everything in DMs and groups, mentions in channels), hidden previews.
 */
function maybeNotify(convId: string, e: Event) {
  if (!platform.notify || state.desktopMuted || e.senderId === state.me?.id || state.blocked.has(e.senderId)) return
  if (e.body.case !== 'plain' || e.body.value.kind.case !== 'message') return
  if (Date.now() - Number(e.createdAt) > 120_000) return // caught up by a Sync: not news
  if (platform.isActive() && state.convId === convId) return
  const conv = state.convs.get(convId)
  const n = state.notif
  if (!conv || (n && Number(n.pausedUntil) > Date.now()) || inQuietHours(n?.dnd)) return
  const m = e.body.value.kind.value
  const me = state.me?.id
  const mentioned = !!m.content?.mentions.some(x => (x.target.case === 'userId' && x.target.value === me) || x.target.case === 'channel' || x.target.case === 'here')
  const level = n?.conversations[convId] || n?.workspaceDefaults[key(conv.workspaceId)] ||
    (conv.kind === Conversation_Kind.CHANNEL ? NotificationLevel.MENTIONS : NotificationLevel.ALL)
  if (level === NotificationLevel.NOTHING || ((level === NotificationLevel.MENTIONS || m.threadRootSeq) && !mentioned)) return
  const sender = nameOf(state, key(conv.workspaceId), e.senderId)
  const text = m.content?.text || (m.content?.attachments.length ? t('📎 Attachment') : '')
  platform.notify({
    title: conv.kind === Conversation_Kind.CHANNEL ? `${sender} · #${conv.name}` : sender,
    body: (n?.hidePreviews || !text ? t('New message') : text).slice(0, 200),
    tag: `c:${convId}`,
    onClick: () => {
      if (state.me?.id === me) openNotification({ convId, seq: key(e.seq), thread: m.threadRootSeq ? key(m.threadRootSeq) : undefined })
    },
  })
}

/** Subscribes this browser and registers it with the server. `ask` shows the permission prompt (user gesture only). */
export async function enablePush(ask: boolean) {
  const session = db
  if (!session || state.pushBusy || state.pushRegistered) return
  set({ pushBusy: true })
  try {
    if (ask && platform.push.permission() === 'default') await platform.push.requestPermission?.()
    if (db !== session || platform.push.permission() !== 'granted') return
    const { publicKey } = await rest('GET', '/v1/push/vapid-public-key', VapidKeySchema)
    if (db !== session) return
    const sub = await platform.push.subscribe(publicKey)
    if (!sub || db !== session) return
    await rest('PUT', '/v1/devices/current/push', null, {
      schema: PushRegistrationSchema,
      value: { channel: PushRegistration_Channel.WEB_PUSH, address: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
    })
    if (db === session) set({ pushRegistered: true })
  } catch (e) {
    if (db === session && (ask || !unreachable(e))) notice(t('Could not turn on notifications: {error}', { error: errText(e) }))
  } finally {
    if (db === session) set({ push: platform.push.permission(), pushBusy: false })
  }
}

export async function disablePush() {
  await rest('DELETE', '/v1/devices/current/push', null).catch(() => {})
  await platform.push.unsubscribe()
  set({ pushRegistered: false })
}

async function loadNotificationSettings() {
  try { set({ notif: await rest('GET', '/v1/notification-settings', NotificationSettingsSchema) }) } catch { /* shown when opened */ }
}

/** ORB-54: the notification preset picked right after joining; null keeps the server default (mentions and DMs). */
export async function finishJoin(wsId: string, level: NotificationLevel | null) {
  set({ joinedWorkspace: undefined })
  if (level !== null) await updateNotificationSettings({ workspaceDefaults: { [wsId]: level } })
}

export async function updateNotificationSettings(value: MessageInitShape<typeof UpdateNotificationSettingsSchema>) {
  const notif = await rest('PUT', '/v1/notification-settings', NotificationSettingsSchema, { schema: UpdateNotificationSettingsSchema, value })
  set({ notif })
}

/** Small screens: back from a conversation or panel to the list. */
export function closeMain() { set({ convId: undefined, panel: undefined, thread: undefined, jump: undefined, membersOpen: false }) }
export function toggleMembers() { set({ membersOpen: !state.membersOpen }) }

export function openSettings() { set({ panel: 'settings', convId: undefined, thread: undefined }) }
// ================= profile, account, devices (CG 3)

/** This workspace's profile: name, title, avatar (an image upload of yours; 0n clears it). */
export async function updateProfile(wsId: string, v: { displayName?: string; title?: string; avatarUploadId?: bigint }) {
  const m = await rest('PUT', `/v1/workspaces/${wsId}/profile`, MemberSchema, { schema: UpdateProfileSchema, value: v })
  if (m.user) set({ members: withEntry(state.members, wsId, withEntry(state.members.get(wsId) ?? new Map(), key(m.user.id), m)) })
}

export async function updateMe(v: { displayName?: string; locale?: string }) {
  const me = await rest('PUT', '/v1/me', MeSchema, { schema: UpdateMeSchema, value: v })
  const id = me.user ? key(me.user.id) : undefined
  const members = new Map([...state.members].map(([ws, m]) => {
    const mine = id ? m.get(id) : undefined
    return [ws, mine && me.user ? withEntry(m, id!, { ...mine, user: me.user }) : m]
  }))
  set({ me: me.user, account: me, members }) // the sidebar and messages read names from members
  if (v.locale !== undefined) applyLocale(me.locale)
}

export async function changePassword(currentPassword: string, newPassword: string) {
  await rest('PUT', '/v1/me/password', null, { schema: ChangePasswordSchema, value: { currentPassword, newPassword } })
}

export async function resendVerification() {
  await rest('POST', '/v1/me/email/verification', null)
}

export async function deleteAccount(password: string) {
  await rest('DELETE', '/v1/me', null, { schema: DeleteAccountSchema, value: { password } })
  await endSession(t('Your account was deleted.'))
}

export async function listDevices(): Promise<Device[]> {
  return (await rest('GET', '/v1/devices', DevicesSchema)).devices
}

/** Signs a device out remotely (also drops its push registration). */
export async function revokeDevice(id: bigint) {
  await rest('DELETE', `/v1/devices/${id}`, null)
}

/** The avatar upload to show for a user: workspace profile first, then the account's. 0n: none. */
export function avatarOf(s: State, wsId: string | undefined, userId: bigint): bigint {
  const m = wsId ? s.members.get(wsId)?.get(key(userId)) : undefined
  if (m) return m.profile?.avatarUploadId || m.user?.avatarUploadId || 0n
  return s.me?.id === userId ? s.me.avatarUploadId : 0n
}

// ================= search and jumping to a message (CG 7)

export function openSearch() { set({ panel: 'search', convId: undefined, thread: undefined }) }

export async function searchMessages(query: string, wsId: string | undefined, cursor = ''): Promise<SearchResults> {
  const q = new URLSearchParams({ query, limit: '30' })
  if (wsId) q.set('workspace_id', wsId)
  if (cursor) q.set('cursor', cursor)
  return rest('GET', `/v1/search?${q}`, SearchResultsSchema)
}

/** E2EE conversations are never indexed by the server: search what this device has decrypted (held timelines). */
export function searchLocal(query: string, wsId: string | undefined): { convId: string; event: Event; text: string }[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const out: { convId: string; event: Event; text: string }[] = []
  for (const [id, tl] of state.timelines) {
    const conv = state.convs.get(id)
    if (!conv?.e2ee || (wsId && key(conv.workspaceId) !== wsId)) continue
    for (const e of tl.events.values()) {
      const k = e.body.case === 'plain' && e.body.value.kind.case === 'message' ? e.body.value.kind.value : undefined
      const text = k?.content?.text ?? ''
      if (text && words.every(w => text.toLowerCase().includes(w))) out.push({ convId: id, event: e, text })
    }
  }
  return out.sort((a, b) => (a.event.createdAt > b.event.createdAt ? -1 : 1)).slice(0, 50)
}

/** Opens a conversation at a message: scrolls to it if held, else loads the history around it. */
export async function jumpTo(convId: string, seq: bigint) {
  await selectConversation(convId)
  if (state.convId !== convId) return
  const flash = Date.now()
  const tl = state.timelines.get(convId)
  if (!tl || tl.events.has(key(seq))) return set({ jump: { convId, seq, flash, oldest: 0n, hasMore: false, loading: false } })
  set({ jump: { convId, seq, flash, events: new Map(), oldest: 0n, hasMore: false, loading: true } })
  try {
    const b = await request({ case: 'getHistory', value: { conversationId: BigInt(convId), aroundSeq: seq, limit: 60 } })
    if (b.case !== 'events' || state.jump?.flash !== flash || state.convId !== convId) return
    const evs = b.value.events
    const newest = evs.length ? evs[evs.length - 1].seq : 0n
    const cur = state.timelines.get(convId)
    // the window reaches the held timeline: merge it there instead of a separate view
    if (cur && newest + 1n >= cur.oldest) {
      setTimeline(convId, { ...addEvents(cur, evs), hasMore: b.value.hasMore })
      afterEvents(evs)
      return set({ jump: { convId, seq, flash: Date.now(), oldest: 0n, hasMore: false, loading: false } })
    }
    set({ jump: { convId, seq, flash: Date.now(), events: new Map(evs.map(e => [key(e.seq), e])), oldest: evs[0]?.seq ?? 0n, hasMore: b.value.hasMore, loading: false } })
  } catch (e) {
    if (state.jump?.flash !== flash || state.convId !== convId) return
    set({ jump: undefined })
    if (!unreachable(e)) notice(errText(e))
  }
}

export async function loadOlderInJump() {
  const j = state.jump
  if (!j?.events || j.loading || !j.hasMore) return
  set({ jump: { ...j, loading: true } })
  try {
    const b = await request({ case: 'getHistory', value: { conversationId: BigInt(j.convId), beforeSeq: j.oldest, limit: 50 } })
    if (b.case !== 'events' || state.jump?.flash !== j.flash) return
    const events = new Map(j.events)
    b.value.events.forEach(e => events.set(key(e.seq), e))
    set({ jump: { ...j, events, oldest: b.value.events[0]?.seq ?? j.oldest, hasMore: b.value.hasMore, loading: false } })
  } catch {
    if (state.jump?.flash === j.flash) set({ jump: { ...j, loading: false } })
  }
}

export function leaveJump() { set({ jump: undefined }) }

// ================= invites and conversation membership

/** With [emails], the server also mails the link to each address. */
export async function createInvite(wsId: string, maxUses: number, expiresInSeconds: number, emails: string[] = []): Promise<Invite> {
  return rest('POST', `/v1/workspaces/${wsId}/invites`, InviteSchema, { schema: CreateInviteSchema, value: { maxUses, expiresInSeconds, emails } })
}

export async function listInvites(wsId: string): Promise<InviteInfo[]> {
  return (await rest('GET', `/v1/workspaces/${wsId}/invites`, InvitesSchema)).invites
}

export async function revokeInvite(wsId: string, inviteId: string) {
  await rest('DELETE', `/v1/workspaces/${wsId}/invites/${encodeURIComponent(inviteId)}`, null)
}

export const inviteLink = (code: string) => platform.appLink(`/?invite=${encodeURIComponent(code)}`)

/** Adds people; in E2EE conversations this device also adds their devices to the MLS group (CG 13). */
export async function addMembers(convId: string, userIds: bigint[]) {
  const conv = state.convs.get(convId)
  if (conv?.e2ee && !e2ee) throw new Error(t('Another tab handles encrypted conversations'))
  const b = await request({ case: 'addMembers', value: { conversationId: BigInt(convId), userIds } })
  if (b.case === 'conversations' && b.value.conversations[0]) upsertConversation(b.value.conversations[0])
  if (conv?.e2ee) await reconcileE2ee(convId, true) // their devices join the MLS group (CG 13)
}

/** Removes someone (channels:manage). In E2EE conversations the lowest remaining member commits the MLS removal. */
export async function removeMember(convId: string, userId: bigint) {
  await request({ case: 'removeMember', value: { conversationId: BigInt(convId), userId } })
}

export async function updateConversation(convId: string, v: { name?: string; archived?: boolean }) {
  const b = await request({ case: 'updateConversation', value: { conversationId: BigInt(convId), ...v } })
  if (b.case === 'conversations' && b.value.conversations[0]) upsertConversation(b.value.conversations[0])
}

export async function deleteConversation(convId: string) {
  await request({ case: 'deleteConversation', value: { conversationId: BigInt(convId) } })
  dropConversation(convId)
}

/** The user's own chat in this workspace (ORB-52): a GROUP with neither name nor members; the server returns the same one again. */
export async function openSelfChat(wsId: string) {
  const b = await request({ case: 'createConversation', value: { kind: Conversation_Kind.GROUP, workspaceId: BigInt(wsId) } })
  const c = b.case === 'conversations' ? b.value.conversations[0] : undefined
  if (!c) return
  upsertConversation(c, true)
  await selectConversation(key(c.id))
}

/** A group conversation (more than one other person). */
export async function createGroup(wsId: string, userIds: bigint[], encrypted: boolean) {
  let c: Conversation | undefined
  if (encrypted) {
    if (!e2ee) throw new Error(t('This tab cannot create encrypted conversations'))
    c = await e2ee.create({ kind: Conversation_Kind.GROUP, name: '', memberIds: userIds, workspaceId: BigInt(wsId) })
  } else {
    const b = await request({ case: 'createConversation', value: { kind: Conversation_Kind.GROUP, memberIds: userIds, workspaceId: BigInt(wsId) } })
    c = b.case === 'conversations' ? b.value.conversations[0] : undefined
  }
  if (!c) return
  upsertConversation(c, true)
  await selectConversation(key(c.id))
  if (c.e2ee) await reconcileE2ee(key(c.id), true)
}

// ================= workspaces and members

export async function refreshBlocks() {
  const session = db, before = state.blocked
  const blocks = await rest('GET', '/v1/me/blocks', BlockedUsersSchema)
  if (!session || db !== session || state.blocked !== before) return
  set({ blocked: new Map(blocks.users.map(user => [user.id, user])) })
  void session.saveBlocks(blocks).catch(() => {})
}

export async function setUserBlock(id: bigint, block: boolean) {
  const session = db
  const blocks = await rest(block ? 'PUT' : 'DELETE', `/v1/me/blocks/${id}`, BlockedUsersSchema)
  if (!session || db !== session) return
  set({ blocked: new Map(blocks.users.map(user => [user.id, user])) })
  void session.saveBlocks(blocks).catch(() => {})
  if (state.wsId) void loadAgentChats(state.wsId)
}

export function dmBlocked(conv: Conversation, blocked: ReadonlyMap<bigint, User>) {
  return conv.kind === Conversation_Kind.DM && conv.memberIds.some(id => blocked.has(id))
}

/** After (re)connecting: the account and workspace scopes may have changed while we were away. */
async function refreshAccount() {
  const me = await rest('GET', '/v1/me', MeSchema)
  const ws = await rest('GET', '/v1/workspaces', WorkspacesSchema)
  const wsId = ws.workspaces.some(w => key(w.id) === state.wsId) ? state.wsId : ws.workspaces[0] ? key(ws.workspaces[0].id) : undefined
  set({ me: me.user, account: me, serverScopes: me.scopes, workspaces: ws.workspaces, wsId })
  applyLocale(me.locale)
  // profile changes pushed while we were disconnected are not replayed: reload the members we show
  for (const id of new Set([...state.members.keys(), ...(wsId ? [wsId] : [])])) void loadMembers(id)
  void db?.saveAccount(me, ws)
}

export async function refreshWorkspaces() {
  const { workspaces } = await rest('GET', '/v1/workspaces', WorkspacesSchema)
  const wsId = workspaces.some(w => key(w.id) === state.wsId) ? state.wsId : workspaces[0] ? key(workspaces[0].id) : undefined
  set({ workspaces, wsId })
  if (wsId) void loadMembers(wsId)
  if (state.conn === 'online') await refreshConversations().catch(() => {})
}

export function selectWorkspace(id: string) {
  if (state.wsId === id) return
  set({ wsId: id, convId: undefined, thread: undefined, panel: undefined })
  void loadMembers(id)
  void subscribePresence()
  restoreView(id)
}

/** Nothing goes to the external provider unless this person agreed. The server checks it again. */
function agreedAnswersSince(convId: string) {
  const since = workspaceAnswersSince(state.convs.get(convId), state.agentChats)
  return since && externalAnswers(state.agentChats) === 'agreed' ? since : undefined
}

/** One answer per account, for every workspace and device. */
export async function chooseExternalAnswers(agree: boolean) {
  const chats = state.agentChats
  if (!chats) return
  await rest('PUT', '/v1/me', MeSchema, { schema: UpdateMeSchema, value: { externalAnswersProvider: agree ? chats.provider : '' } })
  await loadAgentChats(chats.wsId)
}

let agentRequest = 0
export async function loadAgentChats(wsId: string) {
  if (state.wsId !== wsId) return
  const request = ++agentRequest, session = db
  // Older servers have no directory. Existing agent DMs still work there and offline.
  const response = await rest('GET', `/v1/workspaces/${wsId}/agent-chats`, MembersSchema).catch(() => undefined)
  if (request !== agentRequest || session !== db || state.wsId !== wsId) return
  const known = new Map(state.members.get(wsId)), ids = new Set<bigint>()
  for (const m of response?.members ?? []) {
    if (!m.user?.isAgent || m.user.id <= 0n || m.user.id === state.me?.id) continue
    known.set(key(m.user.id), m)
    ids.add(m.user.id)
  }
  set({ members: withEntry(state.members, wsId, known), agentChats: { wsId, ids: [...ids],
    assistant: response?.workspaceAgentId ?? 0n, answersSince: response?.workspaceAnswersSince ?? 0n,
    provider: response?.workspaceAnswersProvider ?? '', consent: response?.workspaceAnswersConsent ?? AnswersConsent.UNASKED,
    personal: !!response?.personalAgentAllowed, brief: !!response?.workspaceAgentEnabled } })
}

async function loadMembers(wsId: string) {
  const session = db
  const show = (members: Member[]) =>
    set({ members: withEntry(state.members, wsId, new Map(members.filter(m => m.user).map(m => [key(m.user!.id), m]))) })
  try {
    // shortcut: one page of 500 members; page with after_id once workspaces grow beyond that
    const res = await rest('GET', `/v1/workspaces/${wsId}/members?limit=500`, MembersSchema)
    if (session !== db) return
    show(res.members)
    // The server brief and an unused personal grant exist even without a single agent member.
    void loadAgentChats(wsId)
    void db?.saveMembers(wsId, res) // names and avatars when starting offline
  } catch (e) {
    const cached = await session?.loadMembers(wsId)
    if (session !== db) return
    if (cached && !state.members.has(wsId)) show(cached.members)
    if (!unreachable(e)) notice(errText(e))
  }
}

const memberFetches = new Set<string>()

/** Name in workspace context (CG 7): profile name, then display name, then handle. Unknown users are fetched once. */
export function nameOf(s: State, wsId: string | undefined, userId: bigint): string {
  if (wsId && s.agentChats?.wsId === wsId && userId > 0n && userId === s.agentChats.assistant) return t('Workspace agent')
  const m = wsId ? s.members.get(wsId)?.get(key(userId)) : undefined
  if (m) return m.profile?.displayName || m.user?.displayName || m.user?.handle || `#${userId}`
  if (s.me?.id === userId) return s.me.displayName || s.me.handle
  const k = `${wsId}:${userId}`
  if (wsId && s.members.has(wsId) && !memberFetches.has(k)) {
    memberFetches.add(k)
    rest('GET', `/v1/workspaces/${wsId}/members/${userId}`, MemberSchema)
      .then(mm => set({ members: withEntry(state.members, wsId, withEntry(state.members.get(wsId) ?? new Map(), key(userId), mm)) }))
      .catch(() => {})
  }
  return `#${userId}`
}

export async function updateWorkspace(id: bigint, value: MessageInitShape<typeof UpdateWorkspaceSchema>) {
  const w = await rest('PUT', `/v1/workspaces/${id}`, WorkspaceSchema, { schema: UpdateWorkspaceSchema, value })
  set({ workspaces: state.workspaces.map(row => row.id === id ? w : row) })
}

export function discoverWorkspaces(query: string, afterId = 0n) {
  const params = new URLSearchParams({ query, after_id: String(afterId) })
  return rest('GET', `/v1/workspaces/discover?${params}`, WorkspaceDirectorySchema)
}

export async function joinListedWorkspace(id: bigint) {
  await rest('POST', `/v1/workspaces/${id}/join`, WorkspaceSchema)
  await refreshWorkspaces()
  selectWorkspace(key(id))
  set({ joinedWorkspace: key(id) })
}

export async function acceptInvite(code: string) {
  const w = await rest('POST', `/v1/invites/${encodeURIComponent(code.trim())}/accept`, WorkspaceSchema)
  await refreshWorkspaces()
  selectWorkspace(key(w.id))
  set({ joinedWorkspace: key(w.id) })
}

/** A private channel is a named GROUP (ORB-47): not listed or joinable, members are invited. */
export async function createChannel(wsId: string, name: string, topic: string, encrypted: boolean, isPrivate: boolean, memberIds: bigint[]) {
  const kind = isPrivate ? Conversation_Kind.GROUP : Conversation_Kind.CHANNEL
  const channel = { kind, name, topic, memberIds, workspaceId: BigInt(wsId) }
  let c: Conversation | undefined
  if (encrypted) {
    if (!e2ee) throw new Error(t('This tab cannot create encrypted conversations'))
    c = await e2ee.create(channel)
  } else {
    const b = await request({ case: 'createConversation', value: channel })
    c = b.case === 'conversations' ? b.value.conversations[0] : undefined
  }
  if (!c) return
  set({ convs: withEntry(state.convs, key(c.id), c) })
  void db?.saveConvs([c])
  await selectConversation(key(c.id))
  if (c.e2ee) await reconcileE2ee(key(c.id), true)
}

/** For the UI only: whether to show an action. The server enforces scopes anyway (D10). */
export function hasScope(s: State, wsId: string | undefined, scope: string): boolean {
  const w = s.workspaces.find(x => key(x.id) === wsId)
  return !!w && (w.scopes.includes(scope) || w.scopes.includes('workspace:admin'))
}
