import { expect, it } from 'vitest'
import { inQuietHours } from './notifications'

it('uses the saved time zone and excludes the end of an overnight pause', () => {
  const dnd = { enabled: true, timeZone: 'Asia/Seoul', startMinute: 1320, endMinute: 420 }
  const at = (hour: number) => new Date(Date.UTC(2026, 0, 1, hour))
  expect(inQuietHours(dnd, at(12))).toBe(false)
  expect(inQuietHours(dnd, at(13))).toBe(true)
  expect(inQuietHours(dnd, at(15))).toBe(true)
  expect(inQuietHours(dnd, at(22))).toBe(false)
  expect(inQuietHours({ ...dnd, enabled: false }, at(13))).toBe(false)
  expect(inQuietHours({ ...dnd, startMinute: 420 }, at(13))).toBe(false)
  expect(inQuietHours({ ...dnd, startMinute: 60, timeZone: 'invalid' }, at(3))).toBe(true)
})
