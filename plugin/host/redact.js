/**
 * Redaction for every Host string that can reach the page or a log.
 *
 * Child stderr, a
 * wrapped CLI error, or a future agent message can still carry something
 * token-shaped. This single function keeps diagnostics useful while removing
 * the dangerous parts:
 * - long base64url-ish runs are collapsed;
 * - values after access_token / refresh_token / id_token / cookie /
 *   authorization keys are removed in `key=value` and `key": "value"` shapes;
 * - URL query strings containing `code=` or `token=` are removed;
 * - the final tail is capped, preserving the existing 400-character behaviour.
 *
 * Absolute/relative file paths are deliberately left alone so diagnostics stay
 * actionable, as are ordinary model names and non-ASCII prose.
 */

/** Longest diagnostic tail kept after redaction. */
export const REDACT_MAX_CHARS = 400

/** Keys whose values must never survive. */
const SECRET_KEY = /((?:agy_llm_gateway_api_key|gemini_api_key|google_api_key|x-goog-api-key|x-api-key|api[_-]key|apikey|access_token|refresh_token|id_token|cookie|authorization)\s*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi

/** Header-style authorization/cookie values run to the end of the line. */
const SECRET_HEADER = /(\b(?:authorization|cookie)\s*["']?\s*:\s*)[^\r\n]+/gi

/** One URL with a query string. */
const URL_WITH_QUERY = /(https?:\/\/[^\s?#]+)\?([^\s#]*)/gi

/** A token-looking run. */
const TOKEN_RUN = /[A-Za-z0-9._~+/=-]{20,}/g

/** Matches an http(s) URL query prefix immediately preceding a token match. */
const URL_QUERY_PREFIX = /https?:\/\/[^\s?#()\[\]"'<>]+\?[^\s#()\[\]"'<>]*$/i

/**
 * Whether a long run is a filesystem path rather than a token.
 * @param {string} run - matched run.
 * @returns {boolean} true when it should pass through.
 */
function isPathLike(run) {
  if (run.startsWith('/') || run.startsWith('./') || run.startsWith('../')) return true
  if (/^[A-Za-z]:[\\/]/.test(run)) return true
  return run.includes('/') && !run.includes('+') && !run.includes('=')
}

/**
 * Redact a `TOKEN_RUN` match while preserving safe non-credential query
 * parameters inside `http(s)://` URLs (such as support or appeal links).
 * @param {string} run - matched run.
 * @param {number} offset - start index in `fullText`.
 * @param {string} fullText - text being sanitized.
 * @returns {string} original run or redacted replacement.
 */
function redactTokenRun(run, offset, fullText) {
  if (isPathLike(run)) return run
  const lineStart = fullText.lastIndexOf('\n', offset - 1) + 1
  const before = fullText.slice(lineStart, offset)
  if (URL_QUERY_PREFIX.test(before)) {
    const eq = run.indexOf('=')
    if (eq > 0 && run.indexOf('=', eq + 1) === -1) {
      const value = run.slice(eq + 1)
      return value.length < 20 ? run : `${run.slice(0, eq + 1)}<redacted>`
    }
  }
  return '<redacted>'
}

/**
 * Redact one string and cap its final length.
 * @param {unknown} value - text to sanitize.
 * @param {number} [maxChars] - maximum retained characters (tail).
 * @returns {string} safe, bounded text.
 */
export function redact(value, maxChars = REDACT_MAX_CHARS) {
  if (value === null || value === undefined) return ''
  let text = String(value)
  text = text.replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer <redacted>')
  text = text.replace(SECRET_KEY, '$1<redacted>')
  text = text.replace(SECRET_HEADER, '$1<redacted>')
  text = text.replace(URL_WITH_QUERY, (match, base, query) => (
    /(?:^|[?&])(?:code|token|key)=/i.test(query) ? `${base}?<redacted>` : match
  ))
  text = text.replace(TOKEN_RUN, redactTokenRun)
  const cap = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : REDACT_MAX_CHARS
  return text.length <= cap ? text : text.slice(-cap)
}
