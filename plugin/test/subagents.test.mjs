/**
 * Contract checks for the subagent launch ledger.
 *
 * When an agent does not expose ACP v1 child sessions, the Host extracts
 * bounded launch facts from `tool_call` titles and raw inputs, and the page
 * infers a display state from the launch call's own status and silence. These
 * checks pin that degraded view: the accepted shapes, the caps, and the
 * boundary that raw input and live timestamps never reach stored history.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { normalizeSubagentLaunch, sanitizeSubagentText } from '../host/chat.js'

const CLIENT = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const HISTORY = readFileSync(new URL('../host/history-store.js', import.meta.url), 'utf8')

test('an invoke_subagent call keeps one bounded role and prompt', () => {
  assert.deepEqual(
    normalizeSubagentLaunch('invoke_subagent', { Role: 'research', Prompt: 'Find the tests.' }),
    { source: 'invoke', count: 1, role: 'research', prompt: 'Find the tests.' },
  )
  assert.deepEqual(
    normalizeSubagentLaunch('invoke_subagent', {
      TypeName: 'research',
      Role: 'Codebase Researcher',
      Prompt: 'Find the tests.',
    }),
    { source: 'invoke', count: 1, role: 'research: Codebase Researcher', prompt: 'Find the tests.' },
  )
  assert.deepEqual(
    normalizeSubagentLaunch('invoke_subagent', {
      TypeName: 'research',
      Role: 'Research',
      Prompt: 'Avoid duplicate type/role.',
    }),
    { source: 'invoke', count: 1, role: 'research', prompt: 'Avoid duplicate type/role.' },
  )
  assert.deepEqual(
    normalizeSubagentLaunch('invoke_subagent', { TypeName: 'research' }),
    { source: 'invoke', count: 1, role: 'research', prompt: '' },
  )
  assert.deepEqual(
    normalizeSubagentLaunch('Invoke subagent', { Role: 'self', Prompt: 'Continue.' }),
    { source: 'invoke', count: 1, role: 'self', prompt: 'Continue.' },
  )
  assert.deepEqual(
    normalizeSubagentLaunch('start_subagent', null),
    { source: 'invoke', count: 1, role: '', prompt: '' },
    'a bare launch title still proves one dispatch',
  )
})

test('subagent labels and prompts strip C0/C1 controls and Unicode bidi controls', () => {
  assert.equal(
    sanitizeSubagentText('  \u202eCode\u0007\u0085base\u2066 Researcher\u2069\u009b\u007f\u061c\u200f  ', 120),
    'Code base Researcher',
  )
  assert.deepEqual(
    normalizeSubagentLaunch('invoke_subagent', {
      TypeName: 'research\u202e',
      Role: 'Audit\u0085\u2066logs\u2069',
      Prompt: 'Check\r\n\u200fheaders\u009bnow',
    }),
    { source: 'invoke', count: 1, role: 'research: Audit logs', prompt: 'Check headers now' },
  )
  const longCombined = normalizeSubagentLaunch('invoke_subagent', {
    TypeName: 't'.repeat(80),
    Role: 'r'.repeat(80),
    Prompt: 'p',
  })
  assert.equal(longCombined.role.length, 120)
  assert.ok(longCombined.role.startsWith(`${'t'.repeat(80)}: `))
})

test('an older Subagents batch counts every launch and caps the batch', () => {
  const batch = normalizeSubagentLaunch('invoke_subagent', {
    Subagents: [
      { TypeName: 'research', Role: 'first', Prompt: 'one' },
      { Role: 'second', Prompt: 'two' },
    ],
  })
  assert.deepEqual(batch, { source: 'invoke', count: 2, role: 'research: first', prompt: 'one' })

  const huge = normalizeSubagentLaunch('invoke_subagent', {
    Subagents: Array.from({ length: 100 }, (_, index) => ({ Role: `r${index}`, Prompt: `p${index}` })),
  })
  assert.equal(huge.count, 64, 'an untrusted batch cannot allocate past the cap')
})

test('a swarm add counts tasks and n, and other swarm calls are not launches', () => {
  assert.deepEqual(
    normalizeSubagentLaunch('swarm', {
      action: 'add',
      name: 'api',
      role: 'worker',
      brief: 'Build the API.',
      n: 3,
      tasks: ['one', 'two'],
    }),
    { source: 'swarm', count: 3, role: '@api', prompt: 'Build the API.' },
  )
  assert.equal(normalizeSubagentLaunch('swarm', { action: 'read' }), null)
  assert.equal(normalizeSubagentLaunch('post_message', { action: 'add', n: 2 }), null)
  assert.equal(normalizeSubagentLaunch('swarm_wait', { action: 'add' }), null)
})

test('define_subagent defines an agent without launching one', () => {
  assert.equal(normalizeSubagentLaunch('define_subagent', { name: 'auditor' }), null)
  assert.equal(normalizeSubagentLaunch('Define subagent', { Role: 'auditor' }), null)
})

test('unrelated tools and unusable payloads stay ignored or bounded', () => {
  assert.equal(normalizeSubagentLaunch('Scripted edit', { Role: 'research', Prompt: 'x' }), null)
  assert.equal(normalizeSubagentLaunch('', { Role: 'research' }), null)
  assert.equal(normalizeSubagentLaunch('swarm', null), null, 'a bare swarm title is ambiguous')
  const long = normalizeSubagentLaunch('invoke_subagent', {
    Role: 'r'.repeat(300),
    Prompt: 'p'.repeat(600),
  })
  assert.equal(long.role.length, 120)
  assert.equal(long.prompt.length, 320)
})

test('the page infers state from the launch call and opens subagents in the right timeline panel', () => {
  assert.match(CLIENT, /const SUBAGENT_STUCK_MS = 10 \* 60 \* 1000/)
  assert.match(CLIENT, /function collectSubagentRows\(/)
  assert.match(CLIENT, /status === 'in_progress' \|\| status === 'pending' \|\| status === 'running'/)
  assert.match(CLIENT, /idleMs >= SUBAGENT_STUCK_MS/)
  assert.match(CLIENT, /className: 'dsh-agchat-activity-subagents'/)
  assert.match(CLIENT, /onOpenRuntime: openRuntime/)
  const panel = CLIENT.slice(CLIENT.indexOf('const renderDiagnostics ='), CLIENT.indexOf('const closeHandoff ='))
  assert.doesNotMatch(panel, /renderSubagents/, 'status popup no longer renders subagents')
  const timeline = CLIENT.slice(CLIENT.indexOf('function TimelinePane('), CLIENT.indexOf('// #endregion timeline-pane'))
  assert.match(timeline, /const renderSubagentsTab = \(\) => \{/, 'right timeline panel hosts the subagents tab')
  assert.match(timeline, /t\('timeline\.tab\.subagents'\)/)
  assert.match(timeline, /className: 'dsh-agchat-subagent-messages'/)
  for (const key of ['badge', 'state.stuck', 'state.unconfirmed', 'note']) {
    assert.equal(CLIENT.split(`'subagents.${key}'`).length - 1 >= 2, true, `both dictionaries carry subagents.${key}`)
  }
  assert.match(CLIENT, /\.dsh-agchat-timeline-event\[data-state="stuck"\] \.dsh-agchat-timeline-event-card/)
  assert.match(CLIENT, /\.dsh-agchat-timeline-event\[data-state="failed"\] \.dsh-agchat-timeline-event-card/)
})

test('stored history keeps bounded launch facts, never raw input or live clocks', () => {
  assert.match(HISTORY, /const subagentSchema = z\.object\(\{/)
  assert.match(HISTORY, /subagent: subagentSchema\.optional\(\)/)
  assert.doesNotMatch(HISTORY, /rawInput/, 'raw input is not a stored field')
  assert.doesNotMatch(HISTORY, /\b(?:startedAt|updatedAt):\s*z\./, 'live launch clocks are not stored fields')
  assert.match(HISTORY, /subagent\.prompt = prompt/)
})
