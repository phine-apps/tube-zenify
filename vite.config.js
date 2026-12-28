import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { crx } from '@crxjs/vite-plugin'
import manifest from './manifest.json'
import tailwindcss from '@tailwindcss/vite'
import { build as esbuild } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Bundles src/content/index.js as a standalone IIFE without CRXJS's
 * chrome.runtime.getURL dynamic import loader, which Chrome blocks on some
 * YouTube frames when modules are code-split or export symbols for tests.
 */
function bundleContentScriptIife() {
  return {
    name: 'bundle-content-script-iife',
    apply: 'build',
    enforce: 'post',
    async closeBundle() {
      const distDir = path.resolve(__dirname, 'dist')
      const manifestPath = path.join(distDir, 'manifest.json')
      if (!fs.existsSync(manifestPath)) return

      const entryPath = path.resolve(__dirname, 'src/content/index.js')
      const outPath = path.join(distDir, 'assets/content-index.js')

      await esbuild({
        entryPoints: [entryPath],
        bundle: true,
        format: 'iife',
        minify: true,
        target: 'chrome120',
        outfile: outPath,
      })

      const distManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      const obsoleteFiles = new Set()
      if (Array.isArray(distManifest.content_scripts)) {
        distManifest.content_scripts = distManifest.content_scripts.map(
          (cs) => {
            if (!Array.isArray(cs.js)) return cs
            const nextJs = cs.js.map((file) => {
              if (file.includes('index.js-loader')) {
                obsoleteFiles.add(file)
                const loaderAbs = path.join(distDir, file)
                if (fs.existsSync(loaderAbs)) {
                  const loaderCode = fs.readFileSync(loaderAbs, 'utf8')
                  const chunkMatch = loaderCode.match(
                    /getURL\(['"](assets\/index\.js-[^'"]+\.js)['"]\)/
                  )
                  if (chunkMatch) {
                    obsoleteFiles.add(chunkMatch[1])
                  }
                }
                return 'assets/content-index.js'
              }
              return file
            })
            return { ...cs, js: nextJs }
          }
        )

        for (const relFile of obsoleteFiles) {
          const absFile = path.join(distDir, relFile)
          if (fs.existsSync(absFile)) {
            fs.rmSync(absFile)
          }
        }
      }

      if (
        obsoleteFiles.size > 0 &&
        Array.isArray(distManifest.web_accessible_resources)
      ) {
        distManifest.web_accessible_resources =
          distManifest.web_accessible_resources.map((war) => {
            if (!Array.isArray(war.resources)) return war
            return {
              ...war,
              resources: war.resources.filter((res) => !obsoleteFiles.has(res)),
            }
          })
      }

      fs.writeFileSync(manifestPath, JSON.stringify(distManifest, null, 2))
    },
  }
}

export default defineConfig({
  plugins: [
    react(),
    crx({ manifest }),
    tailwindcss(),
    bundleContentScriptIife(),
  ],
})
