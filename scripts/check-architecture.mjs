import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('../', import.meta.url))
const sourceRoot = join(root, 'src')
const layerRoot = join(sourceRoot, 'layers')
const viewerPrefix = 'src/surfaces/client/viewer/'

async function sourceFiles(directory) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await sourceFiles(path))
    else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(path)
  }
  return files.sort()
}

function functionNode(node) {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)
}

function decisionPoints(node) {
  let points = 0
  function visit(child) {
    if (child !== node && functionNode(child)) return
    if (ts.isIfStatement(child) || ts.isForStatement(child) || ts.isForOfStatement(child)
      || ts.isForInStatement(child) || ts.isWhileStatement(child) || ts.isDoStatement(child)
      || ts.isCatchClause(child) || ts.isConditionalExpression(child)) points++
    if (ts.isCaseClause(child)) points++
    if (ts.isBinaryExpression(child) && [ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(child.operatorToken.kind)) points++
    ts.forEachChild(child, visit)
  }
  visit(node)
  return 1 + points
}

function owner(path) {
  const relativePath = relative(layerRoot, path)
  return relativePath.startsWith('..') || relativePath === '' ? undefined : relativePath.split(sep)[0]
}

const paths = await sourceFiles(sourceRoot)
const pathSet = new Set(paths)
const fileMetrics = []
const functions = []
const edges = new Map()
const layerReactViolations = []
const testNamedSources = []
let hostToClient = 0
let clientToHost = 0
let viewerFiles = 0
let viewerLines = 0

const isHost = path => path.startsWith(join(sourceRoot, 'surfaces', 'host') + sep)
  || path.startsWith(join(sourceRoot, 'capabilities', 'pdfium') + sep)
  || path.startsWith(join(sourceRoot, 'native-boundary', 'host') + sep)
  || (path.startsWith(join(sourceRoot, 'plugins') + sep) && path !== join(sourceRoot, 'plugins', 'client.tsx'))
const isClient = path => path.startsWith(join(sourceRoot, 'surfaces', 'client') + sep)
  || path.startsWith(join(sourceRoot, 'native-boundary', 'client') + sep)
  || path === join(sourceRoot, 'plugins', 'client.tsx')

for (const path of paths) {
  const content = await readFile(path, 'utf8')
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const file = relative(root, path).split(sep).join('/')
  const lines = content.split(/\r?\n/).length
  if (file.startsWith(viewerPrefix)) {
    viewerFiles++
    viewerLines += lines
  }
  if (/(?:^|\/)(?:test|.*[-_.]test|.*\.spec)\.[cm]?[jt]sx?$/.test(file)) {
    testNamedSources.push(file)
  }
  const from = owner(path)
  if (from && /(?:from|import)\s*\(?\s*['"]react(?:-dom)?(?:['"/])/.test(content)) {
    layerReactViolations.push(file)
  }
  const imports = []
  const visit = node => {
    if (functionNode(node)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      const name = node.name?.getText(source) ?? `${ts.SyntaxKind[node.kind]}@${line}`
      functions.push({ file, line, name, complexity: decisionPoints(node) })
    }
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      if (specifier.startsWith('.')) {
        const base = resolve(dirname(path), specifier.replace(/\.js$/, ''))
        const target = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find(item => pathSet.has(item))
        if (target) imports.push(target)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  for (const target of imports) {
    if (isHost(path) && isClient(target)) hostToClient++
    if (isClient(path) && isHost(target)) clientToHost++
    const to = owner(target)
    if (from && to && from !== to) {
      const targets = edges.get(from) ?? new Set()
      targets.add(to)
      edges.set(from, targets)
    }
  }
  fileMetrics.push({ file, lines, localImports: imports.length, module: from })
}

functions.sort((a, b) => b.complexity - a.complexity || a.file.localeCompare(b.file) || a.line - b.line)
fileMetrics.sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file))
const report = {
  method: 'TypeScript AST decision-point proxy: one per function plus if, loops, catch, non-default case, ternary, &&, ||, ??; nested functions counted separately',
  totals: {
    files: paths.length,
    physicalLines: fileMetrics.reduce((sum, item) => sum + item.lines, 0),
    functions: functions.length,
    functionsOver10: functions.filter(item => item.complexity > 10).length,
    functionsOver20: functions.filter(item => item.complexity > 20).length,
    hostToClientDirectImports: hostToClient,
    clientToHostDirectImports: clientToHost,
  },
  largestFiles: fileMetrics.slice(0, 20),
  complexityHotspots: functions.slice(0, 20),
  moduleDependencies: Object.fromEntries([...edges].sort(([a], [b]) => a.localeCompare(b))
    .map(([name, targets]) => [name, [...targets].sort()])),
}

if (process.argv[2] === '--report') {
  if (process.argv[3]) await writeFile(resolve(process.argv[3]), `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

const failures = []
if (report.totals.hostToClientDirectImports !== 0) failures.push(`Host imports Client: ${report.totals.hostToClientDirectImports}`)
if (report.totals.clientToHostDirectImports !== 0) failures.push(`Client imports Host: ${report.totals.clientToHostDirectImports}`)

const graph = new Map(Object.entries(report.moduleDependencies).map(([name, targets]) => [name, new Set(targets)]))
const seen = new Set()
const visiting = []
function checkCycles(name) {
  const at = visiting.indexOf(name)
  if (at !== -1) { failures.push(`Feature-module cycle: ${[...visiting.slice(at), name].join(' -> ')}`); return }
  if (seen.has(name)) return
  visiting.push(name)
  for (const target of graph.get(name) ?? []) checkCycles(target)
  visiting.pop()
  seen.add(name)
}
for (const name of graph.keys()) checkCycles(name)

for (const legacy of ['adapters', 'client', 'core', 'embedding', 'engine', 'entrypoints', 'host', 'modules', 'ocr', 'translation']) {
  try { await stat(join(sourceRoot, legacy)); failures.push(`legacy src/${legacy}/ returned`) } catch { /* expected */ }
}
try { await stat(join(sourceRoot, 'surfaces', 'client', 'viewer', 'index.ts')) } catch { failures.push('src/surfaces/client/viewer/index.ts is missing') }
for (const file of testNamedSources) {
  failures.push(`Production source filename matches Node test-runner coverage exclusion: ${file}`)
}
for (const file of layerReactViolations) {
  failures.push(`Reusable layer imports React: ${file}`)
}

const reader = report.complexityHotspots.find(item => item.file === 'src/surfaces/client/Reader.tsx')
if (viewerFiles > 110) failures.push(`viewer file budget exceeded: ${viewerFiles} > 110`)
if (viewerLines > 14000) failures.push(`viewer line budget exceeded: ${viewerLines} > 14000`)
if (reader && reader.complexity > 80) failures.push(`Reader complexity grew: ${reader.complexity} > 80`)

if (failures.length) {
  for (const failure of failures) console.error(`architecture: ${failure}`)
  process.exit(1)
}
console.log(`architecture: ok (${report.totals.files} files, ${report.totals.physicalLines} lines, ${viewerFiles} viewer files, `
  + `${viewerLines} viewer lines, no Host/Client inversion, no feature-module cycle)`)
