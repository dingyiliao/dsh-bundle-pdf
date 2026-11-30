import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Discover both boundary tests and module-owned tests in stable order. */
export async function nodeTestFiles(root) {
  const testsRoot = join(root, 'tests')
  const files = []

  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        files.push(relative(root, path).split(sep).join('/'))
      }
    }
  }

  await visit(testsRoot)
  return files.sort()
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const coverage = process.argv.slice(2).includes('--coverage')
  const tests = await nodeTestFiles(root)
  if (tests.length === 0) throw new Error('No Node tests found below tests/.')

  const args = coverage
    ? ['--enable-source-maps', '--experimental-test-coverage', '--test-coverage-include-all',
        '--test-coverage-include=src/**/*.ts', '--test-coverage-include=src/**/*.tsx']
    : []
  args.push('--import', 'tsx', '--test', '--test-concurrency=1', ...tests)

  const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true })
  child.once('error', error => { throw error })
  child.once('close', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0)
  })
}
