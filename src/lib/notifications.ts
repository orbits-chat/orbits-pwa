import type { DoNotDisturb } from '../gen/orbits/v1/notify_pb'

/** Match the server's time zone and half-open interval for local desktop alerts. */
export function inQuietHours(dnd?: Pick<DoNotDisturb, 'enabled' | 'startMinute' | 'endMinute' | 'timeZone'>, now = new Date()) {
  if (!dnd?.enabled || dnd.startMinute === dnd.endMinute) return false
  const { startMinute: start, endMinute: end, timeZone } = dnd
  let minute: number
  try {
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: timeZone || 'UTC', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
    const [h, m] = clock.format(now).split(':').map(Number)
    minute = h * 60 + m
  } catch {
    minute = now.getUTCHours() * 60 + now.getUTCMinutes()
  }
  return start < end ? minute >= start && minute < end : minute >= start || minute < end
}
