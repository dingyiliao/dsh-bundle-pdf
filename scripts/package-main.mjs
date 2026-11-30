import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  copyTree, filesIn, isForbiddenMainSourcePath, missingExportTarget,
  packVerified, readPackage, releasePackage,
} from './package-utils.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const pkg = releasePackage(await readPackage(root))
if (pkg.private === true) throw new Error('The main package is private; configure the public release manifest first')
if (!Array.isArray(pkg.files) || pkg.files.length === 0) throw new Error('The main package requires an explicit files allowlist')
const safePath = path => typeof path === 'string' && path !== '' && !path.includes('\\')
  && !path.split('/').some(segment => !segment || segment === '..' || segment.startsWith('.') || segment === 'node_modules')
const allowedRoots = new Set(['dist', 'locale', 'docs', 'scripts', 'README.md', 'README.zh.md', 'CHANGELOG.md',
  'examples', 'LICENSE', 'cordis.patch.yml', 'icon.svg'])
for (const path of pkg.files) {
  if (!safePath(path) || !allowedRoots.has(path.split('/')[0]) || /[*?\[\]{}]/.test(path)
      || path.startsWith('scripts/') && path !== 'scripts/local-embedding-server.py') {
    throw new Error(`Unsafe package files entry: ${path}`)
  }
}
const metadata = { ...pkg }
for (const key of ['private', 'devDependencies', 'scripts', 'workspaces', 'packageManager', 'bundleDependencies', 'bundledDependencies']) {
  delete metadata[key]
}

await packVerified(root, metadata, async stage => {
  const include = path => {
    if (path === 'dist/native' || path.startsWith('dist/native/')) return false
    if (!safePath(path) || isForbiddenMainSourcePath(path)) {
      throw new Error(`Source, credentials or temporary files cannot be published: ${path}`)
    }
    return true
  }
  for (const path of new Set([...pkg.files, 'LICENSE', 'README.md'])) {
    await copyTree(join(root, path), join(stage, path), include, path)
  }
  const files = await filesIn(stage)
  const missing = missingExportTarget(files, pkg.exports, [
    './cordis.patch.yml', './dist/index.js', './dist/client.js',
    './dist/assets/forms/NotoSansCJKsc-Regular.otf', './dist/THIRD_PARTY_NOTICES.md',
  ])
  if (missing) throw new Error(`Missing exported file: ${missing}`)
  for (const path of files.filter(path => path.startsWith('locale/') && path.endsWith('.json'))) {
    JSON.parse(await readFile(join(stage, path), 'utf8'))
  }
}, 'main')
