// The desktop shell (desktop/, Electron): the same page on the server's origin, plus the bridge from preload.js.
// What differs from a browser tab: links go to the system browser, the badge is the launcher's, and there is no
// push service, so the app notifies from its own WebSocket while the window is in the background.
import type { Platform } from './index'
import { webPlatform } from './web'

export interface DesktopBridge {
  os: string
  getVersion?: Platform['getDesktopVersion']
  setBadge(n: number): void
  focus(): void
  notify?(title: string, body: string, tag: string): Promise<boolean>
  openExternal(url: string): void
  saveDownload?(bytes: Uint8Array, name: string): Promise<string | null>
  openDownload?(token: string, inFolder: boolean): Promise<void>
}

const OS: Record<string, string> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' }

export function desktopPlatform(bridge: DesktopBridge): Platform {
  return {
    ...webPlatform,
    getDesktopVersion: bridge.getVersion,
    deviceName: () => `orbits Desktop on ${OS[bridge.os] ?? bridge.os}`,
    openUrl: url => bridge.openExternal(url),
    setBadge: n => bridge.setBadge(n),
    saveNativeDownload: bridge.saveDownload ? async (blob, name) => bridge.saveDownload!(new Uint8Array(await blob.arrayBuffer()), name) : undefined,
    openNativeDownload: bridge.openDownload,
    push: { permission: () => 'unsupported', subscribe: async () => null, unsubscribe: async () => {} },
    notify: ({ title, body, tag, onClick }) => {
      const fallback = () => {
        const n = new Notification(title, { body, tag, icon: '/icons/icon-192.png' })
        n.onclick = () => { bridge.focus(); onClick() }
      }
      if (!bridge.notify) return fallback() // older desktop shells
      void bridge.notify(title, body, tag).then(clicked => { if (clicked) onClick() }, fallback)
    },
  }
}
