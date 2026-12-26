import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

/**
 * Source and dictionary checks for the composer's mid-turn steer action.
 * The page is one browser script; the Host server test covers the wire path.
 */
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const queueStart = SOURCE.indexOf('// #region composer-queue')
const queueEnd = SOURCE.indexOf('// #endregion composer-queue')
const queue = new Function(
  `${SOURCE.slice(queueStart, queueEnd)}; return { latestAgentTurnOrigin, sameSubmissionAttempt, submissionFingerprint, isAmbiguousSendFailure }`,
)()
const dispatchDefinition = SOURCE.slice(SOURCE.indexOf('const dispatchPrompt = async'), SOURCE.indexOf('const visibleSendError ='))

/**
 * Run the real dispatchPrompt implementation against offline snapshots and
 * scripted POST outcomes. No browser DOM, network or agent process is used.
 * @param {Array<object>} steps - snapshots and scripted responses per send.
 * @returns {Promise<{outcomes: Array<object>, calls: Array<object>, attemptRef: {current: object | null}}>} observed effects.
 */
async function runDispatchSteps(steps) {
  const calls = []
  const noop = () => {}
  const context = {
    steps,
    calls,
    responses: steps.map(step => step.response ?? (() => ({ ok: true, value: {} }))),
    attemptRef: { current: null },
    latestAgentTurnOrigin: queue.latestAgentTurnOrigin,
    sameSubmissionAttempt: queue.sameSubmissionAttempt,
    submissionFingerprint: queue.submissionFingerprint,
    isAmbiguousSendFailure: queue.isAmbiguousSendFailure,
    newSubmissionKey: (() => {
      let sequence = 0
      return () => `key-${++sequence}`
    })(),
    t: key => key,
    revokedRef: { current: false },
    connected: true,
    snapshot: null,
    postPrompt: async () => ({ ok: true, value: {} }),
    postAction: async () => ({ ok: false }),
    readState: async () => ({ ok: false }),
    advanceStateEpoch: noop,
    setSnapshot: noop,
    setPollError: noop,
    isChatView: () => false,
    normalizeIdleSession: () => null,
    resumeSessionTarget: async () => null,
  }
  const script = `
    ${dispatchDefinition}
    (async () => {
      const outcomes = []
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index]
        snapshot = step.snapshot
        connected = step.connected !== false
        postPrompt = async body => {
          calls.push(body)
          return responses[index](body)
        }
        outcomes.push(await dispatchPrompt(step.text ?? 'draft', step.payload ?? [], attemptRef, step.resumeOptionsAck ?? null, step.steer === true))
      }
      return outcomes
    })()
  `
  const outcomes = await runInNewContext(script, context)
  return { outcomes, calls, attemptRef: context.attemptRef }
}

test('steering posts /send with a steer flag and never resumes an ended session', () => {
  const dispatch = SOURCE.slice(SOURCE.indexOf('const dispatchPrompt = async'), SOURCE.indexOf('const visibleSendError ='))
  assert.match(dispatch, /const currentOrigin = steer \? latestAgentTurnOrigin\(snapshot\?\.transcript\) : null/)
  assert.match(dispatch, /steer \? \{ steer: true, expectTurnId: target\.turnId, expectTurnAt: target\.turnAt \} : \{\}/)
  assert.match(dispatch, /remembered\.steer === true[\s\S]*?remembered\.turnId !== currentOrigin\.id \|\| remembered\.turnAt !== currentOrigin\.at/)
  assert.match(dispatch, /if \(steer \|\| firstTry\.error\?\.code !== 'not-connected'\) return refusal\(firstTry\)/)

  const steer = SOURCE.slice(SOURCE.indexOf('const steerDraft = async'), SOURCE.indexOf('const insertIntoComposer ='))
  assert.match(steer, /if \(!canSteer \|\| readingRef\.current > 0\) return/)
  assert.match(steer, /await dispatchPrompt\(text, payload, promptAttemptRef, null, true\)/)
  assert.match(steer, /settleSubmission\(promptAttemptRef, result\)/)
  assert.match(steer, /setText\(current => current === text \? '' : current\)/)
  assert.match(steer, /setAttachments\(current => current\.filter\(attachment => !submittedKeys\.has\(attachment\.key\)\)\)/)
  assert.match(steer, /setFailure\(visibleSendError\(result\.error\)\)/)
  assert.doesNotMatch(SOURCE, /steerAttemptRef/)
})

test('a new client never posts a steer to a legacy queue-only Host even with a recent CLI', async () => {
  const snapshot = {
    phase: 'working', sessionId: 's1', directory: '/work', sendFence: 'fence-1',
    agent: { name: 'Antigravity ACP Server', version: '1.6.1' },
    transcript: [{ kind: 'agent', id: 'a', at: 1, streaming: true }],
  }
  const response = () => ({ ok: false, error: { code: 'turn-changed', message: 'the queued message no longer follows the expected completed reply' } })
  const { outcomes, calls } = await runDispatchSteps([{ snapshot, steer: true, response }])
  assert.equal(outcomes[0].error.code, 'unsupported', outcomes[0].error.message)
  assert.equal(calls.length, 0)
})

test('a steer binds the post to the running turn logical origin across steered segments', async () => {
  const snapshot = {
    steeringSupported: true,
    phase: 'working',
    sessionId: 's1',
    directory: '/work',
    sendFence: 'fence-1',
    transcript: [
      { kind: 'agent', id: 'agent-1', at: 100, originId: 'agent-1', originAt: 100, streaming: false, stopReason: 'cancelled' },
      { kind: 'agent', id: 'agent-2', at: 200, originId: 'agent-1', originAt: 100, streaming: true },
    ],
  }
  const { outcomes, calls, attemptRef } = await runDispatchSteps([{ snapshot, steer: true, text: 'steer now' }])
  assert.equal(outcomes[0].ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].steer, true)
  assert.equal(calls[0].expectTurnId, 'agent-1')
  assert.equal(calls[0].expectTurnAt, 100)
  assert.equal(attemptRef.current.key, calls[0].requestKey)
  assert.equal(attemptRef.current.steer, true)
  assert.equal(attemptRef.current.turnId, 'agent-1')
  assert.equal(attemptRef.current.turnAt, 100)
})

test('a steer without an agent turn origin is rejected before posting', async () => {
  const snapshot = {
    steeringSupported: true,
    phase: 'working',
    sessionId: 's1',
    directory: '/work',
    sendFence: 'fence-1',
    transcript: [{ kind: 'user', id: 'user-1', at: 50, text: 'waiting' }],
  }
  const { outcomes, calls } = await runDispatchSteps([{ snapshot, steer: true, text: 'no turn' }])
  assert.equal(outcomes[0].ok, false)
  assert.equal(outcomes[0].error.code, 'turn-changed')
  assert.equal(calls.length, 0)
})

test('send and steer share one uncertain submission key', async () => {
  const snapshot = {
    steeringSupported: true,
    phase: 'working',
    sessionId: 's1',
    directory: '/work',
    sendFence: 'fence-1',
    transcript: [{ kind: 'agent', id: 'agent-1', at: 100, originId: 'agent-1', originAt: 100, streaming: false, stopReason: 'end_turn' }],
  }
  const ambiguous = () => ({ ok: false, error: { code: 'possibly-sent', message: 'lost response' } })
  const first = await runDispatchSteps([
    { snapshot: { ...snapshot, phase: 'ready' }, text: 'same draft', response: ambiguous },
    { snapshot, text: 'same draft', steer: true, response: () => ({ ok: true, value: {} }) },
  ])
  assert.equal(first.calls.length, 2)
  assert.equal(first.calls[0].requestKey, first.calls[1].requestKey)
  assert.equal(first.calls[1].steer, true)
  assert.equal(first.calls[1].expectTurnId, 'agent-1')

  const second = await runDispatchSteps([
    { snapshot, text: 'same steer', steer: true, response: ambiguous },
    { snapshot, text: 'same steer', steer: true, response: () => ({ ok: true, value: {} }) },
  ])
  assert.equal(second.calls.length, 2)
  assert.equal(second.calls[0].requestKey, second.calls[1].requestKey)
  assert.equal(second.calls[1].expectTurnId, 'agent-1')
  assert.equal(second.calls[1].expectTurnAt, 100)
})

test('an uncertain steer never silently follows a new turn or becomes a normal send', async () => {
  const snapshot = (originId, originAt, phase) => ({
    steeringSupported: true,
    phase,
    sessionId: 's1',
    directory: '/work',
    sendFence: 'fence-1',
    transcript: [{ kind: 'agent', id: originId, at: originAt, originId, originAt, streaming: phase === 'working' }],
  })
  const ambiguous = () => ({ ok: false, error: { code: 'possibly-sent', message: 'lost response' } })
  const { outcomes, calls, attemptRef } = await runDispatchSteps([
    { snapshot: snapshot('agent-1', 100, 'working'), text: 'same draft', steer: true, response: ambiguous },
    { snapshot: snapshot('agent-2', 200, 'working'), text: 'same draft', steer: true },
    { snapshot: snapshot('agent-1', 100, 'ready'), text: 'same draft', steer: false },
  ])
  assert.equal(outcomes[0].error.code, 'possibly-sent')
  assert.equal(outcomes[1].error.code, 'send-uncertain')
  assert.equal(outcomes[2].error.code, 'send-uncertain')
  assert.equal(calls.length, 1, 'neither retry may reach the Host after the logical turn changed')
  assert.equal(attemptRef.current.steer, true)
  assert.equal(attemptRef.current.turnId, 'agent-1')
  assert.equal(attemptRef.current.turnAt, 100)
})

test('the steer control is limited to official steering-capable agents and running turns', () => {
  assert.match(SOURCE, /const steeringSupported = snapshot\?\.steeringSupported === true/)
  assert.match(SOURCE, /const canSteer = steeringSupported && connected && viewing === false[\s\S]*?!permissionWaiting && !elicitationWaiting && resumeOptionsWarning === null/)
  assert.match(SOURCE, /className: 'dsh-agchat-send dsh-agchat-steer'/)
  assert.match(SOURCE, /'data-steer': 'true'/)
  assert.match(SOURCE, /title: steerButtonTitle/)
  assert.match(SOURCE, /disabled: !canSteer/)
  assert.match(SOURCE, /onClick: \(\) => void steerDraft\(\)/)
  assert.match(SOURCE, /steeringSupported && hasDraft/)
  assert.match(SOURCE, /h\(SendIcon, \{ size: 15 \}\)/)
  assert.match(SOURCE, /if \(working\) \{\s*if \([\s\S]*?midTurnBehavior === 'steer'[\s\S]*?\) void steerDraft\(\)\s*else queueDraft\(\)/, 'Enter defaults to queue and respects the midTurnBehavior preference')
  assert.match(SOURCE, /const invertMidTurn = working && [\s\S]*?steeringSupported/)
  assert.match(SOURCE, /\.dsh-agchat-steer \{ background: var\(--dsw-alias-state-business-tertiary\); color: var\(--dsw-alias-state-business-primary\); \}/)
})

test('both dictionaries include the steering labels and the Host route forwards the flag', () => {
  for (const key of ['steer.action', 'steer.wait', 'steer.wait.approval']) {
    assert.equal(SOURCE.match(new RegExp(`'${key.replace('.', '\\.')}':`, 'g'))?.length, 2, `${key} must be in EN and ZH`)
  }
  const routes = readFileSync(new URL('../host/routes.js', import.meta.url), 'utf8')
  assert.match(routes, /typeof body\.steer !== 'boolean'/)
  assert.match(routes, /\.\.\.\(body\.steer === true \? \{ steer: true \} : \{\}\)/)
})
