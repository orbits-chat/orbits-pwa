// Everything that differs between the browser and a desktop shell (Electron, Tauri) lives behind this interface.
// The rest of the app never touches window/localStorage/document directly, so a port adds one file here.

export interface OpenTarget { convId: string; seq?: string; thread?: string }

export interface Platform {
  /** Base URL of the orbits server: '' for same origin (web), 'https://chat.example.com' for desktop shells. */
  apiBase: string
  wsUrl(): string
  /** Session storage. Web: localStorage, key 'token' is also read by the server's /oauth/authorize page. */
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  deviceName(): string
  getDesktopVersion?(): Promise<{ current: string; latest: string | null }>
  /** True when the user can see the app: visible and focused. */
  isActive(): boolean
  /** Called on focus/blur/visibility changes. */
  onActiveChange(cb: (active: boolean) => void): () => void
  /** Called when the network comes back, to reconnect at once. */
  onOnline(cb: () => void): () => void
  setBadge(count: number): void
  /** Opens a URL outside the app (a new tab; the system browser in a desktop shell). */
  openUrl(url: string): void
  /** Saves bytes the app made (a decrypted attachment) as a file. */
  saveFile(blob: Blob, name: string): void
  /** Only a native shell can reveal a real saved file. The token never contains a filesystem path. */
  saveNativeDownload?(blob: Blob, name: string): Promise<string | null>
  openNativeDownload?(token: string, inFolder: boolean): Promise<void>
  /** Push support. 'unsupported' where the platform has none (a desktop shell may add its own). */
  push: {
    permission(): 'granted' | 'denied' | 'default' | 'unsupported'
    /** Must be called from a user gesture, before network requests. */
    requestPermission?(): Promise<NotificationPermission>
    subscribe(vapidPublicKey: string): Promise<PushSubscriptionInfo | null>
    unsubscribe(): Promise<void>
  }
  /** Removes shown notifications with this tag (a conversation's collapse key). */
  clearNotifications(tag: string): void
  /**
   * Takes a named lock across tabs and windows: `acquired` resolves once this tab holds it (waiting while another
   * does); it is held until `release()` or the tab closes.
   */
  exclusive(name: string): { acquired: Promise<void>; release(): void }
  /** Reads and removes a query parameter from the app's start URL (e.g. ?invite=CODE). */
  takeUrlParam(name: string): string | null
  /** A link to this app that others can open (invite links). */
  appLink(pathAndQuery: string): string
  /** Makes the session readable by the service worker (it cannot read localStorage); null on sign-out. */
  shareSession(s: { token: string; userId: string; deviceId: string; locale?: string } | null): void
  /** The service worker asks the page (which owns the MLS state) for the text of an E2EE event, for a push. */
  onDecryptRequest(cb: (convId: string, seq: bigint) => Promise<string | null | undefined>): () => void
  /**
   * Shows a notification from the app itself. Only where there is no push service (the desktop shell): web
   * browsers get pushes from the server instead (CG 12).
   */
  notify?(n: { title: string; body: string; tag: string; onClick(): void }): void
  /** Called with a conversation to open: at start (from the URL) and when a notification is clicked. */
  onOpenConversation(cb: (target: OpenTarget) => void): () => void
}

export interface PushSubscriptionInfo {
  channel: 'WEB_PUSH'
  endpoint: string
  p256dh: Uint8Array
  auth: Uint8Array
}

import { desktopPlatform, type DesktopBridge } from './desktop'
import { webPlatform } from './web'

// The desktop shell's preload script exposes window.spaceDesktop (desktop/preload.js); another shell can install a
// whole implementation as window.spacePlatform before the app boots.
declare global {
  interface Window { spacePlatform?: Platform; spaceDesktop?: DesktopBridge }
}

export const platform: Platform = window.spacePlatform ?? (window.spaceDesktop ? desktopPlatform(window.spaceDesktop) : webPlatform)
