// node build.mjs <target> [prod|stg|dev] [official|self-hosted]
import { build, Platform } from 'electron-builder'
import { createBuildConfig } from './build-config.mjs'

const [target = 'linux', flavor = 'prod', edition = process.env.ORBITS_EDITION || 'self-hosted'] = process.argv.slice(2)
const config = createBuildConfig({ target, flavor, edition, fixedServer: process.env.ORBITS_FIXED_SERVER_URL || '' })
const platform = target.startsWith('linux') ? Platform.LINUX : target.startsWith('mac') ? Platform.MAC : Platform.WINDOWS
await build({ targets: platform.createTarget(), config, publish: 'never' })
