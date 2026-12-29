import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(process.cwd(), 'dist', 'pwa')
const hashOf = (file) => createHash('sha256').update(readFileSync(join(dir, file))).digest('hex').slice(0, 10)

const app = hashOf('app.js')
const styles = hashOf('styles.css')
const sw = hashOf('sw.js')
const build = `${app}${styles}`.slice(0, 8)

const indexPath = join(dir, 'index.html')
let html = readFileSync(indexPath, 'utf8')
html = html
  .replace('href="styles.css"', `href="styles.css?v=${styles}"`)
  .replace('src="app.js"', `src="app.js?v=${app}"`)
  .replace('<meta charset="utf-8" />', `<meta charset="utf-8" />\n    <meta name="build" content="${build}" />`)
writeFileSync(indexPath, html)

// Bump the service-worker body so Safari sees a byte change and activates it.
const swPath = join(dir, 'sw.js')
const swSource = readFileSync(swPath, 'utf8')
writeFileSync(swPath, swSource.replace(/const BUILD = '[^']*'/, `const BUILD = '${build}'`))

writeFileSync(join(dir, 'build.json'), JSON.stringify({ build, app, styles, sw }) + '\n')
console.log(`[stamp] app ${app} · styles ${styles} · sw ${sw} · build ${build}`)
