#!/usr/bin/env node
/**
 * Package build and distribution check.
 *
 * The package ships plain JavaScript, plus the generated package-local chunk
 * `client.markdown.js` (built by `scripts/build-markdown.mjs`). "Building" here
 * means proving that the manifest, the loader patch, the locale resources, the
 * icon, the detail documents, the generated chunk and every runtime entry point
 * agree with each other and parse. The offline ACP stand-in and the Markdown
 * renderer are exercised by `npm test`, not here.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
let passes = 0

/**
 * Record one check.
 * @param {string} name - check description.
 * @param {() => void} run - check body; throw to fail.
 * @returns {void}
 */
function check(name, run) {
  try {
    run()
    passes += 1
    process.stdout.write(`ok   ${name}\n`)
  } catch (error) {
    failures.push({ name, message: error instanceof Error ? error.message : String(error) })
    process.stdout.write(`FAIL ${name}: ${failures.at(-1).message}\n`)
  }
}

/**
 * Assert a condition.
 * @param {unknown} condition - truthy requirement.
 * @param {string} message - failure text.
 * @returns {void}
 */
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/**
 * Read a package file.
 * @param {string} path - package-relative path.
 * @returns {string} file text.
 */
function read(path) {
  return readFileSync(join(ROOT, path), 'utf8')
}

/**
 * Resolve one package-relative path and assert it stays inside the package.
 * @param {string} path - package-relative path.
 * @returns {string} absolute path.
 */
function inside(path) {
  const absolute = resolve(ROOT, path)
  const rel = relative(ROOT, absolute)
  assert(rel !== '' && !rel.startsWith('..'), `${path} escapes the package`)
  return absolute
}

const manifest = JSON.parse(read('package.json'))
const { name, version } = manifest

check('manifest identity', () => {
  assert(name === 'dsh-acp-agy', `unexpected package name ${name}`)
  assert(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version), `version "${version}" is not semver`)
  assert(manifest.type === 'module', 'the package must be ESM (type: module)')
  assert(manifest.private !== true && manifest.publishConfig?.access === 'public', 'the sidebar package must be publishable as public')
  assert(manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch must be ./cordis.patch.yml')
  assert(manifest.dsh?.client?.platform === 'web', 'dsh.client.platform must be web')
  assert(manifest.dsh.client.immediately === true, 'dsh.client.immediately must be true so the launcher exists at boot')
  assert(Array.isArray(manifest.files), 'files must be listed')
})

check('exported runtime entries exist', () => {
  for (const [key, target] of Object.entries(manifest.exports)) {
    if (target.includes('*')) continue
    assert(existsSync(inside(target)), `exports["${key}"] -> ${target} is missing`)
  }
  for (const entry of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'LICENSE', 'docs/DETAIL.md', 'docs/DETAIL.zh.md', 'fixtures/offline-acp-agent.mjs']) {
    assert(existsSync(inside(entry)), `${entry} is missing`)
  }
})

check('host entry exports apply and injects webServer', () => {
  const source = read('index.js')
  assert(/export\s+function\s+apply\s*\(/.test(source), 'index.js must export apply()')
  assert(/export\s+const\s+inject\s*=\s*\[[^\]]*'webServer'/.test(source), 'index.js must inject the webServer service')
})

check('plugin version constant matches the manifest', () => {
  const source = read('host/config.js')
  const match = /export const PLUGIN_VERSION = '([^']+)'/.exec(source)
  assert(match !== null, 'host/config.js must declare PLUGIN_VERSION')
  assert(match[1] === version, `PLUGIN_VERSION ${match[1]} != package version ${version}`)
})

check('client bundle registers the exact package id', () => {
  const source = read('client.js')
  assert(source.includes('window.__ModuleLoader__.load({'), 'client.js must call window.__ModuleLoader__.load')
  assert(source.includes(`id: '${name}'`), `client.js must register id ${name}`)
  assert(/inject:\s*\[[^\]]*'slots'/.test(source), 'client.js must inject the slots service')
  assert(source.includes("'sidebar.panellist'"), 'client.js must register the sidebar launcher')
  assert(/name:\s*'main'/.test(source), 'client.js must register the main page')
  assert(source.includes('selectPanel(null)'), 'client.js must provide the return-to-conversation navigation')
})

check('image conversion chunk is registered and shipped', () => {
  const chunk = 'client.images.js'
  const source = read(chunk)
  assert(manifest.files.includes(chunk), 'image chunk must ship with the client')
  assert(source.includes(`id: '${name}'`) && source.includes(`chunk: '${chunk}'`), 'unexpected image chunk identity')
  assert(read('client.js').includes(`require.async('./${chunk}')`), 'missing image chunk loader')
  execFileSync(process.execPath, ['--check', inside(chunk)], { stdio: 'pipe' })
})

check('markdown chunk is generated, registered and shipped', () => {
  const source = read('client.markdown.js')
  assert(source.startsWith('/* Generated by scripts/build-markdown.mjs'), 'client.markdown.js must be generated by scripts/build-markdown.mjs')
  assert(source.includes('window.__ModuleLoader__.load({'), 'the chunk must register through the module loader')
  assert(source.includes(`id: "${name}"`), `the chunk must register under ${name}`)
  assert(source.includes('chunk: "client.markdown.js"'), 'the chunk must declare its package-local file name')
  assert(!/\beval\s*\(|\bnew\s+Function\s*\(|dangerouslySetInnerHTML/.test(source), 'the chunk must not evaluate code or inject HTML')
  assert(manifest.files.includes('client.markdown.js'), 'client.markdown.js must be listed in files')
  assert(manifest.files.includes('LICENSES'), 'the bundled parser license must be distributed')
  assert(existsSync(inside('LICENSES/marked.txt')), 'LICENSES/marked.txt is missing')
  const client = read('client.js')
  assert(client.includes("require.async('./client.markdown.js')"), 'client.js must load the chunk on demand')
  assert(client.includes("'markdown.copy'"), 'client.js must label the copy control')
})

check('loader patch uses only insert operations with prefixed ids', () => {
  const source = read('cordis.patch.yml')
  const lines = source.split('\n')
  assert(lines.some(line => /^-\s+insert:\s*$/.test(line)), 'the patch must contain one plain - insert: operation')
  for (const line of lines) {
    if (/^\s*#/.test(line) || line.trim() === '') continue
    assert(/^-\s+insert:\s*$/.test(line) || /^\s{4,}-\s+(id|name|config|mode|real|enabled|command|args|env|workingDirectory|sessionWorkingDirectory|maxAttachmentBytes|offline)\b/.test(line) || /^\s{6,}[\w.-]+:/.test(line), `unexpected patch line: ${line}`)
    assert(!/!!|&|include|group|<<:/.test(line), `patch uses an unsupported construct: ${line}`)
  }
  const ids = [...source.matchAll(/^\s*-\s+id:\s*'([^']+)'/gm)].map(match => match[1])
  const names = [...source.matchAll(/^\s*name:\s*'([^']+)'/gm)].map(match => match[1])
  assert(ids.length === 1, `expected exactly one inserted row, found ${ids.length}`)
  assert(names.length === ids.length, 'every row needs a module name')
  for (const id of ids) assert(id.startsWith(`${name}:`), `row id "${id}" must start with "${name}:"`)
  for (const moduleName of names) {
    assert(moduleName === name || Object.keys(manifest.exports).includes(moduleName), `module "${moduleName}" is not this package or an export`)
  }
})

check('locale resources carry display metadata and resolvable detail documents', () => {
  for (const [file, detail] of [['locale/en.json', 'docs/DETAIL.md'], ['locale/zh.json', 'docs/DETAIL.zh.md']]) {
    const catalog = JSON.parse(read(file))
    assert(typeof catalog.meta?.title === 'string' && catalog.meta.title.trim() !== '', `${file} has no meta.title`)
    assert(typeof catalog.meta?.description === 'string' && catalog.meta.description.trim().length >= 16, `${file} has no usable meta.description`)
    assert(catalog.meta.detail === detail, `${file} must name ${detail}`)
    const documentPath = inside(detail)
    assert(existsSync(documentPath), `${detail} is missing`)
    const document = readFileSync(documentPath, 'utf8').trim()
    const imageLines = document.split('\n').filter(line => /^!\[[^\]]+\]\([^)]+\)$/.test(line.trim()))
    assert(imageLines.length === 1 && document.split('\n').length === 1, `${detail} must be exactly one image line`)
    const reference = /^!\[[^\]]+\]\(([^)]+)\)$/.exec(imageLines[0])[1]
    assert(existsSync(inside(join(dirname(detail), reference))), `${detail} points at a missing image ${reference}`)
  }
})

check('icon is a package-local SVG within the size limit', () => {
  const iconPath = inside('icon.svg')
  const stats = statSync(iconPath)
  assert(stats.size > 0 && stats.size <= 256 * 1024, `icon.svg is ${stats.size} bytes`)
  assert(!lstatSync(iconPath).isSymbolicLink(), 'icon.svg must not be a symlink')
  const source = readFileSync(iconPath, 'utf8').trimStart()
  assert(source.startsWith('<svg'), 'icon.svg must start with <svg')
  assert(source.includes('</svg>'), 'icon.svg must be complete')
})

check('package contains no symlinks', () => {
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const absolute = join(directory, entry.name)
      assert(!entry.isSymbolicLink(), `${relative(ROOT, absolute)} is a symlink`)
      if (entry.isDirectory()) walk(absolute)
    }
  }
  walk(ROOT)
})

check('every runtime file passes a syntax check', () => {
  const runtime = ['index.js', 'client.js', 'client.markdown.js', 'scripts/build.mjs', 'scripts/build-markdown.mjs', 'src/markdown.js', 'src/markdown-entry.js', 'fixtures/offline-acp-agent.mjs']
  for (const directory of ['host', 'test']) {
    for (const entry of readdirSync(join(ROOT, directory))) {
      if (entry.endsWith('.js') || entry.endsWith('.mjs')) runtime.push(join(directory, entry))
    }
  }
  for (const file of runtime) {
    execFileSync(process.execPath, ['--check', inside(file)], { stdio: 'pipe' })
  }
})

process.stdout.write(`\n${passes} check(s) passed, ${failures.length} failed\n`)
if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`- ${failure.name}: ${failure.message}\n`)
  process.exit(1)
}
process.stdout.write(`built ${Object.keys(manifest.exports).length} exported entry point(s)\n`)
