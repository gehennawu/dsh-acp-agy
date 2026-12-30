import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/**
 * Integration contract between `client.js` and the Markdown chunk.
 *
 * The renderer has its own tests; these checks pin how the panel uses it:
 * only assistant text is parsed, the chunk is optional and lazily requested,
 * user and tool text stay literal, and the package actually ships the chunk it
 * asks the page to download.
 */
const ROOT = new URL('..', import.meta.url)
const SOURCE = readFileSync(new URL('client.js', ROOT), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8'))

test('the package ships and can rebuild the Markdown chunk', () => {
  assert.ok(manifest.files.includes('client.markdown.js'), 'the chunk must be distributed with client.js')
  assert.equal(manifest.scripts['build:markdown'], 'node scripts/build-markdown.mjs')
  assert.match(manifest.dependencies.marked, /^\d+\.\d+\.\d+$/, 'marked is pinned exactly')
  assert.ok(manifest.devDependencies.esbuild, 'esbuild builds the committed chunk')
  assert.equal(manifest.dsh.client.external, undefined, 'Markdown adds no external browser module')
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'), 'the right-sidebar package activates before the client')
})

test('the chunk is requested lazily and a missing chunk keeps literal text', () => {
  assert.match(SOURCE, /require\.async\('\.\/client\.markdown\.js'\)/, 'the chunk is a package-local async request')
  assert.match(SOURCE, /typeof require\.async !== 'function'/, 'loaders without chunk support keep the literal fallback')
  assert.match(SOURCE, /function ensureMarkdownRenderer\(\)/)
  assert.match(SOURCE, /\.catch\(\(\) => null\)/, 'chunk failure resolves to the literal fallback instead of rejecting')
  assert.match(SOURCE, /subscribeMarkdown/)
  assert.match(SOURCE, /'data-markdown': 'true'/, 'Markdown bodies are marked for layout')
  assert.match(SOURCE, /setMarkdown\(\(\) => markdownRenderer\)/, 'a function state value is stored through an updater')
  assert.match(SOURCE, /data-streaming/)
  assert.ok(!SOURCE.includes('dangerouslySetInnerHTML'), 'client.js never injects HTML')
})

test('only assistant text is parsed as Markdown', () => {
  assert.match(SOURCE, /h\(AssistantText, \{ text: entry\.text, streaming: entry\.streaming, markdown, t, onOpenFile \}\)/)
  assert.match(SOURCE, /className: 'dsh-agchat-bubble', ref: bubbleRef \}, entry\.text\)/, 'quoted selections come from the literal user text')
  assert.match(SOURCE, /h\(ToolDetail, \{ text: tool\.detail, t \}\)/, 'tool details stay literal')
  assert.match(SOURCE, /h\('div', \{ className: 'dsh-agchat-activity-thought' \}, thought\)/, 'reasoning text stays literal')
  assert.match(SOURCE, /scrollRegionAttributes\('dsh-agchat-plan-document'[\s\S]*?plan\.content\)/, 'plan documents stay literal')
  assert.match(SOURCE, /className: 'dsh-agchat-resource-preview'[\s\S]*?resource\.preview\),/, 'resource previews stay literal')
  assert.match(SOURCE, /h\(TranscriptEntry, \{\s*key: entry\.id, entry, anchorId:/, 'the renderer reaches the transcript')
  assert.ok(!/markdown\(entry\.thought/.test(SOURCE), 'reasoning is not parsed')
  assert.ok(!/markdown\(plan/.test(SOURCE), 'plan documents are not parsed as Markdown')
  assert.ok(!/markdown\(resource/.test(SOURCE), 'resource previews are not parsed as Markdown')
})

test('the copy label is translated in both dictionaries', () => {
  assert.match(SOURCE, /'markdown\.copy': 'Copy code'/)
  assert.match(SOURCE, /'markdown\.copy': '复制代码'/)
  assert.match(SOURCE, /'markdown\.copyPath': 'Click to copy path'/)
  assert.match(SOURCE, /'markdown\.copyPath': '点击复制路径'/)
  assert.match(SOURCE, /'markdown\.openFile': 'Click to preview'/)
  assert.match(SOURCE, /'markdown\.openFile': '点击预览'/)
  assert.equal([...SOURCE.matchAll(/panel: 'Antigravity ACP'/g)].length, 2, 'both panel labels are updated')
})

test('Markdown styles stay scoped to the transcript body', () => {
  for (const className of [
    'dsh-agchat-md-code',
    'dsh-agchat-md-code-head',
    'dsh-agchat-md-copy',
    'dsh-agchat-md-table',
    'dsh-agchat-md-file',
    'dsh-agchat-md-file-label',
    'dsh-agchat-md-file-line',
    'dsh-agchat-md-link-literal',
    'dsh-agchat-md-image',
    'dsh-agchat-md-html',
  ]) {
    assert.ok(SOURCE.includes(`.${className}`), `${className} has a style`)
  }
  assert.match(SOURCE, /\.dsh-agchat-body\[data-markdown="true"\] \{ white-space:normal; \}/)
})
