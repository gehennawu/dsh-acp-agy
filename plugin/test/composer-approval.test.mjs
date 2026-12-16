import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

test('approvals sit in the composer and submit the displayed request ID', () => {
  const composer = source.indexOf("className: 'dsh-agchat-composer', ref: composerRef")
  const approval = source.indexOf('h(PermissionCard,')
  const input = source.indexOf("className: 'dsh-agchat-card'")
  assert.ok(composer >= 0 && composer < approval && approval < input)
  assert.match(source.slice(approval, input), /disabled: pending \|\| stale/)
  assert.match(source.slice(approval, input), /requestId: permission\.id/)
  const transcript = source.slice(source.indexOf('function TranscriptEntry('), source.indexOf('function ChatPage('))
  assert.match(transcript, /entry\.approvals\.map\(receipt =>/)
})

test('working turns allow drafting, and Enter queues instead of sending', () => {
  const keydown = source.slice(source.indexOf('const onComposerKeyDown'), source.indexOf('const composerHint'))
  assert.match(keydown, /if \(event\.key !== 'Enter' \|\| event\.shiftKey\) return/)
  assert.match(keydown, /if \(working\) \{\s*queueDraft\(\)/)
  assert.match(keydown, /if \(canSend\) void send\(\)/)
  assert.match(keydown, /canSend = [\s\S]*?phase === 'ready'[\s\S]*?hasDraft/)
  assert.match(source, /disabled: \(!connected && !idleResumable\) \|\| viewing \|\| historyViewBusy,\s*placeholder:/)
  assert.match(source, /setText\(current => current === text \? '' : current\)/)
  assert.match(source, /const queueHint = readingFiles > 0/)
  assert.match(source, /queueHint === ''\s*\n\s*\? null\s*\n\s*: h\('div', \{\s*\n\s*id: draftWaitingId/)
})

test('permission cards number shown changes and warn before approving an incomplete batch', () => {
  const card = source.slice(source.indexOf('function PermissionCard('), source.indexOf("className: 'dsh-agchat-permission-actions'"))
  assert.match(card, /Array\.isArray\(tool\.diffs\)/)
  assert.match(card, /tool\.diffsTruncated === true \|\| diffs\.some\(diff => diff\.truncated === true\)/)
  assert.match(card, /t\('permission\.diffCount', \{ count: diffs\.length \}\)/)
  assert.match(card, /h\(ToolDiff, \{[\s\S]*?position: diffs\.length > 1 \? t\('permission\.diffPosition',[\s\S]*?initiallyOpen: index === 0/)
  assert.match(card, /incompletePreview[\s\S]*?t\('permission\.diffIncomplete'\)/)
  assert.match(card, /t\('permission\.diffWholeOperation'\)/)
  assert.match(card, /tool\.detail \? h\('pre', null, tool\.detail\)/)
  const actions = source.slice(source.indexOf("className: 'dsh-agchat-permission-actions'"), source.indexOf('function initialElicitationValues('))
  assert.match(actions, /'aria-describedby': hasPreviewNote \? previewNoteId : undefined/)
})
