import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const helperStart = SOURCE.indexOf('function isChildCardRequest(')
const helperEnd = SOURCE.indexOf('function elicitationHttpsUrl(')
assert.ok(helperStart > 0 && helperEnd > helperStart, 'waiting-card helpers must exist')
const HELPERS = SOURCE.slice(helperStart, helperEnd)

const t = (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`)

function loadHelpers() {
  return runInNewContext(`${HELPERS}\n({ isChildCardRequest, waitingCardMeta, isCurrentCardRequest })`, {})
}

test('waiting metadata keeps child origin and counts only requests queued behind the current card', () => {
  const { isChildCardRequest, waitingCardMeta } = loadHelpers()
  const child = {
    id: 'approval-child',
    sourceSessionId: 'child-session-1',
    sourceTitle: '  Research child  ',
    queuedCount: 2,
  }
  assert.equal(isChildCardRequest(child), true)
  assert.equal(isChildCardRequest({ sourceSessionId: '   ' }), false)
  assert.equal(isChildCardRequest({ sourceTitle: 'Only a title' }), false)
  assert.equal(isChildCardRequest(null), false)
  assert.deepEqual(JSON.parse(JSON.stringify(waitingCardMeta(child, t))), {
    source: { sessionId: 'child-session-1', title: 'Research child' },
    queued: 2,
  })
  assert.equal(waitingCardMeta({ ...child, queuedCount: 0 }, t).queued, null)
  assert.equal(waitingCardMeta({ ...child, queuedCount: -1 }, t).queued, null)
  assert.equal(waitingCardMeta({ ...child, queuedCount: 1.5 }, t).queued, null)
  assert.equal(waitingCardMeta({ ...child, queuedCount: '2' }, t).queued, null)
  assert.deepEqual(JSON.parse(JSON.stringify(waitingCardMeta({ id: 'root', queuedCount: 3 }, t))), { source: null, queued: 3 })
  assert.deepEqual(JSON.parse(JSON.stringify(waitingCardMeta({ id: 'legacy' }, t))), { source: null, queued: null })
  assert.equal(waitingCardMeta({ sourceSessionId: 'child-session-1', sourceTitle: '' }, t).source.title, 'waiting.sourceUnknown')
})

test('stale cards are rejected by request ID while legacy snapshots keep object identity', () => {
  const { isCurrentCardRequest } = loadHelpers()
  const first = { id: 'request-1' }
  const second = { id: 'request-2' }
  assert.equal(isCurrentCardRequest(first, first), true)
  assert.equal(isCurrentCardRequest({ id: 'request-1' }, first), true)
  assert.equal(isCurrentCardRequest(second, first), false)
  assert.equal(isCurrentCardRequest(first, second), false)
  assert.equal(isCurrentCardRequest(null, first), false)
  assert.equal(isCurrentCardRequest(first, null), false)
  assert.equal(isCurrentCardRequest({ id: 'request-1' }, {}), false)
  const legacy = {}
  assert.equal(isCurrentCardRequest(legacy, legacy), true)
  assert.equal(isCurrentCardRequest({}, legacy), false)
})

test('both cards render origin and queue status, remount by request ID, and guard stale actions', () => {
  assert.match(SOURCE, /h\(WaitingCardMeta, \{ card: permission, t \}\)/)
  assert.equal((SOURCE.match(/h\(WaitingCardMeta, \{ card: elicitation, t \}\)/g) ?? []).length, 2)
  assert.match(SOURCE, /className: 'dsh-agchat-waiting-count',\s*\n\s*role: 'status',/)
  assert.match(SOURCE, /t\('waiting\.more', \{ count: queued \}\)/)
  assert.match(SOURCE, /t\(isChildCardRequest\(permission\) \? 'permission\.cancelRequest' : 'permission\.cancel'\)/)
  assert.match(SOURCE, /const cancelLabel = t\(isChildCardRequest\(elicitation\) \? 'elicitation\.cancelRequest' : 'elicitation\.cancel'\)/)
  assert.match(SOURCE, /key: permission\.id,\s*\n\s*permission,/)
  assert.match(SOURCE, /key: elicitation\.id,\s*\n\s*elicitation,/)
  assert.match(SOURCE, /currentPermissionCardRef\.current = !viewing && permissionWaiting \? permission : null/)
  assert.match(SOURCE, /currentElicitationCardRef\.current = !viewing && elicitationWaiting \? elicitation : null/)
  assert.match(SOURCE, /if \(!isCurrentCardRequest\(currentPermissionCardRef\.current, permission\)\) return/)
  assert.match(SOURCE, /postAction\('\/permission', \{ optionId, requestId: permission\.id \}\)/)
  assert.match(SOURCE, /if \(!isCurrentCardRequest\(currentElicitationCardRef\.current, elicitation\)\) return/)
  assert.match(SOURCE, /postAction\('\/elicitation', \{ \.\.\.payload, requestId: elicitation\.id \}\)/)
})

test('ready-phase cards are gated by viewing only, not by working or connecting state', () => {
  const permissionCall = SOURCE.indexOf('!permissionWaiting || viewing ? null : h(PermissionCard, {')
  const elicitationCall = SOURCE.indexOf('!elicitationWaiting || viewing ? null : h(ElicitationCard, {')
  assert.ok(permissionCall > 0 && elicitationCall > permissionCall)
  const calls = SOURCE.slice(permissionCall, elicitationCall + 600)
  assert.doesNotMatch(calls, /\bphase\b|\bworking\b|\bconnecting\b/)
  assert.match(calls, /disabled: pending \|\| stale/)
})

test('receipts display child origin and use withdrawn wording for agent withdrawal', () => {
  const renderers = SOURCE.slice(SOURCE.indexOf('function WaitingCardMeta('), SOURCE.indexOf('function isCurrentCardRequest('))
  assert.match(renderers, /className: 'dsh-agchat-receipt-source'/)
  assert.match(renderers, /title: source\.sessionId/)
  assert.match(renderers, /t\('waiting\.source', \{ title: source\.title \}\)/)
  assert.equal((SOURCE.match(/h\(ReceiptLine, \{/g) ?? []).length, 3)
  assert.match(SOURCE, /'permission\.receipt\.user-declinedRequest': 'Declined this request'/)
  assert.match(SOURCE, /'permission\.receipt\.user-declinedRequest': '已拒绝此请求'/)

  for (const key of [
    'waiting.source', 'waiting.sourceUnknown', 'waiting.more',
    'permission.cancelRequest', 'permission.receipt.user-declinedRequest',
    'permission.receipt.superseded', 'elicitation.cancelRequest', 'elicitation.receipt.superseded',
  ]) {
    assert.equal(SOURCE.split(`'${key}':`).length - 1, 2, `${key} must exist in English and Chinese`)
  }
  assert.match(SOURCE, /'waiting\.more': '\{count\} more requests of this type will appear in order after you reply'/)
  assert.match(SOURCE, /'waiting\.more': '另有 \{count\} 项同类请求，答复后依次显示'/)
  assert.match(SOURCE, /'permission\.receipt\.superseded': 'Request withdrawn'/)
  assert.match(SOURCE, /'permission\.receipt\.superseded': '请求已撤回'/)
  assert.match(SOURCE, /'elicitation\.receipt\.superseded': 'Request withdrawn'/)
  assert.match(SOURCE, /'elicitation\.receipt\.superseded': '请求已撤回'/)
  assert.doesNotMatch(SOURCE, /Replaced by another (?:request|question)/)
  assert.match(SOURCE, /'error\.session-not-found': 'This session is not listed for the current project\. If it is a headless run, resume it in an interactive CLI and send a turn first\.'/)
  assert.match(SOURCE, /'error\.session-not-found': '当前项目的原生列表未列出此会话。若为无头任务，请先在交互式 CLI 中续接并发送一轮消息。'/)
  assert.doesNotMatch(SOURCE, /'error\.session-not-found': 'The agent no longer knows that session\.'/)
  assert.doesNotMatch(SOURCE, /'error\.session-not-found': 'agent 已不再认识该会话。'/)
})
