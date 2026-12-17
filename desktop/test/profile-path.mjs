import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { createBuildConfig } from '../build-config.mjs'

const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../main.js', import.meta.url), 'utf8')

function startApp(metadata, appData, env = {}) {
  const paths = []
  const app = {
    getPath: name => { assert.equal(name, 'appData'); return appData },
    setPath: (name, value) => paths.push([name, value]),
    requestSingleInstanceLock: () => false,
    quit() {},
  }
  runInNewContext(source, {
    require: name => {
      if (name === 'electron') return { app, ipcMain: { handle() {}, on() {} } }
      if (name === './package.json') return metadata
      if (name.startsWith('node:')) return require(name)
      throw new Error(`Unexpected import: ${name}`)
    },
    process: { env, platform: process.platform },
    global: {},
  })
  return paths
}

test('renamed official/self-hosted apps open their original profile directories', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbits-profile-'))
  try {
    for (const flavor of ['prod', 'stg']) {
      for (const edition of ['official', 'self-hosted']) {
        const { extraMetadata } = createBuildConfig({ flavor, edition })
        const expected = join(directory, extraMetadata.profileName)
        assert.deepEqual(startApp(extraMetadata, directory), [['userData', expected]])
        assert.ok(existsSync(expected))
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('explicit test/user-data override wins; unpackaged apps retain Electron defaults', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbits-profile-override-'))
  try {
    const metadata = createBuildConfig({ edition: 'official' }).extraMetadata
    const override = join(directory, 'isolated-test')
    assert.deepEqual(startApp(metadata, directory, { ORBITS_DESKTOP_USER_DATA: override }), [['userData', override]])
    assert.ok(existsSync(override))
    assert.deepEqual(startApp({}, directory), [])
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
