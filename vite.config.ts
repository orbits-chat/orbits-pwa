import react from '@vitejs/plugin-react'
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { build, defineConfig, loadEnv, type InlineConfig, type Plugin } from 'vite'

// Dev server proxies to the isolated verification stack in dev/compose.yaml (npm run server:up).
const target = 'http://localhost:28080'

// Strict CSP in production builds only: Vite's dev client needs inline scripts (GUIDE 3).
// Attachments come from the object store, another origin: set ORBITS_S3_ORIGIN at build time (GUIDE 2).
function csp(s3Origin: string): Plugin {
  const store = s3Origin ? ` ${s3Origin}` : ''
  const policy = [
    "default-src 'self'", "script-src 'self'", "style-src 'self'", `img-src 'self' data: blob:${store}`,
    `connect-src 'self'${store}`, "frame-src 'self' https://orbits-chat.team/legal/ko/", "object-src 'none'", "base-uri 'self'",
  ].join('; ')
  return {
    name: 'csp',
    apply: 'build',
    transformIndexHtml: html => html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`),
  }
}

/**
 * The service worker (src/sw/sw.ts) as one classic script at /sw.js: module workers are not supported everywhere.
 * Dev: bundled on request. Build: written into dist after the app.
 */
function serviceWorker(): Plugin {
  const config = (write: boolean): InlineConfig => ({
    configFile: false,
    logLevel: 'warn',
    define: { 'process.env.NODE_ENV': JSON.stringify(write ? 'production' : 'development') },
    build: {
      write, outDir: 'dist', emptyOutDir: false, copyPublicDir: false, minify: write, sourcemap: false,
      lib: { entry: 'src/sw/sw.ts', formats: ['iife'], name: 'spaceServiceWorker', fileName: () => 'sw.js' },
    },
  })
  return {
    name: 'orbits-service-worker',
    configureServer(server) {
      server.middlewares.use('/sw.js', (_req, res, next) => {
        build(config(false)).then(out => {
          const code = (Array.isArray(out) ? out[0] : out as { output: { code?: string }[] }).output[0].code
          res.setHeader('Content-Type', 'text/javascript')
          res.setHeader('Cache-Control', 'no-cache')
          res.end(code)
        }, next)
      })
    },
    async closeBundle() {
      if (this.meta.watchMode) return
      await build(config(true))
    },
  }
}

/**
 * Flavors (ORBITS_FLAVOR=prod|stg|dev, default prod): the build takes that flavor's icons from branding/<flavor>/web
 * (made by scripts/make-icons.py) and names the installed app after it, so test installs are told apart.
 */
const FLAVOR_NAMES: Record<string, string> = { prod: 'orbits', stg: 'orbits STG', dev: 'orbits DEV' }
function flavor(name: string): Plugin {
  if (!(name in FLAVOR_NAMES)) throw new Error(`ORBITS_FLAVOR must be one of ${Object.keys(FLAVOR_NAMES).join(', ')}`)
  return {
    name: 'orbits-flavor',
    apply: 'build',
    transformIndexHtml: html => html.replace('<title>orbits</title>', `<title>${FLAVOR_NAMES[name]}</title>`),
    closeBundle() {
      if (name === 'prod') return // public/icons already holds prod
      for (const f of readdirSync(`branding/${name}/web`)) copyFileSync(`branding/${name}/web/${f}`, `dist/icons/${f}`)
      const manifest = JSON.parse(readFileSync('dist/manifest.webmanifest', 'utf8'))
      manifest.name = manifest.short_name = FLAVOR_NAMES[name]
      manifest.id = `/?flavor=${name}`
      writeFileSync('dist/manifest.webmanifest', JSON.stringify(manifest, null, 2))
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'ORBITS_')
  return {
    // the Docker image sends the CSP as an nginx header instead (deploy/default.conf.template)
    plugins: [react(), serviceWorker(), flavor(env.ORBITS_FLAVOR || 'prod'), ...(env.ORBITS_CSP_META === 'false' ? [] : [csp(env.ORBITS_S3_ORIGIN ?? '')])],
    server: {
      proxy: {
        '/v1': { target, ws: true },
        '/oauth': target,
        '/reset-password': target,
        '/i18n': target,
        '/onboarding/workspace': target,
      },
    },
  }
})
