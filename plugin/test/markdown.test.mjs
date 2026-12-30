import assert from 'node:assert/strict'
import test from 'node:test'
import { createMarkdownRenderer, decodeEntities, isUnclosedCodeFence, parseConversationRef, parseFileRef, safeHref, tokenizeCode } from '../src/markdown.js'

/**
 * Contract tests for the safe Markdown renderer.
 *
 * The renderer is pure: it receives React's `createElement` and returns plain
 * element descriptions, so these tests inspect the tree without React or a DOM.
 * They pin the two promises the transcript relies on — common Markdown becomes
 * structure, and no reply can introduce markup, load a remote image or carry a
 * `javascript:`/`data:` target.
 */

/**
 * Minimal React element factory: enough shape to walk the rendered tree.
 * @param {unknown} type - element type.
 * @param {object | null} props - element props.
 * @param {...unknown} children - children.
 * @returns {{type: unknown, props: object, children: Array<unknown>}} element.
 */
function createElement(type, props, ...children) {
  return { type, props: props === null || props === undefined ? {} : props, children }
}

const render = createMarkdownRenderer(createElement)

/**
 * Visit every element in a rendered tree.
 * @param {unknown} node - element, array or text.
 * @param {(element: {type: unknown, props: object, children: Array<unknown>}) => void} visit - callback.
 * @returns {void}
 */
function walk(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (node === null || typeof node !== 'object') return
  visit(node)
  for (const child of node.children) walk(child, visit)
}

/**
 * Collect every element in a rendered tree.
 * @param {Array<unknown>} children - rendered children.
 * @returns {Array<{type: unknown, props: object, children: Array<unknown>}>} elements.
 */
function elements(children) {
  const found = []
  walk(children, element => found.push(element))
  return found
}

/**
 * Concatenate the text of a rendered subtree.
 * @param {unknown} node - element, array or text.
 * @returns {string} visible text.
 */
function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return textOf(node.children)
}

/**
 * Find the first element of one type.
 * @param {Array<unknown>} children - rendered children.
 * @param {string} type - element type.
 * @returns {object | undefined} element.
 */
function first(children, type) {
  return elements(children).find(element => element.type === type)
}

const FORBIDDEN_TYPES = ['script', 'style', 'iframe', 'object', 'embed', 'img', 'form', 'input', 'svg', 'math']

test('common block structure renders as semantic elements', () => {
  const nodes = render([
    '# Title',
    '',
    '## Subtitle',
    '',
    'A **bold** and *soft* and ~~gone~~ phrase with `inline`.',
    '',
    '- one',
    '- two',
    '  - nested',
    '',
    '3. three',
    '4. four',
    '',
    '> quoted',
    '',
    '---',
  ].join('\n'))

  assert.equal(textOf(first(nodes, 'h1')), 'Title')
  assert.equal(textOf(first(nodes, 'h2')), 'Subtitle')
  assert.equal(textOf(first(nodes, 'strong')), 'bold')
  assert.equal(textOf(first(nodes, 'em')), 'soft')
  assert.equal(textOf(first(nodes, 'del')), 'gone')
  assert.equal(textOf(first(nodes, 'code')), 'inline')

  const lists = elements(nodes).filter(element => element.type === 'ul' || element.type === 'ol')
  assert.equal(lists.filter(element => element.type === 'ul').length, 2, 'the outer and nested unordered lists render')
  const ordered = lists.find(element => element.type === 'ol')
  assert.equal(ordered.props.start, 3, 'an ordered list keeps its start number')
  assert.equal(elements(nodes).filter(element => element.type === 'li').length, 5)
  assert.equal(textOf(first(nodes, 'blockquote')), 'quoted')
  assert.ok(first(nodes, 'hr'), 'a thematic break renders')
})

test('task lists keep their checked state as static glyphs including [/] in-progress markers', () => {
  const nodes = render('- [ ] todo\n- [/] working on **step**\n- [x] done')
  const glyphs = elements(nodes).filter(element => element.props.className === 'dsh-agchat-md-checkbox')
  assert.equal(glyphs.length, 3)
  assert.equal(textOf(glyphs[0]), '☐ ')
  assert.equal(glyphs[0].props['data-state'], 'unchecked')
  assert.equal(textOf(glyphs[1]), '◐ ')
  assert.equal(glyphs[1].props['data-state'], 'in-progress')
  assert.equal(textOf(glyphs[2]), '☑ ')
  assert.equal(glyphs[2].props['data-state'], 'checked')
  assert.match(textOf(nodes), /todo/)
  assert.match(textOf(nodes), /working on step/)
  assert.doesNotMatch(textOf(nodes), /\[\/\]/)
  assert.match(textOf(nodes), /done/)

  // Loose task list separated by blank lines also renders [/] as a checkbox glyph.
  const loose = render('- [/] loose **task**\n\n- [x] finished')
  const looseGlyphs = elements(loose).filter(element => element.props.className === 'dsh-agchat-md-checkbox')
  assert.equal(looseGlyphs.length, 2)
  assert.equal(textOf(looseGlyphs[0]), '◐ ')
  assert.equal(looseGlyphs[0].props['data-state'], 'in-progress')
  assert.equal(elements(loose).filter(element => element.type === 'li' && element.props.className === 'dsh-agchat-md-task-item').length, 2)
})

test('tables render headers, rows and alignment', () => {
  const nodes = render('| left | right |\n| :--- | ---: |\n| a | b |\n| c | d |')
  const table = first(nodes, 'table')
  assert.ok(table, 'table element')
  const headCells = elements([table]).filter(element => element.type === 'th')
  const bodyCells = elements([table]).filter(element => element.type === 'td')
  assert.equal(headCells.length, 2)
  assert.equal(bodyCells.length, 4)
  assert.equal(textOf(headCells[0]), 'left')
  assert.equal(headCells[0].props.style.textAlign, 'left')
  assert.equal(headCells[1].props.style.textAlign, 'right')
  assert.equal(textOf(bodyCells[3]), 'd')

  const meta = elements(nodes).find(element => element.props.className === 'dsh-agchat-md-table-meta')
  assert.equal(textOf(meta), '2 × 2')
  const copyBtn = elements(nodes).find(element => element.type === 'button' && element.props.className === 'dsh-agchat-md-copy')
  assert.ok(copyBtn, 'table header renders a copy button')
  assert.equal(copyBtn.props.title, 'Copy table')
})

test('fenced code stays escaped text and carries a copy control', () => {
  const source = 'const html = "<b>&amp;</b>"\nconsole.log(html)'
  const nodes = render(`\`\`\`js\n${source}\n\`\`\`\n`, { copyLabel: '复制代码' })
  const code = first(nodes, 'code')
  assert.equal(textOf(code), source, 'code content is literal, entities included')
  const button = first(nodes, 'button')
  assert.ok(button, 'copy button')
  assert.equal(button.props['aria-label'], '复制代码')
  assert.equal(button.props.title, '复制代码')
  assert.equal(textOf(button), '复制代码')
  assert.equal(elements(nodes).filter(element => element.type === 'div' && element.props.className === 'dsh-agchat-md-code').length, 1)
})

test('the copy control writes the fence to the clipboard', () => {
  const calls = []
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText(value) { calls.push(value); return Promise.resolve() } } },
  })
  try {
    const nodes = render('```\nhello\n```', { copyLabel: 'Copy' })
    const button = first(nodes, 'button')
    button.props.onClick()
    assert.deepEqual(calls, ['hello'])
  } finally {
    if (descriptor === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', descriptor)
  }
})

test('safe links become anchors with an isolated target', () => {
  const nodes = render('[docs](https://example.com/a?b=1&c=2) and <security@example.com>')
  const anchors = elements(nodes).filter(element => element.type === 'a')
  assert.equal(anchors.length, 2)
  assert.equal(anchors[0].props.href, 'https://example.com/a?b=1&c=2')
  assert.equal(anchors[0].props.target, '_blank')
  assert.equal(anchors[0].props.rel, 'noopener noreferrer')
  assert.equal(anchors[0].props['data-external'], 'true')
  assert.equal(textOf(anchors[0]), 'docs')
  assert.equal(anchors[1].props.href, 'mailto:security@example.com')
  assert.equal(anchors[1].props['data-external'], undefined)
})

test('unsafe and relative targets render literally, never as navigation', () => {
  const nodes = render([
    '[bad](javascript:alert(1))',
    '[encoded](java&colon;script:alert(1))',
    '[blob](data:text/html,<script>alert(1)</script>)',
    '[file](./local.md)',
    '[protocol relative](//example.com/x)',
    '[sneaky](java\nscript:alert(1))',
  ].join('\n\n'))
  assert.equal(elements(nodes).filter(element => element.type === 'a').length, 0)
  const literals = elements(nodes).filter(element => element.props.className === 'dsh-agchat-md-link-literal')
  assert.equal(literals.length, 5, 'the split-scheme target does not even parse as a link')
  assert.match(textOf(literals[0]), /bad \(javascript:alert\(1\)\)/)
  assert.match(textOf(literals[3]), /file \(\.\/local\.md\)/)
})

test('images never load and raw HTML stays literal text', () => {
  const nodes = render([
    '![alt text](https://example.com/tracker.png)',
    '',
    '<script>alert(1)</script>',
    '',
    '<iframe src="https://example.com"></iframe>',
    '',
    '<b>bold</b> and <img src=x onerror=alert(1)>',
  ].join('\n'))
  const found = elements(nodes)
  for (const element of found) {
    if (typeof element.type === 'string') {
      assert.ok(!FORBIDDEN_TYPES.includes(element.type), `unexpected element <${element.type}>`)
    }
    assert.ok(!('dangerouslySetInnerHTML' in element.props), 'no element injects HTML')
    if ('href' in element.props) {
      assert.match(String(element.props.href), /^(?:https?:\/\/|mailto:)/i)
    }
  }
  const text = textOf(nodes)
  assert.match(text, /!\[alt text\]\(https:\/\/example\.com\/tracker\.png\)/)
  assert.match(text, /<script>alert\(1\)<\/script>/)
  assert.match(text, /<iframe src="https:\/\/example\.com"><\/iframe>/)
  assert.match(text, /<img src=x onerror=alert\(1\)>/)
})

test('streaming prefixes never throw and never drop text', () => {
  const document = [
    '# Streaming',
    '',
    'A **bold** and `code` and [link](https://example.com).',
    '',
    '- one',
    '- two',
    '',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```js',
    'const x = "<b>"',
    '```',
    '',
    '~~~',
    'unclosed fence in progress',
  ].join('\n')
  for (let index = 0; index <= document.length; index += 3) {
    const partial = document.slice(0, index)
    assert.doesNotThrow(() => render(partial), `prefix of length ${index}`)
    const text = textOf(render(partial))
    assert.ok(partial === '' || text.length > 0, `prefix of length ${index} keeps visible text`)
  }
  for (const partial of ['**bold', '`code', '```js\nconst x = 1', '[label](', '| a |', '<div', '~~strike']) {
    assert.doesNotThrow(() => render(partial), partial)
    assert.ok(textOf(render(partial)).length > 0, partial)
  }
})

test('empty input renders nothing', () => {
  assert.deepEqual(render(''), [])
  assert.deepEqual(render(null), [])
  assert.deepEqual(render(undefined), [])
})

test('deep nesting is bounded instead of overflowing the stack', () => {
  const quotes = `${'>'.repeat(2000)} deep`
  assert.doesNotThrow(() => render(quotes))
  assert.match(textOf(render(quotes)), /deep/)
  const nested = Array.from({ length: 80 }, (_, index) => `${'  '.repeat(index)}- item ${index}`).join('\n')
  assert.doesNotThrow(() => render(nested))
  assert.match(textOf(render(nested)), /item 79/)
})

test('entities in prose decode, entities in code stay literal', () => {
  assert.equal(decodeEntities('a &amp; b &lt;x&gt; &copy; &#65; &#x1F600;'), 'a & b <x> © A 😀')
  assert.equal(decodeEntities('&bogus; &amp'), '&bogus; &amp', 'unknown or incomplete entities stay literal')
  assert.equal(decodeEntities('&#0; &#xD800; &#x110000;'), '&#0; &#xD800; &#x110000;')
  const nodes = render('Tom &amp; Jerry')
  assert.equal(textOf(nodes), 'Tom & Jerry')
  const code = first(render('`&amp;`'), 'code')
  assert.equal(textOf(code), '&amp;')
})

test('safeHref accepts only navigable schemes', () => {
  for (const value of ['https://example.com', 'HTTP://example.com', ' http://example.com ', 'mailto:a@b.example']) {
    assert.equal(typeof safeHref(value), 'string', value)
  }
  for (const value of [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'java\nscript:alert(1)',
    'java&colon;script:alert(1)',
    'jav&#x61;script:alert(1)',
    '&#106;avascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//example.com/x',
    './relative.md',
    '#anchor',
    '',
    '   ',
    null,
    42,
  ]) {
    assert.equal(safeHref(value), null, JSON.stringify(value))
  }
})

test('recent renders are memoized per copy label', () => {
  const firstRender = render('# Cached')
  const secondRender = render('# Cached')
  assert.equal(firstRender, secondRender)
  const otherLabel = render('# Cached', { copyLabel: 'Copy' })
  assert.notEqual(firstRender, otherLabel)
})

test('streaming load keeps the cache bounded without dropping text', () => {
  const local = createMarkdownRenderer(createElement)
  for (let index = 0; index < 200; index += 1) {
    const text = `${'prefix '.repeat(index % 20)}entry ${index}`
    assert.equal(textOf(local(text)).includes(`entry ${index}`), true)
  }
  const huge = `start ${'long '.repeat(110000)}end`
  assert.ok(textOf(local(huge)).startsWith('start'))
  assert.ok(textOf(local(huge)).endsWith('end'))
})

test('the code copy control toggles temporary visual feedback attributes without changing text', async () => {
  const attrs = new Map()
  const fakeButton = {
    setAttribute(name, value) { attrs.set(name, value) },
    removeAttribute(name) { attrs.delete(name) },
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText() { return Promise.resolve() } } },
  })
  try {
    const nodes = render('```js\nconst a = 1\n```', { copyLabel: 'Copy' })
    const button = first(nodes, 'button')
    button.props.onClick({ currentTarget: fakeButton })
    await Promise.resolve()
    assert.equal(attrs.get('data-copied'), 'true')
    assert.equal(attrs.has('data-copy-failed'), false)
    assert.equal(textOf(button), 'Copy')
  } finally {
    if (descriptor === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', descriptor)
  }
})

test('parseFileRef parses local file:// paths, line ranges, Windows paths and rejects remote/non-file URLs', () => {
  assert.deepEqual(
    parseFileRef('file:///workspace/dsh-acp-agy/plugin/client.js#L4922-L5045'),
    {
      path: '/workspace/dsh-acp-agy/plugin/client.js',
      name: 'client.js',
      line: '4922-5045',
      copyText: '/workspace/dsh-acp-agy/plugin/client.js:4922-5045',
    },
  )
  assert.deepEqual(
    parseFileRef('file:///workspace/my%20app/notes.md#L12'),
    {
      path: '/workspace/my app/notes.md',
      name: 'notes.md',
      line: '12',
      copyText: '/workspace/my app/notes.md:12',
    },
  )
  assert.deepEqual(
    parseFileRef('file:///C:/Users/dev/app.ts#L10-L10'),
    {
      path: 'C:/Users/dev/app.ts',
      name: 'app.ts',
      line: '10',
      copyText: 'C:/Users/dev/app.ts:10',
    },
  )
  assert.deepEqual(
    parseFileRef('file://localhost/workspace/plugin/'),
    {
      path: '/workspace/plugin/',
      name: 'plugin/',
      line: '',
      copyText: '/workspace/plugin/',
    },
  )
  assert.deepEqual(
    parseFileRef('file:///workspace/app/(dashboard)/page.tsx#L12'),
    {
      path: '/workspace/app/(dashboard)/page.tsx',
      name: 'page.tsx',
      line: '12',
      copyText: '/workspace/app/(dashboard)/page.tsx:12',
    },
  )
  assert.deepEqual(
    parseFileRef('file:///workspace/notes%20(1).md'),
    {
      path: '/workspace/notes (1).md',
      name: 'notes (1).md',
      line: '',
      copyText: '/workspace/notes (1).md',
    },
  )
  for (const rejected of [
    'file://evil.example.com/share/a.txt',
    'file://C:/Users/dev/app.ts',
    'file:///workspace/a\nb.txt',
    'file:///workspace/a\u0000b.txt',
    'file:///workspace/\u001b[31ma.txt',
    'file:///workspace/a&#10;b.txt',
    'file:///workspace/a%0Ab.txt',
    'file:///workspace/a%00b.txt',
    'file:///workspace/a%7Fb.txt',
    'file:///',
    'https://example.com/a.js',
    './local.md',
    'javascript:alert(1)',
    '',
    null,
  ]) {
    assert.equal(parseFileRef(rejected), null, String(rejected))
  }
})

test('file:// links render as compact copyable pills without navigable file anchors', async () => {
  const calls = []
  const attrs = new Map()
  const fakeButton = {
    setAttribute(name, value) { attrs.set(name, value) },
    removeAttribute(name) { attrs.delete(name) },
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText(value) { calls.push(value); return Promise.resolve() } } },
  })
  try {
    const md = [
      'See [client.js](file:///workspace/dsh-acp-agy/plugin/client.js#L4922-L5045),',
      '[client.js:4922-5045](file:///workspace/dsh-acp-agy/plugin/client.js#L4922-L5045),',
      '[file:///workspace/a.ts#L9](file:///workspace/a.ts#L9),',
      '[page.tsx](file:///workspace/app/(dashboard)/page.tsx#L12),',
      '[notes (1).md](file:///workspace/notes%20(1).md),',
      'and [remote](file://evil.example.com/a.txt).',
    ].join(' ')
    const nodes = render(md, { copyPathLabel: '点击复制路径' })
    assert.equal(elements(nodes).filter(el => el.type === 'a').length, 0, 'never emit <a href="file://...">')
    const buttons = elements(nodes).filter(el => el.type === 'button' && el.props.className === 'dsh-agchat-md-file')
    assert.equal(buttons.length, 5)

    // Compact label + line suffix without duplicating when label already carries line range.
    assert.equal(textOf(buttons[0]), 'client.js:4922-5045')
    assert.equal(buttons[0].props.title, '/workspace/dsh-acp-agy/plugin/client.js:4922-5045 · 点击复制路径')
    assert.equal(textOf(buttons[1]), 'client.js:4922-5045')
    assert.equal(textOf(buttons[2]), 'a.ts:9')
    assert.equal(textOf(buttons[3]), 'page.tsx:12')
    assert.equal(buttons[3].props.title, '/workspace/app/(dashboard)/page.tsx:12 · 点击复制路径')
    assert.equal(textOf(buttons[4]), 'notes (1).md')
    assert.equal(buttons[4].props.title, '/workspace/notes (1).md · 点击复制路径')

    // Non-local file:// host stays literal text.
    const literals = elements(nodes).filter(el => el.props.className === 'dsh-agchat-md-link-literal')
    assert.equal(literals.length, 1)
    assert.match(textOf(literals[0]), /remote \(file:\/\/evil\.example\.com\/a\.txt\)/)

    // Clicking copies `path:line` and toggles feedback.
    buttons[0].props.onClick({ currentTarget: fakeButton })
    await Promise.resolve()
    assert.deepEqual(calls, ['/workspace/dsh-acp-agy/plugin/client.js:4922-5045'])
    assert.equal(attrs.get('data-copied'), 'true')

    // When `onOpenFile` is provided, clicking delegates to preview first and
    // falls back to copying only when `onOpenFile` explicitly returns false.
    const opened = []
    const previewNodes = render('Open [README.md](file:///workspace/README.md#L10)', {
      copyPathLabel: '点击复制路径',
      openFileLabel: '点击预览',
      onOpenFile: (ref) => {
        opened.push(ref)
        return true
      },
    })
    const previewButtons = elements(previewNodes).filter(el => el.type === 'button' && el.props.className === 'dsh-agchat-md-file')
    assert.equal(previewButtons.length, 1)
    assert.equal(previewButtons[0].props['data-file-action'], 'preview')
    assert.equal(previewButtons[0].props.title, '/workspace/README.md:10 · 点击预览')
    previewButtons[0].props.onClick({ currentTarget: fakeButton })
    await Promise.resolve()
    assert.deepEqual(opened, [{ path: '/workspace/README.md', name: 'README.md', line: '10', copyText: '/workspace/README.md:10' }])
    assert.equal(calls.length, 1, 'handled preview does not overwrite clipboard')

    const fallbackNodes = render('Open [README.md](file:///workspace/README.md)', {
      openFileLabel: '点击预览',
      onOpenFile: () => false,
    })
    const fallbackButtons = elements(fallbackNodes).filter(el => el.type === 'button' && el.props.className === 'dsh-agchat-md-file')
    fallbackButtons[0].props.onClick({ currentTarget: fakeButton })
    await Promise.resolve()
    assert.equal(calls.at(-1), '/workspace/README.md')
  } finally {
    if (descriptor === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', descriptor)
  }
})

test('conversation:// links render as compact non-navigable pills with 8-char short ids', () => {
  assert.deepEqual(
    parseConversationRef('conversation://b91077f9-d005-4ba5-9bf4-3d68c99753ad'),
    { id: 'b91077f9-d005-4ba5-9bf4-3d68c99753ad', shortId: 'b91077f9' },
  )
  assert.deepEqual(
    parseConversationRef('conversation://short'),
    { id: 'short', shortId: 'short' },
  )
  assert.equal(parseConversationRef('conversation://'), null)
  assert.equal(parseConversationRef('conversation://bad id with spaces'), null)
  assert.equal(parseConversationRef('https://example.com'), null)

  const nodes = render('See [Previous plan](conversation://b91077f9-d005-4ba5-9bf4-3d68c99753ad) for details.')
  assert.equal(elements(nodes).filter(el => el.type === 'a').length, 0, 'never emit <a href="conversation://...">')
  const pills = elements(nodes).filter(el => el.type === 'span' && el.props.className === 'dsh-agchat-md-conv')
  assert.equal(pills.length, 1)
  assert.equal(textOf(pills[0]), 'Previous planb91077f9')
  assert.equal(pills[0].props.title, 'b91077f9-d005-4ba5-9bf4-3d68c99753ad')
})

test('tokenizeCode highlights supported languages with zero innerHTML and verbatim text preservation', () => {
  const samples = [
    ['js', 'const total = 42 // answer\nreturn `ok ${total}`'],
    ['python', '# comment\ndef run(x=None):\n  return "hi"'],
    ['json', '{"enabled": true, "count": 3}'],
    ['diff', '@@ -1,2 +1,2 @@\n-old\n+new\n same'],
    ['sql', 'SELECT id, name FROM users WHERE active = true;'],
    ['yaml', 'mode: offline\nretries: 3 # bounded'],
    ['bash', 'echo "hello" && ls -la'],
  ]
  for (const [lang, code] of samples) {
    const tokens = tokenizeCode(code, lang)
    assert.ok(Array.isArray(tokens) && tokens.length > 0, `expected tokens for ${lang}`)
    assert.equal(tokens.map(token => token.text).join(''), code, `${lang} tokens must reconstruct source verbatim`)
    assert.ok(tokens.some(token => token.type !== null), `${lang} should classify at least one token`)
    const tree = render(`\`\`\`${lang}\n${code}\n\`\`\``)
    const codeEl = elements(tree).find(el => el.type === 'code')
    assert.equal(textOf(codeEl), code, `${lang} rendered code must equal source verbatim`)
    assert.ok(elements(codeEl).some(el => typeof el.props.className === 'string' && el.props.className.startsWith('dsh-agchat-hl-')))
  }

  // Unknown language or oversized block falls back to plain text verbatim.
  assert.equal(tokenizeCode('plain text', 'unknownlang'), null)
  const huge = 'const x = 1;\n'.repeat(3000)
  assert.equal(tokenizeCode(huge, 'js'), null)
})

test('mermaid fences delegate to options.renderMermaid when supplied and stay plain code otherwise', () => {
  const src = '```mermaid\ngraph TD\n  A --> B\n```'
  const plain = render(src)
  assert.equal(elements(plain).some(el => el.type === 'svg'), false)
  assert.equal(textOf(elements(plain).find(el => el.type === 'code')), 'graph TD\n  A --> B')

  let seen = null
  const custom = render(src, {
    renderMermaid(code, key) {
      seen = { code, key }
      return createElement('div', { key, className: 'custom-mermaid' }, code)
    },
  })
  assert.equal(seen?.code, 'graph TD\n  A --> B')
  assert.ok(elements(custom).some(el => el.props.className === 'custom-mermaid'))
})

test('streaming reuses completed top-level blocks by identity and defers unclosed fence highlighting', () => {
  const localRender = createMarkdownRenderer(createElement)
  const firstPass = localRender('# Intro\n\nParagraph one.\n\n```js\nconst a = 1', { streaming: true })
  const secondPass = localRender('# Intro\n\nParagraph one.\n\n```js\nconst a = 1\nconst b = 2', { streaming: true })
  assert.equal(firstPass.length, 3)
  assert.equal(secondPass.length, 3)
  assert.equal(secondPass[0], firstPass[0], 'settled heading block keeps element identity')
  assert.equal(secondPass[1], firstPass[1], 'settled paragraph block keeps element identity')
  assert.notEqual(secondPass[2], firstPass[2], 'growing tail code block updates')
  assert.equal(secondPass[2].props['data-streaming-code'], 'true')
  assert.equal(elements(secondPass[2]).some(el => typeof el.props.className === 'string' && el.props.className.startsWith('dsh-agchat-hl-')), false,
    'unclosed streaming fence defers syntax tokenization')

  const closedPass = localRender('# Intro\n\nParagraph one.\n\n```js\nconst a = 1\nconst b = 2\n```', { streaming: true })
  assert.equal(closedPass[0], firstPass[0], 'settled prefix still reuses cached blocks once fence closes')
  assert.equal(closedPass[2].props['data-streaming-code'], undefined)
  assert.ok(elements(closedPass[2]).some(el => typeof el.props.className === 'string' && el.props.className.startsWith('dsh-agchat-hl-')),
    'closed fence highlights immediately even while reply is still streaming')

  // Unclosed mermaid fence during streaming waits before invoking custom mermaid renderer.
  let mermaidCalls = 0
  const streamingMermaid = localRender('```mermaid\ngraph TD\n  A --> B', {
    streaming: true,
    renderMermaid(code, meta) {
      mermaidCalls += 1
      return createElement('div', { key: meta.key, className: 'custom-mermaid' }, code)
    },
  })
  assert.equal(mermaidCalls, 0)
  assert.equal(streamingMermaid[0].props['data-streaming-code'], 'true')
  localRender('```mermaid\ngraph TD\n  A --> B\n```', {
    streaming: true,
    renderMermaid(code, meta) {
      mermaidCalls += 1
      return createElement('div', { key: meta.key, className: 'custom-mermaid' }, code)
    },
  })
  assert.equal(mermaidCalls, 1)

  assert.equal(isUnclosedCodeFence({ type: 'code', raw: '```js\nconst x = 1' }), true)
  assert.equal(isUnclosedCodeFence({ type: 'code', raw: '```js\nconst x = 1\n```' }), false)
  assert.equal(isUnclosedCodeFence({ type: 'code', raw: '    indented()' }), false)
  assert.equal(isUnclosedCodeFence({ type: 'paragraph', raw: '```js' }), false)
})

test('strikethrough requires double tildes so literal single tildes stay plain text', () => {
  const single = render('cost ~5K/d (~10K/w) in ~/config/app.yaml and ~foo~')
  assert.equal(elements(single).some(el => el.type === 'del'), false)
  assert.equal(textOf(single), 'cost ~5K/d (~10K/w) in ~/config/app.yaml and ~foo~')

  const double = render('keep ~~strike~~ and ~~a ~b~ c~~ and ~~**bold**~~')
  const dels = elements(double).filter(el => el.type === 'del')
  assert.deepEqual(dels.map(textOf), ['strike', 'a ~b~ c', 'bold'])
})
