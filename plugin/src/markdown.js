/**
 * Safe streaming Markdown for assistant text.
 *
 * The parser is `marked`'s lexer (`marked` only tokenizes; no HTML string is
 * ever produced). This module renders those tokens straight into React
 * elements through an injected `createElement`, so the transcript never sets
 * `innerHTML`: raw HTML in a reply stays visible as text, links are limited to
 * `http(s)` and `mailto`, and images stay their literal Markdown source instead
 * of loading a remote URL. Unknown tokens fall back to their text.
 *
 * `createMarkdownRenderer()` returns a `renderMarkdown(text, labels)` function
 * that parses the text synchronously on every call and memoizes recent results,
 * which is what makes streaming rerenders cheap.
 *
 * Written for the browser chunk `client.markdown.js`; tests import this module
 * directly with Node.
 */
import { Marked } from 'marked'

/**
 * Custom Marked parser requiring standard double tildes (`~~text~~`) for GFM
 * strikethrough so literal single tildes (such as `~5K/d` or `~foo~`) stay
 * plain text instead of rendering as deleted text.
 */
const DOUBLE_TILDE_DEL = /^~~(?=\S)(?!~)([\s\S]*?\S)~~(?!~)/
const markdownParser = new Marked({
  tokenizer: {
    del(src) {
      const match = DOUBLE_TILDE_DEL.exec(src)
      if (match === null) return undefined
      return {
        type: 'del',
        raw: match[0],
        text: match[1],
        tokens: this.lexer.inlineTokens(match[1]),
      }
    },
  },
})
const lexer = src => markdownParser.lexer(src)

/** Deepest block or inline nesting rendered structurally; deeper input is flattened to text. */
const MAX_DEPTH = 24
/** Rendered texts kept for rerenders (streaming, polling, locale changes). */
const MAX_CACHED = 64
/** Character budget for cached source texts, so a huge reply cannot pin unbounded memory. */
const MAX_CACHED_CHARS = 512 * 1024
/** Individual top-level blocks kept for streaming prefix reuse. */
const MAX_BLOCK_CACHED = 256
/** Character budget for cached top-level blocks. */
const MAX_BLOCK_CACHED_CHARS = 256 * 1024
/** Languages longer than this are truncated in the code-block header. */
const MAX_LANG = 24
/** URL schemes an assistant link may navigate to. Everything else renders literally. */
const SAFE_SCHEME = /^(?:https?:|mailto:)/i

/**
 * Detect whether a fenced code token has not yet received its closing fence
 * during streaming, so syntax highlighting and diagram parsing can wait until
 * the block stabilizes.
 * @param {unknown} token - top-level marked token.
 * @returns {boolean} true when `token` is an unclosed fenced code block.
 */
export function isUnclosedCodeFence(token) {
  if (token === null || typeof token !== 'object' || token.type !== 'code') return false
  if (typeof token.raw !== 'string' || token.raw === '') return false
  const lines = token.raw.split(/\r?\n/)
  if (lines.length === 0) return false
  const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0])
  if (openMatch === null) return false
  const fenceChar = openMatch[1][0]
  const fenceLen = openMatch[1].length
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.replace(/[ \t]+$/, '')
    const closeMatch = /^ {0,3}(`{3,}|~{3,})$/.exec(trimmed)
    if (closeMatch !== null && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
      return false
    }
  }
  return true
}

/** Named HTML entities common in Markdown prose; unknown names stay literal. */
const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  colon: ':',
  semi: ';',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  laquo: '\u00ab',
  raquo: '\u00bb',
  times: '\u00d7',
  divide: '\u00f7',
  plusmn: '\u00b1',
  deg: '\u00b0',
  micro: '\u00b5',
  middot: '\u00b7',
  bull: '\u2022',
  larr: '\u2190',
  rarr: '\u2192',
  uarr: '\u2191',
  darr: '\u2193',
  harr: '\u2194',
  check: '\u2713',
  cross: '\u2717',
  star: '\u2606',
  hearts: '\u2665',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  frac12: '\u00bd',
  frac14: '\u00bc',
  frac34: '\u00be',
  sup2: '\u00b2',
  sup3: '\u00b3',
  para: '\u00b6',
  sect: '\u00a7',
  permil: '\u2030',
}

/** One numeric entity: decimal or hexadecimal. */
const NUMERIC_ENTITY = /^#(?:(\d{1,7})|[xX]([0-9a-fA-F]{1,6}))$/
/** One candidate entity between `&` and `;`. */
const ENTITY = /&([a-zA-Z][a-zA-Z0-9]{1,31}|#(?:[0-9]{1,7}|[xX][0-9a-fA-F]{1,6}));/g

/**
 * Decode the HTML entities Markdown source may carry into a text token.
 * Unknown names and invalid code points stay exactly as written.
 * @param {string} value - text possibly containing entities.
 * @returns {string} display text.
 */
export function decodeEntities(value) {
  const text = String(value)
  if (!text.includes('&')) return text
  return text.replace(ENTITY, (match, body) => {
    const numeric = NUMERIC_ENTITY.exec(body)
    if (numeric !== null) {
      const codePoint = numeric[1] === undefined ? Number.parseInt(numeric[2], 16) : Number.parseInt(numeric[1], 10)
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match
      return String.fromCodePoint(codePoint)
    }
    const named = ENTITIES[body]
    return named === undefined ? match : named
  })
}

/**
 * Normalize a Markdown target into a navigable URL.
 * Leading control characters and whitespace are ignored when checking the
 * scheme so `java\nscript:` cannot slip through; relative targets are refused
 * because this embedded page has no file or route resolver for them.
 * @param {unknown} value - raw `href` from the lexer.
 * @returns {string | null} safe URL, or null when the target must stay literal.
 */
export function safeHref(value) {
  if (typeof value !== 'string') return null
  const href = decodeEntities(value).trim()
  if (href === '') return null
  const compact = href.replace(/[\u0000-\u0020\u007f]+/g, '')
  if (compact === '' || !SAFE_SCHEME.test(compact)) return null
  return href
}

/** Maximum code block length to syntax-highlight (keeps streaming fast). */
const MAX_HIGHLIGHT_CHARS = 32768

const LANG_ALIASES = {
  js: 'cstyle', javascript: 'cstyle', jsx: 'cstyle', mjs: 'cstyle', cjs: 'cstyle',
  ts: 'cstyle', typescript: 'cstyle', tsx: 'cstyle',
  go: 'cstyle', golang: 'cstyle', rs: 'cstyle', rust: 'cstyle',
  c: 'cstyle', cpp: 'cstyle', cc: 'cstyle', cxx: 'cstyle', h: 'cstyle', hpp: 'cstyle',
  java: 'cstyle', kt: 'cstyle', kotlin: 'cstyle', swift: 'cstyle', cs: 'cstyle', csharp: 'cstyle',
  py: 'python', python: 'python',
  json: 'json', jsonc: 'json',
  sh: 'shell', bash: 'shell', zsh: 'shell', shell: 'shell', ps1: 'shell', powershell: 'shell',
  css: 'css', scss: 'css', less: 'css',
  html: 'markup', xml: 'markup', svg: 'markup',
  sql: 'sql',
  yaml: 'yaml', yml: 'yaml', toml: 'yaml',
  diff: 'diff', patch: 'diff',
}

const CSTYLE_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'defer',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for', 'from',
  'func', 'function', 'if', 'impl', 'import', 'in', 'instanceof', 'interface', 'let', 'loop',
  'match', 'mod', 'mut', 'new', 'nil', 'null', 'of', 'package', 'private', 'protected', 'pub',
  'public', 'return', 'select', 'self', 'Self', 'static', 'struct', 'super', 'switch', 'this',
  'throw', 'trait', 'true', 'try', 'type', 'typeof', 'undefined', 'use', 'var', 'void', 'while',
  'yield',
])

const PYTHON_KEYWORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif',
  'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is',
  'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while',
  'with', 'yield',
])

const SHELL_KEYWORDS = new Set([
  'case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if', 'in',
  'local', 'readonly', 'return', 'set', 'then', 'unset', 'until', 'while',
])

const SQL_KEYWORDS = new Set([
  'all', 'alter', 'and', 'as', 'asc', 'between', 'by', 'case', 'create', 'delete', 'desc',
  'distinct', 'drop', 'else', 'end', 'exists', 'false', 'from', 'group', 'having', 'in', 'index',
  'inner', 'insert', 'into', 'is', 'join', 'left', 'like', 'limit', 'not', 'null', 'offset',
  'on', 'or', 'order', 'outer', 'primary', 'right', 'select', 'set', 'table', 'then', 'true',
  'union', 'update', 'values', 'when', 'where',
])

/**
 * Parse a `conversation://<id>` reference into a compact non-navigable pill.
 * Never widens the navigable URL scheme whitelist; matches CLI 8-char short IDs.
 * @param {unknown} value - raw `href` from the lexer.
 * @returns {{id: string, shortId: string} | null} parsed conversation reference.
 */
export function parseConversationRef(value) {
  if (typeof value !== 'string') return null
  const href = decodeEntities(value).trim()
  if (href === '' || /[\u0000-\u0020\u007f]/.test(href)) return null
  if (!/^conversation:\/\//i.test(href)) return null
  const rest = href.slice('conversation://'.length).replace(/^\/+/, '')
  const cut = rest.search(/[/?#]/)
  const id = cut >= 0 ? rest.slice(0, cut) : rest
  if (id === '' || id.length > 256) return null
  return { id, shortId: id.slice(0, 8) }
}

/**
 * Lightweight zero-dependency syntax tokenizer that preserves the exact source
 * string verbatim (concatenating emitted tokens always equals `code`).
 * @param {string} code - raw code fence text.
 * @param {string} lang - normalized fence language name.
 * @returns {Array<{kind: string | null, text: string}> | null} token runs, or null when unhighlighted.
 */
export function tokenizeCode(code, lang) {
  if (typeof code !== 'string' || code === '' || code.length > MAX_HIGHLIGHT_CHARS) return null
  const family = LANG_ALIASES[typeof lang === 'string' ? lang.toLowerCase() : '']
  if (family === undefined) return null
  const tokens = []
  const push = (kind, text) => {
    if (text === '') return
    const prev = tokens.at(-1)
    if (prev !== undefined && prev.kind === kind) prev.text += text
    else tokens.push({ kind, text })
  }

  if (family === 'diff') {
    const lines = code.split(/(\r?\n)/)
    for (let i = 0; i < lines.length; i += 1) {
      const part = lines[i]
      if (i % 2 === 1) { push(null, part); continue }
      if (part.startsWith('+++') || part.startsWith('---') || part.startsWith('@@') || part.startsWith('diff ')) {
        push('meta', part)
      } else if (part.startsWith('+')) {
        push('add', part)
      } else if (part.startsWith('-')) {
        push('del', part)
      } else {
        push(null, part)
      }
    }
    return tokens
  }

  if (family === 'markup') {
    const re = /<!--[\s\S]*?-->|<\/?[A-Za-z][\w:-]*|\/?>|"[^"]*"|'[^']*'|([A-Za-z_:][\w:.-]*)(?=\s*=)/g
    let last = 0
    for (let m = re.exec(code); m !== null; m = re.exec(code)) {
      if (m.index > last) push(null, code.slice(last, m.index))
      const text = m[0]
      if (text.startsWith('<!--')) push('comment', text)
      else if (text.startsWith('<') || text === '>' || text === '/>') push('keyword', text)
      else if (text.startsWith('"') || text.startsWith("'")) push('string', text)
      else push('attr', text)
      last = re.lastIndex
    }
    if (last < code.length) push(null, code.slice(last))
    return tokens
  }

  if (family === 'yaml') {
    const lines = code.split(/(\r?\n)/)
    for (let i = 0; i < lines.length; i += 1) {
      const part = lines[i]
      if (i % 2 === 1) { push(null, part); continue }
      const commentOnly = /^\s*#/.test(part)
      if (commentOnly) { push('comment', part); continue }
      const kv = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/.exec(part)
      if (kv !== null) {
        push(null, kv[1])
        push('attr', kv[2])
        push(null, kv[3])
        const val = kv[4]
        if (/^(?:true|false|null|~)\b/i.test(val)) push('keyword', val)
        else if (/^-?\d+(?:\.\d+)?$/.test(val.trim())) push('number', val)
        else if (/^["']/.test(val.trim())) push('string', val)
        else push(null, val)
      } else {
        push(null, part)
      }
    }
    return tokens
  }

  let re
  let keywords = null
  if (family === 'json') {
    re = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g
  } else if (family === 'python') {
    re = /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_]\w*\b/g
    keywords = PYTHON_KEYWORDS
  } else if (family === 'shell') {
    re = /#[^\n]*|"(?:\\.|[^"\\])*"|'[^']*'|\$\{?[A-Za-z_]\w*\}?|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/g
    keywords = SHELL_KEYWORDS
  } else if (family === 'sql') {
    re = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/g
    keywords = SQL_KEYWORDS
  } else if (family === 'css') {
    re = /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|--[A-Za-z0-9_-]+|@[A-Za-z-]+|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|s|ms)?\b|([A-Za-z-]+)(?=\s*:)/g
  } else {
    re = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b0[xXbBoO][0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?\b|\b[A-Za-z_$][\w$]*\b/g
    keywords = CSTYLE_KEYWORDS
  }

  let last = 0
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    if (m.index > last) push(null, code.slice(last, m.index))
    const text = m[0]
    let kind = null
    if (text.startsWith('//') || text.startsWith('/*') || text.startsWith('--') && family === 'sql' || text.startsWith('#') && (family === 'python' || family === 'shell')) {
      kind = 'comment'
    } else if (text.startsWith('"') || text.startsWith("'") || text.startsWith('`')) {
      if (family === 'json' && code.slice(re.lastIndex).trimStart().startsWith(':')) kind = 'attr'
      else kind = 'string'
    } else if (family === 'shell' && text.startsWith('$')) {
      kind = 'attr'
    } else if (family === 'css') {
      if (text.startsWith('--') || text.startsWith('@')) kind = 'keyword'
      else if (m[1] !== undefined) kind = 'attr'
      else kind = 'number'
    } else if (/^-?\d/.test(text)) {
      kind = 'number'
    } else if (family === 'json') {
      kind = 'keyword'
    } else if (keywords !== null) {
      const check = family === 'sql' ? text.toLowerCase() : text
      if (keywords.has(check)) kind = 'keyword'
      else if (family === 'cstyle' && /^[A-Z][A-Za-z0-9_]*$/.test(text)) kind = 'type'
    }
    push(kind, text)
    last = re.lastIndex
  }
  if (last < code.length) push(null, code.slice(last))
  return tokens
}

/**
 * Parse a local `file:///` (or `file://localhost/`) link target into a compact
 * display name, optional line/range and copyable path string.
 * Non-local hosts, relative paths and other schemes return null so they stay
 * on the existing literal/unsafe link path.
 * @param {unknown} value - raw `href` from the lexer.
 * @returns {{path: string, name: string, line: string, copyText: string} | null} parsed file reference.
 */
export function parseFileRef(value) {
  if (typeof value !== 'string') return null
  const href = decodeEntities(value).trim()
  if (href === '' || /[\u0000-\u001f\u007f]/.test(href)) return null
  if (!/^file:\/\/(?:localhost)?\//i.test(href)) return null
  const stripped = href.replace(/^file:\/\/(?:localhost)?/i, '')
  let rawPath = stripped
  let fragment = ''
  const hashAt = stripped.indexOf('#')
  if (hashAt >= 0) {
    rawPath = stripped.slice(0, hashAt)
    fragment = stripped.slice(hashAt + 1)
  }
  const queryAt = rawPath.indexOf('?')
  if (queryAt >= 0) rawPath = rawPath.slice(0, queryAt)
  let decodedPath = rawPath
  try {
    decodedPath = decodeURIComponent(rawPath)
  } catch {
    decodedPath = rawPath
  }
  if (/[\u0000-\u001f\u007f]/.test(decodedPath)) return null
  if (/^\/[A-Za-z]:\//.test(decodedPath)) decodedPath = decodedPath.slice(1)
  let line = ''
  if (fragment !== '') {
    const hashLine = /^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(fragment.trim())
    if (hashLine !== null) {
      line = hashLine[2] !== undefined && hashLine[2] !== hashLine[1]
        ? `${hashLine[1]}-${hashLine[2]}`
        : hashLine[1]
    }
  } else {
    const colonLine = /:(\d+)(?:(?::\d+)|(?:-(\d+)))?$/.exec(decodedPath)
    if (colonLine !== null && decodedPath.length > colonLine[0].length) {
      decodedPath = decodedPath.slice(0, -colonLine[0].length)
      line = colonLine[2] !== undefined && colonLine[2] !== colonLine[1]
        ? `${colonLine[1]}-${colonLine[2]}`
        : colonLine[1]
    }
  }
  if (decodedPath === '' || decodedPath === '/') return null
  const isDir = decodedPath.endsWith('/')
  const trimmedPath = isDir ? decodedPath.slice(0, -1) : decodedPath
  const lastSlash = trimmedPath.lastIndexOf('/')
  const base = lastSlash >= 0 ? trimmedPath.slice(lastSlash + 1) : trimmedPath
  const name = base === '' ? decodedPath : (isDir ? `${base}/` : base)
  const copyText = line !== '' ? `${decodedPath}:${line}` : decodedPath
  return { path: decodedPath, name, line, copyText }
}

const copyTimers = new WeakMap()

/**
 * Mark a code-copy button briefly after a clipboard attempt without mutating
 * its React-owned text node.
 * @param {Element | null | undefined} button - target copy button.
 * @param {'copied' | 'failed'} outcome - clipboard write result.
 * @returns {void}
 */
function markCopyButton(button, outcome) {
  if (button === null || button === undefined || typeof button.setAttribute !== 'function') return
  const previous = copyTimers.get(button)
  if (previous !== undefined) clearTimeout(previous)
  if (outcome === 'copied') {
    button.removeAttribute?.('data-copy-failed')
    button.setAttribute('data-copied', 'true')
  } else {
    button.removeAttribute?.('data-copied')
    button.setAttribute('data-copy-failed', 'true')
  }
  const timer = setTimeout(() => {
    copyTimers.delete(button)
    button.removeAttribute?.('data-copied')
    button.removeAttribute?.('data-copy-failed')
  }, 1600)
  timer?.unref?.()
  copyTimers.set(button, timer)
}

/**
 * Copy a code block and toggle brief visual feedback on the clicked button.
 * Clipboard access is best-effort and never throws.
 * @param {string} code - fence contents.
 * @param {Element | null | undefined} [button] - clicked copy button.
 * @returns {boolean} whether a clipboard write was requested.
 */
function copyCode(code, button) {
  try {
    const clipboard = typeof navigator === 'object' && navigator !== null ? navigator.clipboard : undefined
    if (clipboard === undefined || clipboard === null || typeof clipboard.writeText !== 'function') {
      markCopyButton(button, 'failed')
      return false
    }
    const result = clipboard.writeText(code)
    if (result !== undefined && result !== null && typeof result.then === 'function') {
      result.then(
        () => markCopyButton(button, 'copied'),
        () => markCopyButton(button, 'failed'),
      )
    } else {
      markCopyButton(button, 'copied')
    }
    return true
  } catch {
    markCopyButton(button, 'failed')
    return false
  }
}

/**
 * Build a renderer bound to one `createElement`.
 * @param {(type: unknown, props: object | null, ...children: unknown[]) => object} createElement - React's `createElement`.
 * @returns {(text: string, options?: {copyLabel?: string}) => Array<object | string>} renderer.
 */
export function createMarkdownRenderer(createElement) {
  if (typeof createElement !== 'function') throw new TypeError('createMarkdownRenderer needs React createElement')
  const h = createElement
  const cache = new Map()
  let cachedChars = 0
  const blockCache = new Map()
  let blockCachedChars = 0

  /**
   * Render one inline token list.
   * @param {Array<object>} tokens - inline tokens.
   * @param {object} context - render context carrying keys and labels.
   * @param {number} depth - current nesting depth.
   * @returns {Array<object | string>} React children.
   */
  function renderInline(tokens, context, depth) {
    if (!Array.isArray(tokens) || tokens.length === 0) return []
    if (depth > MAX_DEPTH) return [textOf(tokens)]
    const children = []
    for (const token of tokens) {
      if (token === null || typeof token !== 'object') continue
      switch (token.type) {
        case 'text':
          if (Array.isArray(token.tokens) && token.tokens.length > 0) {
            children.push(...renderInline(token.tokens, context, depth + 1))
          } else {
            children.push(decodeEntities(token.text === undefined ? '' : token.text))
          }
          break
        case 'escape':
          children.push(decodeEntities(token.text === undefined ? '' : token.text))
          break
        case 'strong':
          children.push(h('strong', { key: context.nextKey() }, renderInline(token.tokens, context, depth + 1)))
          break
        case 'em':
          children.push(h('em', { key: context.nextKey() }, renderInline(token.tokens, context, depth + 1)))
          break
        case 'del':
          children.push(h('del', { key: context.nextKey() }, renderInline(token.tokens, context, depth + 1)))
          break
        case 'codespan':
          children.push(h('code', { key: context.nextKey(), className: 'dsh-agchat-md-inline-code' }, String(token.text === undefined ? '' : token.text)))
          break
        case 'br':
          children.push(h('br', { key: context.nextKey() }))
          break
        case 'link':
          children.push(renderLink(token, context, depth))
          break
        case 'image':
          children.push(h('span', {
            key: context.nextKey(),
            className: 'dsh-agchat-md-image',
          }, decodeEntities(`![${token.text === undefined ? '' : token.text}](${token.href === undefined ? '' : token.href})`)))
          break
        case 'html':
          children.push(h('span', {
            key: context.nextKey(),
            className: 'dsh-agchat-md-html',
          }, String(token.text === undefined ? '' : token.text)))
          break
        case 'checkbox':
          children.push(renderCheckbox(token, context))
          break
        default: {
          const literal = textOf([token])
          if (literal !== '') children.push(literal)
          break
        }
      }
    }
    return children
  }

  /**
   * Render one task-list checkbox as a static glyph.
   * @param {object} token - checkbox token.
   * @param {object} context - render context.
   * @returns {object} glyph span.
   */
  function renderCheckbox(token, context) {
    const inProgress = token.inProgress === true
    return h('span', {
      key: context.nextKey(),
      className: 'dsh-agchat-md-checkbox',
      'data-state': inProgress ? 'in-progress' : (token.checked === true ? 'checked' : 'unchecked'),
      'aria-hidden': 'true',
    }, inProgress ? '\u25D0 ' : (token.checked === true ? '\u2611 ' : '\u2610 '))
  }

  /**
   * Render one link token, keeping unsafe or relative targets literal.
   * @param {object} token - link token.
   * @param {object} context - render context.
   * @param {number} depth - current nesting depth.
   * @returns {object} anchor or literal span.
   */
  function renderLink(token, context, depth) {
    const rawLabel = Array.isArray(token.tokens) && token.tokens.length > 0
      ? renderInline(token.tokens, context, depth + 1)
      : [decodeEntities(token.text === undefined ? '' : token.text)]
    const href = safeHref(token.href)
    if (href === null) {
      const fileRef = parseFileRef(token.href)
      if (fileRef !== null) {
        const plainLabel = textOf(Array.isArray(token.tokens) && token.tokens.length > 0
          ? token.tokens
          : [{ type: 'text', text: token.text === undefined ? '' : token.text }]).trim()
        const useFallbackName = plainLabel === '' || /^file:\/\//i.test(plainLabel)
        const displayLabel = useFallbackName ? [fileRef.name] : rawLabel
        const labelHasLine = !useFallbackName && fileRef.line !== ''
          && new RegExp(`(?::|#L?)${fileRef.line.replace(/-/g, '(?:-L?)')}(?:$|\\b)`, 'i').test(plainLabel)
        const showLine = fileRef.line !== '' && !labelHasLine
        const hasOpenHandler = typeof context.onOpenFile === 'function'
        const actionHint = hasOpenHandler
          ? context.labels.openFile
          : context.labels.copyPath
        const tooltip = actionHint !== ''
          ? `${fileRef.copyText} · ${actionHint}`
          : fileRef.copyText
        return h('button', {
          key: context.nextKey(),
          type: 'button',
          className: 'dsh-agchat-md-file',
          'data-file-action': hasOpenHandler ? 'preview' : 'copy',
          title: tooltip,
          'aria-label': tooltip,
          onClick: (event) => {
            if (hasOpenHandler) {
              const handled = context.onOpenFile(fileRef, event)
              if (handled !== false) return
            }
            copyCode(fileRef.copyText, event?.currentTarget)
          },
        },
        h('span', { className: 'dsh-agchat-md-file-label' }, displayLabel),
        showLine ? h('span', { className: 'dsh-agchat-md-file-line' }, `:${fileRef.line}`) : null)
      }
      const convRef = parseConversationRef(token.href)
      if (convRef !== null) {
        const plainLabel = textOf(Array.isArray(token.tokens) && token.tokens.length > 0
          ? token.tokens
          : [{ type: 'text', text: token.text === undefined ? '' : token.text }]).trim()
        const useFallback = plainLabel === '' || /^conversation:\/\//i.test(plainLabel)
        const displayLabel = useFallback ? ['conversation'] : rawLabel
        return h('span', {
          key: context.nextKey(),
          className: 'dsh-agchat-md-conv',
          title: convRef.id,
        },
        h('span', { className: 'dsh-agchat-md-conv-label' }, displayLabel),
        h('span', { className: 'dsh-agchat-md-conv-id' }, convRef.shortId))
      }
      const shown = decodeEntities(token.href === undefined ? '' : token.href)
      return h('span', { key: context.nextKey(), className: 'dsh-agchat-md-link-literal' },
        rawLabel,
        shown === '' ? null : ` (${shown})`)
    }
    const external = /^https?:/i.test(href)
    return h('a', {
      key: context.nextKey(),
      href,
      target: '_blank',
      rel: 'noopener noreferrer',
      'data-external': external ? 'true' : undefined,
    }, rawLabel)
  }

  /**
   * Render one code fence with its language and copy control.
   * @param {object} token - code token.
   * @param {object} context - render context.
   * @returns {object} code block element.
   */
  function renderCode(token, context) {
    const code = String(token.text === undefined ? '' : token.text)
    const rawLang = typeof token.lang === 'string' ? token.lang.trim().split(/\s+/)[0] : ''
    const lang = rawLang.slice(0, MAX_LANG)
    const deferHighlight = context.deferHighlight === true
    if (!deferHighlight && lang.toLowerCase() === 'mermaid' && typeof context.renderMermaid === 'function') {
      const rendered = context.renderMermaid(code, {
        key: context.nextKey(),
        copyLabel: context.labels.copy,
        copyCode,
      })
      if (rendered !== null && rendered !== undefined) return rendered
    }
    const tokens = deferHighlight ? null : tokenizeCode(code, lang)
    const codeChildren = tokens === null
      ? code
      : tokens.map((part, index) => (part.kind === null
        ? part.text
        : h('span', { key: `hl${index}`, className: `dsh-agchat-hl-${part.kind}` }, part.text)))
    return h('div', {
      key: context.nextKey(),
      className: 'dsh-agchat-md-code',
      'data-streaming-code': deferHighlight ? 'true' : undefined,
    },
      h('div', { className: 'dsh-agchat-md-code-head' },
        h('span', { className: 'dsh-agchat-md-code-lang' }, lang),
        h('button', {
          type: 'button',
          className: 'dsh-agchat-md-copy',
          title: context.labels.copy,
          'aria-label': context.labels.copy,
          onClick: (event) => copyCode(code, event?.currentTarget),
        }, context.labels.copy)),
      h('pre', null, h('code', null, codeChildren)))
  }

  /**
   * Recognize Antigravity's `[/]` in-progress task marker at the start of a
   * tight or loose Markdown list item without mutating the lexer's token tree.
   * @param {object | null} item - list item token.
   * @returns {{task: boolean, tokens: Array<object>}} normalized item flags and tokens.
   */
  function normalizeListItem(item) {
    const rawTokens = item !== null && typeof item === 'object' && Array.isArray(item.tokens) ? item.tokens : []
    if (item === null || typeof item !== 'object' || item.task === true || rawTokens.length === 0) {
      return { task: item?.task === true, tokens: rawTokens }
    }
    const first = rawTokens[0]
    if (first === null || typeof first !== 'object' || (first.type !== 'text' && first.type !== 'paragraph')) {
      return { task: false, tokens: rawTokens }
    }
    if (Array.isArray(first.tokens) && first.tokens.length > 0) {
      const lead = first.tokens[0]
      if (lead !== null && typeof lead === 'object' && lead.type === 'text'
        && typeof lead.text === 'string' && /^\[\/\]\s+/.test(lead.text)) {
        const rest = lead.text.replace(/^\[\/\]\s+/, '')
        const nextInline = [
          { type: 'checkbox', inProgress: true },
          ...(rest === '' ? [] : [{ ...lead, text: rest }]),
          ...first.tokens.slice(1),
        ]
        return {
          task: true,
          tokens: [{ ...first, tokens: nextInline }, ...rawTokens.slice(1)],
        }
      }
    } else if (typeof first.text === 'string' && /^\[\/\]\s+/.test(first.text)) {
      const rest = first.text.replace(/^\[\/\]\s+/, '')
      return {
        task: true,
        tokens: [
          { ...first, tokens: [{ type: 'checkbox', inProgress: true }, ...(rest === '' ? [] : [{ type: 'text', text: rest }])] },
          ...rawTokens.slice(1),
        ],
      }
    }
    return { task: false, tokens: rawTokens }
  }

  /**
   * Render one list token.
   * @param {object} token - list token.
   * @param {object} context - render context.
   * @param {number} depth - current nesting depth.
   * @returns {object} list element.
   */
  function renderList(token, context, depth) {
    const items = Array.isArray(token.items) ? token.items : []
    const children = items.map((item, index) => {
      const { task, tokens: itemTokens } = normalizeListItem(item)
      return h('li', {
        key: 'li' + index,
        className: task ? 'dsh-agchat-md-task-item' : undefined,
      }, renderBlocks(itemTokens, context, depth + 1))
    })
    const ordered = token.ordered === true
    const start = ordered && typeof token.start === 'number' && token.start !== 1 ? token.start : undefined
    return h(ordered ? 'ol' : 'ul', { key: context.nextKey(), start }, children)
  }

  /**
   * Render one table token inside a bordered card with a one-click TSV copy bar.
   * @param {object} token - table token.
   * @param {object} context - render context.
   * @param {number} depth - current nesting depth.
   * @returns {object} table card element.
   */
  function renderTable(token, context, depth) {
    const cellPlainText = (cell) => {
      const cellTokens = cell !== null && typeof cell === 'object' && Array.isArray(cell.tokens)
        ? cell.tokens
        : [{ type: 'text', text: cell !== null && typeof cell === 'object' ? cell.text : '' }]
      return textOf(cellTokens, depth + 1).replace(/[\t\r\n]+/g, ' ').trim()
    }
    const cells = (list, tag) => (Array.isArray(list) ? list : []).map((cell, index) => {
      const cellTokens = cell !== null && typeof cell === 'object' && Array.isArray(cell.tokens)
        ? cell.tokens
        : [{ type: 'text', text: cell !== null && typeof cell === 'object' ? cell.text : '' }]
      const align = cell !== null && typeof cell === 'object' && (cell.align === 'left' || cell.align === 'center' || cell.align === 'right')
        ? { textAlign: cell.align }
        : undefined
      return h(tag, { key: tag + index, style: align }, renderInline(cellTokens, context, depth + 1))
    })
    const head = Array.isArray(token.header) ? token.header : []
    const rows = Array.isArray(token.rows) ? token.rows : []
    const tsvLines = []
    if (head.length > 0) tsvLines.push(head.map(cellPlainText).join('\t'))
    for (const row of rows) {
      if (Array.isArray(row)) tsvLines.push(row.map(cellPlainText).join('\t'))
    }
    const tsv = tsvLines.join('\n')
    const meta = head.length > 0 ? `${rows.length} × ${head.length}` : ''
    return h('div', { key: context.nextKey(), className: 'dsh-agchat-md-table-card' },
      h('div', { className: 'dsh-agchat-md-table-head' },
        h('span', { className: 'dsh-agchat-md-table-meta' }, meta),
        h('button', {
          type: 'button',
          className: 'dsh-agchat-md-copy',
          title: context.labels.copyTable,
          'aria-label': context.labels.copyTable,
          onClick: (event) => copyCode(tsv, event?.currentTarget),
        }, context.labels.copyTable)),
      h('div', { className: 'dsh-agchat-md-table' },
        h('table', null,
          h('thead', null, h('tr', null, cells(head, 'th'))),
          rows.length === 0 ? null : h('tbody', null, rows.map((row, index) => h('tr', { key: 'tr' + index }, cells(row, 'td')))))))
  }

  /**
   * Render one block token list.
   * @param {Array<object>} tokens - block tokens.
   * @param {object} context - render context.
   * @param {number} depth - current nesting depth.
   * @returns {Array<object | string>} React children.
   */
  function renderBlocks(tokens, context, depth) {
    if (!Array.isArray(tokens) || tokens.length === 0) return []
    if (depth > MAX_DEPTH) return [textOf(tokens)]
    const children = []
    for (const token of tokens) {
      if (token === null || typeof token !== 'object') continue
      switch (token.type) {
        case 'space':
        case 'def':
          break
        case 'heading': {
          const level = typeof token.depth === 'number' ? Math.min(Math.max(Math.trunc(token.depth), 1), 6) : 1
          children.push(h(`h${level}`, { key: context.nextKey() }, renderInline(token.tokens, context, depth + 1)))
          break
        }
        case 'paragraph':
          children.push(h('p', { key: context.nextKey() }, renderInline(token.tokens, context, depth + 1)))
          break
        case 'text':
          children.push(...renderInline(Array.isArray(token.tokens) ? token.tokens : [{ type: 'text', text: token.text }], context, depth + 1))
          break
        case 'code':
          children.push(renderCode(token, context))
          break
        case 'blockquote':
          children.push(h('blockquote', { key: context.nextKey() }, renderBlocks(token.tokens, context, depth + 1)))
          break
        case 'list':
          children.push(renderList(token, context, depth))
          break
        case 'table':
          children.push(renderTable(token, context, depth))
          break
        case 'hr':
          children.push(h('hr', { key: context.nextKey() }))
          break
        case 'checkbox':
          children.push(renderCheckbox(token, context))
          break
        case 'html':
          children.push(h('div', { key: context.nextKey(), className: 'dsh-agchat-md-html' }, String(token.text === undefined ? '' : token.text)))
          break
        default: {
          const literal = textOf([token])
          if (literal !== '') {
            children.push(h('div', { key: context.nextKey(), className: 'dsh-agchat-md-html' }, literal))
          }
          break
        }
      }
    }
    return children
  }

  /**
   * Return the visible text of a token subtree without building elements.
   * @param {Array<object>} tokens - tokens to flatten.
   * @param {number} [depth] - recursion guard.
   * @returns {string} text content.
   */
  function textOf(tokens, depth = 0) {
    if (!Array.isArray(tokens) || depth > MAX_DEPTH) return ''
    let text = ''
    for (const token of tokens) {
      if (token === null || typeof token !== 'object') continue
      if (typeof token.text === 'string') {
        text += token.text
        continue
      }
      if (Array.isArray(token.tokens)) text += textOf(token.tokens, depth + 1)
      if (Array.isArray(token.items)) text += textOf(token.items, depth + 1)
    }
    return decodeEntities(text)
  }

  /**
   * Render assistant Markdown into React children.
   * @param {string} text - Markdown source, possibly a streaming prefix.
   * @param {{copyLabel?: string, copyPathLabel?: string, openFileLabel?: string, renderMermaid?: Function, onOpenFile?: Function, streaming?: boolean}} [options] - labels and streaming flags.
   * @returns {Array<object | string>} React children; empty text yields [].
   */
  function renderMarkdown(text, options) {
    const source = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text)
    if (source === '') return []
    const settings = options !== null && typeof options === 'object' ? options : {}
    const copyLabel = typeof settings.copyLabel === 'string' && settings.copyLabel !== '' ? settings.copyLabel : 'Copy code'
    const copyTableLabel = typeof settings.copyTableLabel === 'string' && settings.copyTableLabel !== '' ? settings.copyTableLabel : 'Copy table'
    const copyPathLabel = typeof settings.copyPathLabel === 'string' && settings.copyPathLabel !== '' ? settings.copyPathLabel : 'Click to copy path'
    const openFileLabel = typeof settings.openFileLabel === 'string' && settings.openFileLabel !== '' ? settings.openFileLabel : 'Click to preview file'
    const renderMermaid = typeof settings.renderMermaid === 'function' ? settings.renderMermaid : null
    const onOpenFile = typeof settings.onOpenFile === 'function' ? settings.onOpenFile : null
    const streaming = settings.streaming === true
    const labelKey = `${copyLabel}\u0000${copyTableLabel}\u0000${copyPathLabel}\u0000${openFileLabel}`
    const cacheable = !streaming
      && (renderMermaid === null || !/mermaid/i.test(source))
      && (onOpenFile === null || !/file:\/\//i.test(source))
    const key = `${labelKey}\u0000${source}`
    const cached = cacheable ? cache.get(key) : undefined
    if (cached !== undefined) {
      cache.delete(key)
      cache.set(key, cached)
      return cached.children
    }
    const labels = { copy: copyLabel, copyTable: copyTableLabel, copyPath: copyPathLabel, openFile: openFileLabel }
    let children
    try {
      const tokens = lexer(source)
      const hasLinkDefs = tokens !== null && typeof tokens === 'object'
        && tokens.links !== null && typeof tokens.links === 'object'
        && Object.keys(tokens.links).length > 0
      let lastMeaningful = -1
      for (let i = tokens.length - 1; i >= 0; i -= 1) {
        const token = tokens[i]
        if (token !== null && typeof token === 'object' && token.type !== 'space' && token.type !== 'def') {
          lastMeaningful = i
          break
        }
      }
      children = []
      let blockIndex = 0
      for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i]
        if (token === null || typeof token !== 'object' || token.type === 'space' || token.type === 'def') continue
        const currentBlock = blockIndex
        blockIndex += 1
        const deferHighlight = streaming && i === lastMeaningful && isUnclosedCodeFence(token)
        const raw = typeof token.raw === 'string' ? token.raw : ''
        const isMermaidBlock = renderMermaid !== null && token.type === 'code'
          && typeof token.lang === 'string' && /^mermaid$/i.test(token.lang.trim().split(/\s+/)[0])
        const blockCacheable = !hasLinkDefs
          && !deferHighlight
          && raw !== ''
          && raw.length <= MAX_BLOCK_CACHED_CHARS
          && !isMermaidBlock
          && (onOpenFile === null || !/file:\/\//i.test(raw))
        const blockKey = blockCacheable ? `${currentBlock}\u0000${labelKey}\u0000${raw}` : ''
        if (blockCacheable) {
          const hit = blockCache.get(blockKey)
          if (hit !== undefined) {
            blockCache.delete(blockKey)
            blockCache.set(blockKey, hit)
            children.push(...hit.elements)
            continue
          }
        }
        let localKey = 0
        const blockContext = {
          labels,
          renderMermaid,
          onOpenFile,
          deferHighlight,
          nextKey: () => {
            localKey += 1
            return `b${currentBlock}-${localKey}`
          },
        }
        const elements = renderBlocks([token], blockContext, 0)
        if (blockCacheable) {
          blockCachedChars += raw.length
          while (blockCache.size > 0 && (blockCache.size >= MAX_BLOCK_CACHED || blockCachedChars > MAX_BLOCK_CACHED_CHARS)) {
            const oldest = blockCache.keys().next()
            if (oldest.done === true) break
            const evicted = blockCache.get(oldest.value)
            blockCache.delete(oldest.value)
            blockCachedChars -= evicted.chars
          }
          blockCache.set(blockKey, { elements, chars: raw.length })
        }
        children.push(...elements)
      }
    } catch {
      children = [source]
    }
    // A single reply larger than the whole budget is still rendered, just not
    // retained; the next render of it re-parses instead of growing the cache.
    if (cacheable && source.length <= MAX_CACHED_CHARS) {
      cachedChars += source.length
      while (cache.size > 0 && (cache.size >= MAX_CACHED || cachedChars > MAX_CACHED_CHARS)) {
        const oldest = cache.keys().next()
        if (oldest.done === true) break
        const evicted = cache.get(oldest.value)
        cache.delete(oldest.value)
        cachedChars -= evicted.chars
      }
      cache.set(key, { children, chars: source.length })
    }
    return children
  }

  return renderMarkdown
}
