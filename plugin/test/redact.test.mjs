import assert from 'node:assert/strict'
import test from 'node:test'
import { redact, REDACT_MAX_CHARS } from '../host/redact.js'

test('long base64url-ish runs become a placeholder', () => {
  const token = 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z'
  assert.equal(redact(`failed with ${token} here`), 'failed with <redacted> here')
  assert.equal(redact(`prefix-${token}-suffix`).includes(token), false)
})

test('secret-key values and authorization/cookie headers are removed', () => {
  assert.equal(redact('access_token=abc123'), 'access_token=<redacted>')
  assert.equal(redact('refresh_token: abc123\nnext line'), 'refresh_token: <redacted>\nnext line')
  assert.equal(redact('"id_token": "abc123"'), '"id_token": <redacted>')
  assert.equal(redact('cookie: session=abc; theme=dark'), 'cookie: <redacted>')
  assert.equal(redact('authorization: Bearer abc'), 'authorization: <redacted>')
  assert.equal(redact('Authorization: Basic dXNlcjpwYXNz'), 'Authorization: <redacted>')
  assert.equal(redact('x-api-key: sk-short/key!@#'), 'x-api-key: <redacted>')
  assert.equal(redact('api-key=sk-short/key!@#'), 'api-key=<redacted>')
  assert.equal(redact('GOOGLE_API_KEY=sk-google-123'), 'GOOGLE_API_KEY=<redacted>')
  assert.equal(redact('AGY_LLM_GATEWAY_API_KEY=gw-secret/123!').includes('gw-secret'), false)
  assert.equal(redact('Bearer gw-key!@$:123/xyz failed'), 'Bearer <redacted> failed')
})

test('URL query strings carrying code or token are removed', () => {
  assert.equal(
    redact('callback https://example.com/cb?code=abc123&state=x failed'),
    'callback https://example.com/cb?<redacted> failed',
  )
  assert.equal(
    redact('https://example.com/cb?token=abc&x=1'),
    'https://example.com/cb?<redacted>',
  )
  assert.equal(
    redact('https://example.com/plain?page=2'),
    'https://example.com/plain?page=2',
    'a query without code/token is not a credential',
  )
  assert.equal(
    redact('Appeal at https://support.google.com/accounts/contact/suspended?p=antigravity_appeal&utm_source=antigravity_cli.'),
    'Appeal at https://support.google.com/accounts/contact/suspended?p=antigravity_appeal&utm_source=antigravity_cli.',
    'safe URL query pairs longer than 20 chars as key=value stay intact when the value itself is short',
  )
  assert.equal(
    redact('https://example.com/cb?secret=Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z&hl=en'),
    'https://example.com/cb?secret=<redacted>&hl=en',
    'a 20+ character value inside a URL query parameter is still redacted',
  )
  assert.equal(
    redact('my_secret=1234567890'),
    '<redacted>',
    'a standalone 20-character key=value outside a URL is still redacted',
  )
})

test('paths, model names and ordinary Chinese pass through unchanged', () => {
  const path = '/path/to/dsh-acp-agy/host/chat.js'
  assert.equal(redact(`could not open ${path}`), `could not open ${path}`)
  const relative = 'src/host/some/deeply/nested/file-name.js'
  assert.equal(redact(relative), relative)
  assert.equal(redact('Gemini 2.5 Pro'), 'Gemini 2.5 Pro')
  assert.equal(redact('你好，世界！这是普通中文提示。'), '你好，世界！这是普通中文提示。')
  assert.equal(redact('short-token-123'), 'short-token-123')
})

test('the final string keeps only the 400-character tail', () => {
  const long = '中'.repeat(500)
  const value = redact(long)
  assert.equal(value.length, REDACT_MAX_CHARS)
  assert.equal(value, long.slice(-REDACT_MAX_CHARS))
})
