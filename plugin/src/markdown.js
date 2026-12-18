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
import { lexer } from 'marked'

/** Deepest block or inline nesting rendered structurally; deeper input is flattened to text. */
const MAX_DEPTH = 24
/** Rendered texts kept for rerenders (streaming, polling, locale changes). */
const MAX_CACHED = 64
/** Character budget for cached source texts, so a huge reply cannot pin unbounded memory. */
const MAX_CACHED_CHARS = 512 * 1024
/** Languages longer than this are truncated in the code-block header. */
const MAX_LANG = 24
/** URL schemes an assistant link may navigate to. Everything else renders literally. */
const SAFE_SCHEME = /^(?:https?:|mailto:)/i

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
        const tooltip = context.labels.copyPath !== ''
          ? `${fileRef.copyText} · ${context.labels.copyPath}`
          : fileRef.copyText
        return h('button', {
          key: context.nextKey(),
          type: 'button',
          className: 'dsh-agchat-md-file',
          title: tooltip,
          'aria-label': tooltip,
          onClick: (event) => copyCode(fileRef.copyText, event?.currentTarget),
        },
        h('span', { className: 'dsh-agchat-md-file-label' }, displayLabel),
        showLine ? h('span', { className: 'dsh-agchat-md-file-line' }, `:${fileRef.line}`) : null)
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
    return h('div', { key: context.nextKey(), className: 'dsh-agchat-md-code' },
      h('div', { className: 'dsh-agchat-md-code-head' },
        h('span', { className: 'dsh-agchat-md-code-lang' }, lang),
        h('button', {
          type: 'button',
          className: 'dsh-agchat-md-copy',
          title: context.labels.copy,
          'aria-label': context.labels.copy,
          onClick: (event) => copyCode(code, event?.currentTarget),
        }, context.labels.copy)),
      h('pre', null, h('code', null, code)))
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
   * Render one table token.
   * @param {object} token - table token.
   * @param {object} context - render context.
   * @param {number} depth - current nesting depth.
   * @returns {object} table element.
   */
  function renderTable(token, context, depth) {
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
    return h('div', { key: context.nextKey(), className: 'dsh-agchat-md-table' },
      h('table', null,
        h('thead', null, h('tr', null, cells(head, 'th'))),
        rows.length === 0 ? null : h('tbody', null, rows.map((row, index) => h('tr', { key: 'tr' + index }, cells(row, 'td'))))))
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
   * @param {{copyLabel?: string}} [options] - labels for code-block controls.
   * @returns {Array<object | string>} React children; empty text yields [].
   */
  function renderMarkdown(text, options) {
    const source = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text)
    if (source === '') return []
    const settings = options !== null && typeof options === 'object' ? options : {}
    const copyLabel = typeof settings.copyLabel === 'string' && settings.copyLabel !== '' ? settings.copyLabel : 'Copy code'
    const copyPathLabel = typeof settings.copyPathLabel === 'string' && settings.copyPathLabel !== '' ? settings.copyPathLabel : 'Click to copy path'
    const key = `${copyLabel}\u0000${copyPathLabel}\u0000${source}`
    const cached = cache.get(key)
    if (cached !== undefined) return cached.children
    const context = {
      labels: { copy: copyLabel, copyPath: copyPathLabel },
      nextKey: (() => {
        let next = 0
        return () => {
          next += 1
          return `md${next}`
        }
      })(),
    }
    let children
    try {
      children = renderBlocks(lexer(source), context, 0)
    } catch {
      children = [source]
    }
    // A single reply larger than the whole budget is still rendered, just not
    // retained; the next render of it re-parses instead of growing the cache.
    if (source.length <= MAX_CACHED_CHARS) {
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
