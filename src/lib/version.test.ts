import { expect, it } from 'vitest'
import { isNewerVersion } from './version'

it('announces only newer stable PWA releases using numeric comparison', () => {
  expect(isNewerVersion('0.10.0', '0.9.3')).toBe(true)
  expect(isNewerVersion('1.0.0', '0.12.0')).toBe(true)
  expect(isNewerVersion('0.9.10', '0.9.3')).toBe(true)
  for (const latest of ['0.9.3', '0.9.2', '0.8.99', '', 'edge', '0.10.0-rc.1', '00.10.0', '<html>']) {
    expect(isNewerVersion(latest, '0.9.3')).toBe(false)
  }
})
