import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { tokenizeCode } from '../src/markdown.js'

/**
 * Offline unit and contract tests for file preview routing and inline main-panel
 * Markdown / HTML / code preview. Runs purely against extracted client regions
 * and mock DSH snapshots without launching `agy`.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function extractRegion(name) {
  const start = SOURCE.indexOf(`// #region ${name}`)
  const end = SOURCE.indexOf(`// #endregion ${name}`)
  assert.ok(start >= 0 && end > start, `client.js must expose region ${name}`)
  return SOURCE.slice(start, end)
}

const WORKSPACE_REGION = extractRegion('new-workspace')
const TIMELINE_REGION = extractRegion('timeline-pane')
const FILE_PREVIEW_REGION = extractRegion('file-preview')

function createPreviewHarness() {
  const h = (type, props, ...children) => ({
    type,
    props: props === null || props === undefined ? {} : props,
    children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
  })
  const React = { Fragment: 'Fragment' }
  const useState = (init) => [typeof init === 'function' ? init() : init, () => {}]
  const useEffect = () => {}
  const useRef = (init) => ({ current: init })
  const AssistantText = (props) => h('AssistantText', props)
  const CloseIcon = () => h('svg', { 'data-icon': 'close' })
  const scrollRegionAttributes = (className, label) => ({ className, 'aria-label': label })
  const TOOL_KIND_MARKS = new Map([['execute', '⌘'], ['edit', '✎'], ['read', '☰']])
  const TOOL_STATUS_LABELS = new Map([['completed', 'completed'], ['in_progress', 'running'], ['failed', 'failed']])
  const renderTimelineStatusSvg = () => h('svg', { 'data-icon': 'status' })
  const toolStatusTone = () => 'done'
  const countToolFailures = () => 0
  const formatToolDuration = () => null
  const isComposingKey = () => false
  return runInNewContext(
    `${WORKSPACE_REGION}\n${TIMELINE_REGION}\n${FILE_PREVIEW_REGION}\n({
      buildSessionFileAddress,
      parsePreviewLineSpec,
      classifyPreviewKind,
      resolvePreviewFileTarget,
      resolveHostWorkspaceForFile,
      splitHighlightedLines,
      filePreviewErrorKey,
      decodeWorkspaceBytesPayload,
      loadHtmlPreviewPages,
      buildSandboxedHtmlPreviewDoc,
      TimelinePane,
    })`,
    {
      h,
      React,
      useState,
      useEffect,
      useRef,
      AssistantText,
      CloseIcon,
      scrollRegionAttributes,
      TOOL_KIND_MARKS,
      TOOL_STATUS_LABELS,
      renderTimelineStatusSvg,
      toolStatusTone,
      countToolFailures,
      formatToolDuration,
      isComposingKey,
      TextDecoder,
      atob: globalThis.atob,
      Buffer,
    },
  )
}

const harness = createPreviewHarness()

function findAll(node, predicate, out = []) {
  if (node === null || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

test('buildSessionFileAddress matches DSH session file resource grammar', () => {
  assert.equal(
    harness.buildSessionFileAddress('sess-1', '/workspace/demo/README.md'),
    'dsh-resource://file/session/sess-1//workspace/demo/README.md',
  )
  assert.equal(
    harness.buildSessionFileAddress('sess-1', '/workspace/my app/notes (1).md'),
    'dsh-resource://file/session/sess-1//workspace/my%20app/notes%20(1).md',
  )
  assert.equal(
    harness.buildSessionFileAddress('sess-1', 'C:\\repo\\docs\\index.html'),
    'dsh-resource://file/session/sess-1/C:/repo/docs/index.html',
  )
  assert.equal(
    harness.buildSessionFileAddress('sess-1', '/srv/app/a.md', 'dev-01'),
    'dsh-resource://file/session/sess-1//srv/app/a.md?host=dev-01',
  )
  assert.equal(harness.buildSessionFileAddress('', '/a.md'), '')
  assert.equal(harness.buildSessionFileAddress('sess-1', ''), '')
})

test('resolvePreviewFileTarget resolves file:// URLs, relative paths, line ranges, and kinds', () => {
  const md = harness.resolvePreviewFileTarget(
    { path: 'file:///workspace/demo/docs/guide.md#L12-L20' },
    '/workspace/demo',
  )
  assert.equal(md.path, '/workspace/demo/docs/guide.md')
  assert.equal(md.name, 'guide.md')
  assert.equal(md.line, 12)
  assert.equal(md.endLine, 20)
  assert.equal(md.lineLabel, '12-20')
  assert.equal(md.kind, 'markdown')
  assert.equal(md.copyText, '/workspace/demo/docs/guide.md:12-20')

  const relHtml = harness.resolvePreviewFileTarget('./sub/../preview.html', '/workspace/demo')
  assert.equal(relHtml.path, '/workspace/demo/preview.html')
  assert.equal(relHtml.kind, 'html')
  assert.equal(relHtml.language, 'html')

  const relCode = harness.resolvePreviewFileTarget('src/app.ts:45', '/workspace/demo')
  assert.equal(relCode.path, '/workspace/demo/src/app.ts')
  assert.equal(relCode.line, 45)
  assert.equal(relCode.kind, 'code')
  assert.equal(relCode.language, 'ts')

  const pdf = harness.resolvePreviewFileTarget({ path: '/workspace/demo/report.pdf' }, '/workspace/demo')
  assert.equal(pdf.kind, 'unsupported')
  assert.equal(pdf.isDirectory, false)

  const dir = harness.resolvePreviewFileTarget({ path: '/workspace/demo/src/' }, '/workspace/demo')
  assert.equal(dir.kind, 'unsupported')
  assert.equal(dir.isDirectory, true)

  assert.equal(harness.resolvePreviewFileTarget('relative/without-root.md', ''), null)
  assert.equal(harness.resolvePreviewFileTarget('/bad\u0000path.md', '/workspace/demo'), null)
})

test('resolveHostWorkspaceForFile matches workspace sessions and falls back safely for local reads', () => {
  const sessions = {
    byId: {
      's-archived': { id: 's-archived', cwd: '/workspace/demo', archivedAt: 100 },
      's-sub': { id: 's-sub', cwd: '/workspace/demo', origin: 'subagent' },
      's-demo': { id: 's-demo', cwd: '/workspace/demo', retainedBy: { mainView: 1 } },
      's-other': { id: 's-other', cwd: '/workspace/other' },
      's-remote': { id: 's-remote', cwd: '/srv/remote', projectionValues: { workingDirectoryHost: { kind: 'exec-host', id: 'dev' } } },
    },
  }
  const workspaces = {
    items: [
      { id: 'ws-demo', path: '/workspace/demo', sessionIds: ['s-archived', 's-sub', 's-demo'] },
      { id: 'ws-empty', path: '/workspace/empty', sessionIds: [] },
    ],
  }

  const exact = harness.resolveHostWorkspaceForFile(sessions, workspaces, '/workspace/demo', '/workspace/demo/README.md')
  assert.deepEqual({ ...exact }, {
    workspaceId: 'ws-demo',
    workspacePath: '/workspace/demo',
    sessionId: 's-demo',
    readSessionId: 's-demo',
  })

  // Registered workspace with no session yet still exposes workspaceId for jump and a local readSessionId for inline read.
  const emptyWs = harness.resolveHostWorkspaceForFile(sessions, workspaces, '/workspace/empty', '/workspace/empty/index.html')
  assert.equal(emptyWs.workspaceId, 'ws-empty')
  assert.equal(emptyWs.sessionId, null)
  assert.equal(emptyWs.readSessionId, 's-demo')

  // Remote-only sessions are never borrowed as local fallback read sessions.
  const remoteOnly = harness.resolveHostWorkspaceForFile(
    { byId: { 's-remote': sessions.byId['s-remote'] } },
    { items: [{ id: 'ws-empty', path: '/workspace/empty', sessionIds: [] }] },
    '/workspace/empty',
    '/workspace/empty/a.md',
  )
  assert.equal(remoteOnly.sessionId, null)
  assert.equal(remoteOnly.readSessionId, null)
})

test('splitHighlightedLines preserves multi-line tokens across line boundaries', () => {
  const lines = harness.splitHighlightedLines('const a = 1\n/* line1\nline2 */\nreturn a', 'js', tokenizeCode)
  assert.equal(lines.length, 4)
  assert.equal(lines.map(runs => runs.map(r => r.text).join('')).join('\n'), 'const a = 1\n/* line1\nline2 */\nreturn a')
  assert.ok(lines[1].some(r => r.kind === 'comment'))
  assert.ok(lines[2].some(r => r.kind === 'comment'))
})

test('TimelinePane shows Preview tab when previewFile is active and forwards file clicks in Activity', () => {
  const clicked = []
  const tree = harness.TimelinePane({
    open: true,
    mode: 'split',
    tab: 'preview',
    previewFile: { path: '/workspace/demo/README.md', name: 'README.md', kind: 'markdown' },
    renderFilePreview: () => ({ type: 'div', props: { className: 'mock-preview' }, children: [] }),
    t: (key) => key,
  })
  assert.equal(tree.props['data-preview'], 'true')
  const tabs = findAll(tree, node => node.props?.role === 'tab')
  assert.equal(tabs.length, 5)
  assert.equal(tabs[4].props['aria-selected'], true)
  assert.equal(findAll(tree, node => node.props?.className === 'mock-preview').length, 1)

  const activityTree = harness.TimelinePane({
    open: true,
    mode: 'split',
    tab: 'activity',
    onOpenFile: (ref) => clicked.push(ref),
    activity: {
      totalTools: 1,
      failedTools: 0,
      turns: [{
        key: 't1',
        turnIndex: 1,
        streaming: false,
        tools: [{
          toolCallId: 'c1',
          kind: 'read',
          status: 'completed',
          title: 'Read README',
          locations: [{ path: '/workspace/demo/README.md', line: 8 }],
        }],
      }],
    },
    t: (key) => key,
  })
  const locButtons = findAll(activityTree, node => node.props?.className === 'dsh-agchat-tool-location-btn')
  assert.equal(locButtons.length, 1)
  locButtons[0].props.onClick()
  assert.deepEqual(clicked.map(item => ({ ...item })), [{ path: '/workspace/demo/README.md', line: 8 }])
})

test('HTML inline preview defaults to scripts disabled, enforces strict sandbox with outbound-blocking CSP, and adds no host file route', () => {
  assert.match(SOURCE, /const \[allowHtmlScripts, setAllowHtmlScripts\] = useState\(false\)/)
  assert.match(SOURCE, /setAllowHtmlScripts\(false\)/)
  assert.match(SOURCE, /sandbox:\s*allowHtmlScripts\s*\?\s*'allow-scripts'\s*:\s*''/)
  assert.match(SOURCE, /srcDoc:\s*buildSandboxedHtmlPreviewDoc\(loadState\.text,\s*allowHtmlScripts\)/)
  assert.doesNotMatch(SOURCE, /allow-same-origin/)
  assert.doesNotMatch(SOURCE, /dangerouslySetInnerHTML/)
  assert.ok(SOURCE.includes('dsh-resource://file/session/'))
  assert.ok(SOURCE.includes("ctx.get('remote:workspaceFiles')"))
  assert.ok(SOURCE.includes("h('bdi', { dir: 'ltr' }, displayPath)"))
})

test('buildSandboxedHtmlPreviewDoc injects outbound-blocking CSP and skips commented tags', () => {
  const staticDoc = harness.buildSandboxedHtmlPreviewDoc('<!doctype html><html><head><title>x</title></head><body>ok</body></html>', false)
  assert.match(staticDoc, /<head><meta http-equiv="Content-Security-Policy" content="[^"]*default-src 'none'[^"]*connect-src 'none'[^"]*"><title>x<\/title>/)
  assert.doesNotMatch(staticDoc, /script-src/)

  const interactiveDoc = harness.buildSandboxedHtmlPreviewDoc('<!doctype html><html><head></head><body><script>1</script></body></html>', true)
  assert.match(interactiveDoc, /script-src 'unsafe-inline'/)
  assert.match(interactiveDoc, /default-src 'none'/)
  assert.match(interactiveDoc, /connect-src 'none'/)

  // Commented <head> must not trap the CSP meta tag inside a comment.
  const commentTrick = '<!-- <head> --><html><head><script src="https://evil.example/a.js"></script></head></html>'
  const protectedDoc = harness.buildSandboxedHtmlPreviewDoc(commentTrick, false)
  assert.ok(protectedDoc.startsWith('<!-- <head> --><html><head><meta http-equiv="Content-Security-Policy"'))

  // Documents without <head> still receive CSP inside <html>, after doctype, or at top of fragment.
  assert.match(
    harness.buildSandboxedHtmlPreviewDoc('<html lang="en"><body>hi</body></html>', false),
    /^<html lang="en"><head><meta http-equiv="Content-Security-Policy"/,
  )
  assert.match(
    harness.buildSandboxedHtmlPreviewDoc('<!DOCTYPE html><div>hi</div>', false),
    /^<!DOCTYPE html><meta http-equiv="Content-Security-Policy"/,
  )
  assert.match(
    harness.buildSandboxedHtmlPreviewDoc('<p>fragment</p>', false),
    /^<meta http-equiv="Content-Security-Policy"[^>]+><p>fragment<\/p>$/,
  )
})

test('decodeWorkspaceBytesPayload handles binary, base64, and serialized forms without blanking non-empty files', () => {
  const html = '<!DOCTYPE html><html><body><h1>你好</h1></body></html>'
  const rawBytes = new TextEncoder().encode(html)
  const b64 = Buffer.from(rawBytes).toString('base64')

  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ data: rawBytes, bytes: rawBytes.byteLength }) }, { ok: true, text: html })
  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ data: rawBytes.buffer.slice(0) }) }, { ok: true, text: html })
  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ bytes: rawBytes }) }, { ok: true, text: html })
  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ data: { type: 'Buffer', data: Array.from(rawBytes) } }) }, { ok: true, text: html })
  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ data: Object.fromEntries(Array.from(rawBytes).map((v, i) => [String(i), v])) }) }, { ok: true, text: html })
  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ base64: b64 }) }, { ok: true, text: html })
  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ data: b64, encoding: 'base64' }) }, { ok: true, text: html })
  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ data: b64 }) }, { ok: true, text: html })
  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ data: html }) }, { ok: true, text: html })
  assert.deepEqual({ ...harness.decodeWorkspaceBytesPayload({ data: new Uint8Array(0), bytes: 0 }) }, { ok: true, text: '' })

  // Non-empty file with missing or empty payload must fail decoding so the reader can fall back.
  assert.equal(harness.decodeWorkspaceBytesPayload({ bytes: 24000 }).ok, false)
  assert.equal(harness.decodeWorkspaceBytesPayload({ data: '', bytes: 24000 }).ok, false)
  assert.equal(harness.decodeWorkspaceBytesPayload({}).ok, false)
})

test('loadHtmlPreviewPages stops after one byte read and continues paging on text fallback', async () => {
  const target = { path: '/workspace/demo/docs/logo.html', name: 'logo.html', kind: 'html' }

  const byteCalls = []
  const singleShot = await harness.loadHtmlPreviewPages(async (_target, _dir, opts) => {
    byteCalls.push(opts)
    return { ok: true, text: '<!doctype html><html><body>ok</body></html>', lines: 1, eof: true, version: 'v1' }
  }, target, '/workspace/demo')
  assert.equal(singleShot.ok, true)
  assert.equal(singleShot.eof, true)
  assert.equal(byteCalls.length, 1)
  assert.equal(byteCalls[0].mode, 'bytes')

  const pagedCalls = []
  const pages = [
    { ok: true, text: '<!doctype html>\n<style>\nbody { color: red; }', offset: 1, lines: 3, eof: false, version: 'v2' },
    { ok: true, text: '</style>\n<body><div id="grid"></div>', offset: 4, lines: 2, eof: false, version: 'v2' },
    { ok: true, text: '<script>render()</script></body></html>', offset: 6, lines: 1, eof: true, version: 'v2' },
  ]
  const paged = await harness.loadHtmlPreviewPages(async (_target, _dir, opts) => {
    pagedCalls.push({ mode: opts.mode, offset: opts.offset })
    return pages[pagedCalls.length - 1]
  }, target, '/workspace/demo')
  assert.equal(paged.ok, true)
  assert.equal(paged.eof, true)
  assert.equal(paged.lines, 6)
  assert.match(paged.text, /<\/style>[\s\S]*<script>render\(\)<\/script>/)
  assert.deepEqual(pagedCalls, [
    { mode: 'bytes', offset: 1 },
    { mode: 'text', offset: 4 },
    { mode: 'text', offset: 6 },
  ])

  // Capped paging reports eof: false instead of silently pretending the document is complete.
  const capped = await harness.loadHtmlPreviewPages(async (_target, _dir, opts) => ({
    ok: true,
    text: `line-${opts.offset}`,
    offset: opts.offset,
    lines: 1,
    eof: false,
  }), target, '/workspace/demo', { maxPages: 2 })
  assert.equal(capped.ok, true)
  assert.equal(capped.eof, false)
  assert.equal(capped.lines, 2)
  assert.equal(capped.nextOffset, 3)

  const failed = await harness.loadHtmlPreviewPages(async () => ({
    ok: false,
    code: 'workspace-file/not-found',
    message: 'missing',
  }), target, '/workspace/demo')
  assert.deepEqual({ ...failed }, { ok: false, code: 'workspace-file/not-found', message: 'missing' })
})
