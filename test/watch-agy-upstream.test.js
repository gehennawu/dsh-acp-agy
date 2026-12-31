import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BASELINE_CLI_SURFACE,
  EXPECTED_RELEASE_ASSETS,
  VERIFIED_AGY_BASELINE,
  assessProbe,
  evaluateCliContracts,
  extractRelevantReleaseNotes,
  findNewerAgyReleases,
  formatUpstreamIssueBody,
  hasExistingIssueForVersion,
  issueMarkerFor,
  issueTitleFor,
  makePlan,
  normalizeExactVersion,
  parseCliHelp,
  report,
} from '../scripts/watch-agy-upstream.mjs'

test('findNewerAgyReleases filters drafts, prereleases, baseline and older releases in descending semver order', () => {
  const releases = [
    { tag_name: '1.6.7', name: '1.6.7', draft: false, prerelease: false, published_at: '2026-12-31T03:00:00Z' },
    { tag_name: '1.6.6', name: '1.6.6', draft: false, prerelease: false },
    { tag_name: '1.6.8-rc.1', name: '1.6.8-rc.1', draft: false, prerelease: true },
    { tag_name: '1.6.9', name: '1.6.9', draft: true, prerelease: false },
    { tag_name: 'v1.6.8', name: '1.6.8', draft: false, prerelease: false, published_at: '2027-01-01T00:00:00Z' },
    { tag_name: '1.7.0', name: '1.7.0', draft: false, prerelease: false, published_at: '2027-01-03T00:00:00Z' },
    { tag_name: 'not-a-semver', name: 'bad', draft: false, prerelease: false },
  ]
  const found = findNewerAgyReleases({ releases, baseline: '1.6.7' })
  assert.deepEqual(found.map(item => item.version), ['1.7.0', '1.6.8'])
  assert.equal(found[1].tagName, 'v1.6.8')
})

test('makePlan skips tracked issues (including closed, excluding PRs) and guards audit vs watch modes', () => {
  const releases = [
    { tag_name: '1.6.8', draft: false, prerelease: false },
    { tag_name: '1.6.9', draft: false, prerelease: false },
    { tag_name: '1.6.10', draft: false, prerelease: false },
  ]
  const issues = [
    { title: issueTitleFor('1.6.8'), body: 'tracked by title', state: 'closed' },
    { title: 'Renamed issue', body: `notes\n${issueMarkerFor('1.6.9')}`, state: 'open' },
    { title: issueTitleFor('1.6.10'), body: issueMarkerFor('1.6.10'), pull_request: { url: 'https://example.invalid/pr/1' } },
  ]
  assert.equal(hasExistingIssueForVersion(issues, '1.6.8'), true)
  assert.equal(hasExistingIssueForVersion(issues, '1.6.9'), true)
  assert.equal(hasExistingIssueForVersion(issues, '1.6.10'), false)

  const watchPlan = makePlan({ mode: 'watch', baseline: '1.6.7', releases, issues })
  assert.deepEqual(watchPlan.map(item => item.version), ['1.6.10'])

  assert.throws(() => makePlan({ mode: 'watch', baseline: '1.6.7', target: '1.6.8', releases }))
  assert.throws(() => normalizeExactVersion('1.6.8; rm -rf /'))

  const auditLatest = makePlan({ mode: 'audit', baseline: VERIFIED_AGY_BASELINE, releases })
  assert.deepEqual(auditLatest.map(item => item.version), ['1.6.10'])

  const auditTarget = makePlan({ mode: 'audit', baseline: VERIFIED_AGY_BASELINE, target: 'v1.6.8', releases })
  assert.deepEqual(auditTarget.map(item => item.version), ['1.6.8'])
})

test('parseCliHelp and evaluateCliContracts detect missing required contracts and added/removed surface', () => {
  const rootHelp = parseCliHelp(`
Usage of agy:
  --add-dir    Add dir
  --effort     Effort
  --mode       Mode
  --model      Model
  --no-server  Standalone
  --sandbox    Sandbox
  --settings   Settings

Available subcommands:
  acp             Start ACP
  changelog       Show changelog
  conversations   Manage saved conversations
  login           Sign in
  server          Manage server
  update          Update CLI
  usage           Show usage
  new-feature     Brand new command
`)
  const acpHelp = parseCliHelp(`
Flags:
  --add-dir              Add dir
  --login                Login
  --new-acp-flag         New flag
  --process-per-session  Workers
  --sandbox              Sandbox
  --stdio                Stdio
`)
  const usageHelp = parseCliHelp(`
Flags:
  --help           Show help
  --json           Shorthand
  --output-format  Format
`)
  const convHelp = parseCliHelp(`
Available subcommands:
  list     List
  clean    Clean
  compact  Compact
`)
  const cleanHelp = parseCliHelp(`
Flags:
  --agent        Filter agent
  --dry-run      Dry run
  --hidden       Hidden roots
  --keep-recent  Keep recent
  --min-size     Min size
  --older-than   Older than
`)
  const okEval = evaluateCliContracts({
    root: rootHelp,
    acp: acpHelp,
    usage: usageHelp,
    conversations: convHelp,
    conversationsClean: cleanHelp,
  })
  assert.deepEqual(okEval.missing, [])
  assert.ok(okEval.surfaceDiff.rootSubcommands.added.includes('new-feature'))
  assert.ok(okEval.surfaceDiff.acpFlags.added.includes('--new-acp-flag'))

  const brokenEval = evaluateCliContracts({
    root: rootHelp,
    acp: { flags: ['--stdio'] },
    usage: usageHelp,
    conversations: convHelp,
    conversationsClean: cleanHelp,
  })
  assert.ok(brokenEval.missing.includes('acp-flag:--process-per-session'))
})

test('extractRelevantReleaseNotes groups plugin-relevant bullets by category', () => {
  const body = [
    '- Fixed `agy acp` session/fork returning stale config options.',
    '- Fixed `agy usage` remaining_fraction precision noise.',
    '- Fixed tool-approval symlink handling inside workspace.',
    '- Fixed unrelated Vim keybinding issue.',
  ].join('\n')
  const parsed = extractRelevantReleaseNotes(body)
  assert.equal(parsed.totalBullets, 4)
  assert.equal(parsed.matchedBullets, 3)
  assert.deepEqual(parsed.categories.map(c => c.id), ['acp', 'quota', 'approval'])
})

test('assessProbe and report classify verdicts, enforce read-only audit, and deduplicate created issues', async () => {
  const baseResult = {
    version: '1.6.8',
    probeError: null,
    assets: { found: [...EXPECTED_RELEASE_ASSETS], missing: [] },
    manifests: [{ platform: 'linux_amd64', ok: true, version: '1.6.8' }],
    archive: { ok: true, digestVerified: true, reason: '' },
    cli: {
      versionOk: true,
      parsedVersion: '1.6.8',
      versionReason: '',
      contracts: {
        missing: [],
        surfaceDiff: {
          rootSubcommands: { added: [], removed: [] },
          acpFlags: { added: [], removed: [] },
          usageFlags: { added: [], removed: [] },
          conversationsCleanFlags: { added: [], removed: [] },
        },
      },
    },
    releaseNotes: { totalBullets: 3, matchedBullets: 1, categories: [{ id: 'acp', label: 'ACP 协议与多会话', items: ['Fixed agy acp'], truncatedCount: 0 }] },
  }
  assert.equal(assessProbe('1.6.8', baseResult).severity, 'info')
  assert.equal(assessProbe('1.6.8', { ...baseResult, assets: { found: [], missing: ['agy_cli_linux_x64.tar.gz'] } }).severity, 'fail')
  assert.equal(assessProbe('1.6.8', { missing: true }).severity, 'warn')

  const issueBody = formatUpstreamIssueBody({
    release: { version: '1.6.8', tagName: '1.6.8', publishedAt: '2027-01-01T00:00:00Z', htmlUrl: 'https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.8' },
    baseline: VERIFIED_AGY_BASELINE,
    result: baseResult,
    verdict: assessProbe('1.6.8', baseResult),
  })
  assert.ok(issueBody.includes(issueMarkerFor('1.6.8')))
  assert.ok(issueBody.includes('VERIFIED_AGY_BASELINE'))
  assert.ok(BASELINE_CLI_SURFACE.acpFlags.includes('--process-per-session'))

  const created = []
  const summaries = []
  const planData = {
    mode: 'watch',
    baseline: '1.6.7',
    entries: [{ version: '1.6.8', tagName: '1.6.8', publishedAt: '2027-01-01T00:00:00Z', htmlUrl: 'https://example.invalid/1.6.8' }],
  }
  const dryOutcome = await report(planData, {
    publish: false,
    load: () => baseResult,
    createIssue: async payload => { created.push(payload); return { number: 1, html_url: 'https://example.invalid/issues/1' } },
    writeSummary: text => summaries.push(text),
  })
  assert.equal(dryOutcome.ok, true)
  assert.equal(created.length, 0, 'dry-run never creates issues')

  const pubOutcome = await report(planData, {
    publish: true,
    load: () => baseResult,
    github: { repo: 'gehennawu/dsh-acp-agy', token: 'fake' },
    listIssues: async () => [],
    resolveLabels: async () => ['enhancement'],
    createIssue: async payload => { created.push(payload); return { number: 42, html_url: 'https://example.invalid/issues/42' } },
    writeSummary: text => summaries.push(text),
  })
  assert.equal(pubOutcome.ok, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].title, issueTitleFor('1.6.8'))
  assert.deepEqual(created[0].labels, ['enhancement'])

  await assert.rejects(
    () => report({ ...planData, mode: 'audit' }, { publish: true, load: () => baseResult, writeSummary: () => {} }),
    /禁止写入 Issue/,
  )
})
