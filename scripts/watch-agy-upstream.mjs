/**
 * Antigravity CLI (`agy`) 上游新版本巡检脚本。
 *
 * GitHub Actions 三段式流水线：
 *   1. `plan`（只读）：查询 `google-antigravity/antigravity-cli` Releases，与已验证基线
 *      `VERIFIED_AGY_BASELINE` 比较，跳过已有追踪 Issue（含已关闭，排除 PR）的版本；
 *   2. `probe`（隔离无写权限）：逐版本核对发行包资产、校验插件自更新清单（`parseManifest`）、
 *      下载并流式解压 Linux x64 归档（`extractBinaryFromTarGz`），仅执行零登录、零请求的
 *      `--version` / `--help` 只读契约探针，并按插件关注域分类提取 Release Notes 摘要；
 *   3. `report`（仅正式 `watch` 巡检可写 Issue）：汇总结论表写入 Job Summary，并为尚未追踪
 *      的新版本创建去重 Issue；不自动修改基线，也不暴露 runner 路径或凭据。
 *
 * 严守仓库边界：不启动真实 ACP 会话、不发送模型提示词、不执行 `agy usage` 账号请求、
 * 不读取或写入任何登录凭据。
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseVersionOutput } from '../plugin/host/cli-info.js'
import {
  DEFAULT_MANIFEST_BASE_URL,
  MAX_ARCHIVE_BYTES,
  compareSemver,
  extractBinaryFromTarGz,
  parseManifest,
} from '../plugin/host/cli-update.js'

/** 当前插件已完成评估与适配的官方 Antigravity CLI 基线版本。 */
export const VERIFIED_AGY_BASELINE = '1.6.7'

/** 已处理但暂未推进完整基线的精确版本列表（必要时登记）。 */
export const HANDLED_AGY_RELEASES = Object.freeze([])

/** 上游官方 CLI 公开仓库。 */
export const UPSTREAM_REPO = 'google-antigravity/antigravity-cli'

/** GitHub Releases 列表拉取上限。 */
export const RELEASE_FETCH_LIMIT = 20

/** 单次 watch 最多探测的新版本数（避免极端积压拖长 CI）。 */
export const MAX_WATCH_VERSIONS = 5

/** 官方 Release 预期附带的 6 平台归档资产名。 */
export const EXPECTED_RELEASE_ASSETS = Object.freeze([
  'agy_cli_linux_x64.tar.gz',
  'agy_cli_linux_arm64.tar.gz',
  'agy_cli_mac_arm64.tar.gz',
  'agy_cli_mac_x64.tar.gz',
  'agy_cli_windows_x64.zip',
  'agy_cli_windows_arm64.zip',
])

/** 插件自更新通道覆盖的官方 manifest 平台键。 */
export const WATCHED_MANIFEST_PLATFORMS = Object.freeze([
  'linux_amd64',
  'linux_arm64',
  'darwin_amd64',
  'darwin_arm64',
])

/** 插件强依赖的只读 CLI 子命令与参数契约。 */
export const REQUIRED_CLI_CONTRACTS = Object.freeze({
  rootSubcommands: Object.freeze(['acp', 'usage', 'conversations', 'login', 'update', 'changelog', 'server']),
  rootFlags: Object.freeze(['--add-dir', '--mode', '--model', '--effort', '--no-server', '--sandbox', '--settings']),
  acpFlags: Object.freeze(['--process-per-session', '--add-dir', '--stdio', '--login', '--sandbox']),
  usageFlags: Object.freeze(['--output-format', '--json']),
  conversationsSubcommands: Object.freeze(['list', 'clean', 'compact']),
  conversationsCleanFlags: Object.freeze(['--dry-run', '--older-than', '--keep-recent', '--min-size', '--hidden', '--agent']),
})

/** 基线（1.6.7）已知 CLI 接口面，用于在报告中标出上游新增/移除的参数或子命令。 */
export const BASELINE_CLI_SURFACE = Object.freeze({
  rootSubcommands: Object.freeze([
    'acp', 'agent', 'agents', 'agentview', 'changelog', 'conversations', 'help', 'install',
    'login', 'logout', 'mcp', 'mic-serve', 'models', 'plugin', 'plugins', 'remote-control',
    'server', 'update', 'usage',
  ]),
  acpFlags: Object.freeze([
    '--add-dir', '--agent', '--app-data-dir', '--app_data_dir', '--cli_dir_name', '--cli_log_file',
    '--cloud_code_endpoint', '--dangerously-skip-permissions', '--disable-telemetry', '--disable_telemetry',
    '--gemini-dir', '--gemini_dir', '--help', '--ide-mcp-port', '--ide_mcp_port',
    '--include-default-customizations', '--is_google3_workspace', '--is_google_internal', '--log-file',
    '--login', '--override_user_agent_name', '--process-per-session', '--sandbox', '--stdio',
    '--use_stubby_auth', '--worker',
  ]),
  usageFlags: Object.freeze(['--help', '--json', '--output-format']),
  conversationsCleanFlags: Object.freeze([
    '--agent', '--dry-run', '--help', '--hidden', '--keep-recent', '--min-size', '--older-than', '--yes',
  ]),
})

/** Release Notes 中与 dsh-acp-agy 插件强相关的分类规则。 */
const RELEVANCE_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'acp',
    label: 'ACP 协议与多会话',
    pattern: /\bagy acp\b|\bacp\b|session\/(?:new|load|resume|list|fork|close|cancel|prompt|update|request_permission|set_config_option)|--process-per-session|elicitation|autoReview|steering|agent_message_chunk|agent_thought_chunk|tool_call/i,
  }),
  Object.freeze({
    id: 'quota',
    label: '额度、上下文与计费',
    pattern: /\bagy usage\b|\/usage\b|\/quota\b|remaining_fraction|useG1Credits|quota_bucket|AI credits|auto.?compact|AGY_CLI_AUTO_COMPACT/i,
  }),
  Object.freeze({
    id: 'approval',
    label: '权限、审批与子代理',
    pattern: /tool-approval|approval|permission|subagent|invoke_subagent|accept-edits|outside workspace|symlink|junction|worktree/i,
  }),
  Object.freeze({
    id: 'auth',
    label: '认证、API Key 与 Gateway',
    pattern: /GEMINI_API_KEY|gateway|authenticate|acp-auth-state|Application Default Credentials|\bADC\b|AGY_ADC_AUTH|OAuth|agy login|logout/i,
  }),
  Object.freeze({
    id: 'cli',
    label: '报错文案、附件与清理/更新',
    pattern: /content safety|not available in your location|conversations (?:clean|list|compact)|--no-server|agy update|auto-update|AGY_CLI_DISABLE_AUTO_UPDATE|\.heic|\.heif|0xC0000374/i,
  }),
])

const SEMVER_EXACT_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/
const HTTP_TIMEOUT_MS = 20_000
const DOWNLOAD_TIMEOUT_MS = 180_000
const HELP_TIMEOUT_MS = 15_000
const MAX_HIGHLIGHTS_PER_CATEGORY = 6
const MAX_BULLET_CHARS = 280
const MAX_ISSUE_BODY_CHARS = 58_000

const env = process.env

function summary(text) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`)
  else console.log(text)
}

/**
 * Validate and normalize an exact Antigravity CLI semver string (strips optional leading `v`).
 * @param {unknown} value - candidate version or tag.
 * @returns {string} canonical semver string without leading `v`.
 */
export function normalizeExactVersion(value) {
  const raw = String(value ?? '').trim()
  if (raw.length === 0 || raw.length > 80) {
    throw new Error('需要精确 agy CLI 版本，例如 1.6.7')
  }
  const match = SEMVER_EXACT_RE.exec(raw)
  if (match === null) {
    throw new Error(`非法版本号格式：${raw}`)
  }
  return match[1]
}

export function issueMarkerFor(version) {
  return `<!-- agy-upstream-watch:${normalizeExactVersion(version)} -->`
}

export function issueTitleFor(version) {
  return `[agy CLI 上游] 发现新版本 ${normalizeExactVersion(version)}`
}

/**
 * Check whether an existing repository issue (open or closed, excluding PRs) already tracks `version`.
 * @param {unknown} issues - GitHub issues array.
 * @param {string} version - target CLI version.
 * @returns {boolean} true if already tracked.
 */
export function hasExistingIssueForVersion(issues, version) {
  if (!Array.isArray(issues)) return false
  const marker = issueMarkerFor(version)
  const expectedTitle = issueTitleFor(version)
  return issues.some(item => {
    if (!item || typeof item !== 'object' || item.pull_request) return false
    if (item.title === expectedTitle) return true
    return typeof item.body === 'string' && item.body.includes(marker)
  })
}

/**
 * Filter GitHub releases strictly newer than `baseline` (excluding drafts and prereleases by default).
 * @param {{releases: unknown[], baseline?: string, includePrerelease?: boolean, maxCount?: number}} options
 * @returns {Array<{version: string, tagName: string, name: string, publishedAt: string | null, htmlUrl: string, prerelease: boolean}>}
 */
export function findNewerAgyReleases({
  releases,
  baseline: override,
  includePrerelease = false,
  maxCount = MAX_WATCH_VERSIONS,
}) {
  if (!Array.isArray(releases)) return []
  const baseline = normalizeExactVersion(override ?? VERIFIED_AGY_BASELINE)
  const byVersion = new Map()
  for (const item of releases) {
    if (!item || typeof item !== 'object' || item.draft === true) continue
    if (!includePrerelease && item.prerelease === true) continue
    const tagName = typeof item.tag_name === 'string' ? item.tag_name.trim() : ''
    let version
    try {
      version = normalizeExactVersion(tagName)
    } catch {
      continue
    }
    const cmp = compareSemver(version, baseline)
    if (cmp === null || cmp <= 0) continue
    if (!override && HANDLED_AGY_RELEASES.includes(version)) continue
    if (!byVersion.has(version)) {
      byVersion.set(version, {
        version,
        tagName,
        name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name.replace(/[\r\n]+/g, ' ').trim() : tagName,
        publishedAt: typeof item.published_at === 'string' ? item.published_at : null,
        htmlUrl: typeof item.html_url === 'string' ? item.html_url : `https://github.com/${UPSTREAM_REPO}/releases/tag/${tagName}`,
        prerelease: item.prerelease === true,
      })
    }
  }
  return [...byVersion.values()]
    .sort((a, b) => compareSemver(b.version, a.version))
    .slice(0, maxCount)
}

/**
 * Build the execution plan for `watch` or `audit` mode.
 * @param {{mode: string, baseline?: string, target?: string, releases?: unknown[], issues?: unknown[]}} options
 * @returns {Array<{version: string, tagName: string, name: string, publishedAt: string | null, htmlUrl: string, prerelease: boolean, source: string}>}
 */
export function makePlan({ mode, baseline, target, releases = [], issues = [] }) {
  normalizeExactVersion(baseline ?? VERIFIED_AGY_BASELINE)
  if (mode === 'watch') {
    if (target) throw new Error('指定目标版本请使用 audit 模式')
    return findNewerAgyReleases({ releases, baseline })
      .filter(entry => !hasExistingIssueForVersion(issues, entry.version))
      .map(entry => ({ ...entry, source: 'upstream-release' }))
  }
  if (mode !== 'audit') throw new Error(`未知巡检模式：${mode}`)
  if (target) {
    const version = normalizeExactVersion(target)
    const matched = Array.isArray(releases)
      ? releases.find(item => item && !item.draft && (() => {
        try { return normalizeExactVersion(item.tag_name) === version } catch { return false }
      })())
      : null
    const tagName = typeof matched?.tag_name === 'string' ? matched.tag_name : version
    return [{
      version,
      tagName,
      name: typeof matched?.name === 'string' && matched.name.trim() !== '' ? matched.name.trim() : tagName,
      publishedAt: typeof matched?.published_at === 'string' ? matched.published_at : null,
      htmlUrl: typeof matched?.html_url === 'string' ? matched.html_url : `https://github.com/${UPSTREAM_REPO}/releases/tag/${tagName}`,
      prerelease: matched?.prerelease === true,
      source: 'manual-audit',
    }]
  }
  const latestStable = (Array.isArray(releases) ? releases : [])
    .filter(item => item && typeof item === 'object' && item.draft !== true && item.prerelease !== true)
    .map(item => {
      try {
        return {
          version: normalizeExactVersion(item.tag_name),
          tagName: String(item.tag_name).trim(),
          name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : String(item.tag_name).trim(),
          publishedAt: typeof item.published_at === 'string' ? item.published_at : null,
          htmlUrl: typeof item.html_url === 'string' ? item.html_url : `https://github.com/${UPSTREAM_REPO}/releases/tag/${item.tag_name}`,
          prerelease: false,
          source: 'scheduled-audit',
        }
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .sort((a, b) => compareSemver(b.version, a.version))[0]
  return latestStable ? [latestStable] : []
}

/**
 * Parse long CLI flags (`--foo`) and subcommands from `agy ... --help` output.
 * @param {string} helpText - stdout/stderr from `--help`.
 * @returns {{flags: string[], subcommands: string[]}} sorted unique flags and subcommands.
 */
export function parseCliHelp(helpText) {
  const flags = new Set()
  const subcommands = new Set()
  let section = 'none'
  for (const rawLine of String(helpText ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (/^(?:Available subcommands|Subcommands):$/i.test(trimmed)) {
      section = 'subcommands'
      continue
    }
    if (/^(?:Flags|Usage of agy):$/i.test(trimmed)) {
      section = 'flags'
      continue
    }
    if (trimmed === '' && section !== 'none') {
      section = 'none'
      continue
    }
    const flagMatch = /^\s+(?:-[a-zA-Z],\s*)?(--[a-zA-Z0-9][a-zA-Z0-9_-]*)\b/.exec(rawLine)
    if (flagMatch !== null) {
      flags.add(flagMatch[1])
      continue
    }
    if (section === 'subcommands') {
      const cmdMatch = /^\s+([a-z][a-z0-9-]*)\s{2,}/.exec(rawLine)
      if (cmdMatch !== null) subcommands.add(cmdMatch[1])
    }
  }
  return {
    flags: [...flags].sort(),
    subcommands: [...subcommands].sort(),
  }
}

/**
 * Compute added and removed items between a baseline list and an observed list.
 * @param {readonly string[]} baseline
 * @param {readonly string[]} observed
 * @returns {{added: string[], removed: string[]}}
 */
export function diffStringList(baseline, observed) {
  const baseSet = new Set(baseline)
  const obsSet = new Set(observed)
  return {
    added: [...obsSet].filter(item => !baseSet.has(item)).sort(),
    removed: [...baseSet].filter(item => !obsSet.has(item)).sort(),
  }
}

/**
 * Check required CLI contracts and surface diffs against the observed `--help` outputs.
 * @param {{root: {flags: string[], subcommands: string[]}, acp: {flags: string[]}, usage: {flags: string[]}, conversations: {subcommands: string[]}, conversationsClean: {flags: string[]}}} help
 * @returns {{missing: string[], surfaceDiff: Record<string, {added: string[], removed: string[]}>}}
 */
export function evaluateCliContracts(help) {
  const missing = []
  const check = (prefix, expected, actual) => {
    const actualSet = new Set(actual)
    for (const item of expected) {
      if (!actualSet.has(item)) missing.push(`${prefix}:${item}`)
    }
  }
  check('root-subcommand', REQUIRED_CLI_CONTRACTS.rootSubcommands, help.root?.subcommands ?? [])
  check('root-flag', REQUIRED_CLI_CONTRACTS.rootFlags, help.root?.flags ?? [])
  check('acp-flag', REQUIRED_CLI_CONTRACTS.acpFlags, help.acp?.flags ?? [])
  check('usage-flag', REQUIRED_CLI_CONTRACTS.usageFlags, help.usage?.flags ?? [])
  check('conversations-subcommand', REQUIRED_CLI_CONTRACTS.conversationsSubcommands, help.conversations?.subcommands ?? [])
  check('conversations-clean-flag', REQUIRED_CLI_CONTRACTS.conversationsCleanFlags, help.conversationsClean?.flags ?? [])

  const surfaceDiff = {
    rootSubcommands: diffStringList(BASELINE_CLI_SURFACE.rootSubcommands, help.root?.subcommands ?? []),
    acpFlags: diffStringList(BASELINE_CLI_SURFACE.acpFlags, help.acp?.flags ?? []),
    usageFlags: diffStringList(BASELINE_CLI_SURFACE.usageFlags, help.usage?.flags ?? []),
    conversationsCleanFlags: diffStringList(BASELINE_CLI_SURFACE.conversationsCleanFlags, help.conversationsClean?.flags ?? []),
  }
  return { missing, surfaceDiff }
}

/**
 * Extract plugin-relevant bullets from upstream Markdown release notes.
 * @param {string} body - raw GitHub release body.
 * @returns {{totalBullets: number, matchedBullets: number, categories: Array<{id: string, label: string, items: string[], truncatedCount: number}>}}
 */
export function extractRelevantReleaseNotes(body) {
  const rawLines = String(body ?? '').replace(/\r\n?/g, '\n').split('\n')
  const bullets = []
  for (const line of rawLines) {
    const match = /^\s*(?:[-*·•])\s+(.+?)\s*$/.exec(line)
    if (match !== null) {
      const cleaned = match[1].replace(/\s+/g, ' ').trim()
      if (cleaned !== '') bullets.push(cleaned)
    }
  }
  const bucketMap = new Map(RELEVANCE_CATEGORIES.map(cat => [cat.id, { id: cat.id, label: cat.label, items: [], truncatedCount: 0 }]))
  let matchedBullets = 0
  for (const bullet of bullets) {
    let matched = false
    for (const cat of RELEVANCE_CATEGORIES) {
      if (cat.pattern.test(bullet)) {
        matched = true
        const bucket = bucketMap.get(cat.id)
        if (bucket.items.length < MAX_HIGHLIGHTS_PER_CATEGORY) {
          bucket.items.push(bullet.length <= MAX_BULLET_CHARS ? bullet : `${bullet.slice(0, MAX_BULLET_CHARS - 1)}…`)
        } else {
          bucket.truncatedCount += 1
        }
      }
    }
    if (matched) matchedBullets += 1
  }
  const categories = [...bucketMap.values()].filter(cat => cat.items.length > 0)
  return { totalBullets: bullets.length, matchedBullets, categories }
}

/**
 * Assess one probe report and produce a clear status verdict.
 * @param {string} version - probed CLI version.
 * @param {object | null} result - probe JSON object (or `{ missing: true }`).
 * @returns {{label: string, failed: boolean, severity: 'ok' | 'info' | 'warn' | 'fail', reason: string}}
 */
export function assessProbe(version, result) {
  if (!result || result.missing) {
    return { label: '🟠 需要复核', failed: true, severity: 'warn', reason: '探测产物缺失或格式不正确' }
  }
  if (result.probeError) {
    return { label: '🔴 探测失败', failed: true, severity: 'fail', reason: result.probeError }
  }
  const missingAssets = Array.isArray(result.assets?.missing) ? result.assets.missing : []
  if (missingAssets.length > 0) {
    return { label: '🔴 发行资产缺失', failed: true, severity: 'fail', reason: `缺少预期发行包：${missingAssets.join(', ')}` }
  }
  if (result.archive?.ok !== true) {
    return { label: '🔴 归档解压失败', failed: true, severity: 'fail', reason: result.archive?.reason || '插件自更新解压器无法提取二进制' }
  }
  if (result.cli?.versionOk !== true) {
    return { label: '🔴 版本解析失败', failed: true, severity: 'fail', reason: result.cli?.versionReason || '--version 输出与预期版本不一致' }
  }
  const missingContracts = Array.isArray(result.cli?.contracts?.missing) ? result.cli.contracts.missing : []
  if (missingContracts.length > 0) {
    return { label: '🔴 CLI 契约破损', failed: true, severity: 'fail', reason: `缺失关键命令或参数：${missingContracts.join(', ')}` }
  }
  const invalidManifests = Array.isArray(result.manifests)
    ? result.manifests.filter(item => item.ok !== true)
    : []
  if (invalidManifests.length > 0) {
    return { label: '🟠 自更新清单异常', failed: true, severity: 'warn', reason: `清单校验异常：${invalidManifests.map(i => i.platform).join(', ')}` }
  }
  const surfaceDiff = result.cli?.contracts?.surfaceDiff ?? {}
  const hasSurfaceChange = Object.values(surfaceDiff).some(
    diff => (diff?.added?.length ?? 0) > 0 || (diff?.removed?.length ?? 0) > 0,
  )
  const relevantCount = result.releaseNotes?.matchedBullets ?? 0
  if (hasSurfaceChange || relevantCount > 0) {
    return {
      label: '🔵 契约通过 · 有关注变更',
      failed: false,
      severity: 'info',
      reason: `所有只读契约通过；命中 ${relevantCount} 条插件相关发布说明${hasSurfaceChange ? '，且检测到 CLI 接口增删' : ''}`,
    }
  }
  return { label: '🟢 契约通过', failed: false, severity: 'ok', reason: '发行资产、自更新清单、解压器与只读 CLI 契约均通过' }
}

/**
 * Render the Markdown body for a tracking issue or Step Summary details section.
 * @param {{release: object, baseline: string, result: object, verdict: object, runUrl?: string, checksOnly?: boolean}} info
 * @returns {string} bounded Markdown document.
 */
export function formatUpstreamIssueBody({ release, baseline, result, verdict, runUrl = '', checksOnly = false }) {
  const version = normalizeExactVersion(release.version)
  const lines = []
  if (!checksOnly) {
    lines.push(issueMarkerFor(version))
    lines.push('')
    lines.push(`检测到 Antigravity CLI 上游发布新版本 **\`${version}\`**（当前已验证基线：\`${baseline}\`）。`)
    lines.push('')
  }
  lines.push(`- **巡检结论**：${verdict.label} — ${verdict.reason}`)
  if (release.publishedAt) lines.push(`- **发布时间**：\`${release.publishedAt}\``)
  if (release.htmlUrl) lines.push(`- **上游 Release**：${release.htmlUrl}`)
  lines.push(`- **提交对比**：https://github.com/${UPSTREAM_REPO}/compare/${baseline}...${release.tagName || version}`)
  if (runUrl) lines.push(`- **Actions 运行记录**：${runUrl}`)
  lines.push('')

  lines.push('### 只读契约预检')
  lines.push('')
  lines.push('| 检查项 | 结果 | 说明 |')
  lines.push('|---|---|---|')
  const assetCount = result?.assets?.found?.length ?? 0
  const assetMissing = result?.assets?.missing ?? []
  lines.push(`| 发行包资产（6 平台） | ${assetMissing.length === 0 ? '通过' : '失败'} | 已核对 ${assetCount}/${EXPECTED_RELEASE_ASSETS.length}${assetMissing.length ? `（缺：${assetMissing.join(', ')}）` : ''} |`)
  const manifestSummary = Array.isArray(result?.manifests) && result.manifests.length > 0
    ? result.manifests.map(m => `${m.platform}:${m.ok ? m.version : 'error'}`).join(', ')
    : '未检查'
  const manifestsOk = Array.isArray(result?.manifests) && result.manifests.length > 0 && result.manifests.every(m => m.ok)
  lines.push(`| 自更新 Manifest 校验 | ${manifestsOk ? '通过' : '需复核'} | ${manifestSummary} |`)
  lines.push(`| 插件流式解压（linux_x64） | ${result?.archive?.ok ? '通过' : '失败'} | ${result?.archive?.digestVerified ? 'SHA-256 校验通过' : (result?.archive?.reason || '已提取二进制')} |`)
  lines.push(`| \`agy --version\` 解析 | ${result?.cli?.versionOk ? '通过' : '失败'} | 解析结果：\`${result?.cli?.parsedVersion ?? 'null'}\` |`)
  const missingContracts = result?.cli?.contracts?.missing ?? []
  lines.push(`| 核心 CLI 参数契约 | ${missingContracts.length === 0 ? '通过' : '失败'} | ${missingContracts.length === 0 ? '全部必备子命令与参数存在' : `缺失：${missingContracts.join(', ')}`} |`)
  lines.push('')

  const surfaceDiff = result?.cli?.contracts?.surfaceDiff ?? {}
  const diffLines = []
  const labels = {
    rootSubcommands: '根子命令',
    acpFlags: '`agy acp` 参数',
    usageFlags: '`agy usage` 参数',
    conversationsCleanFlags: '`agy conversations clean` 参数',
  }
  for (const [key, title] of Object.entries(labels)) {
    const added = surfaceDiff[key]?.added ?? []
    const removed = surfaceDiff[key]?.removed ?? []
    if (added.length === 0 && removed.length === 0) continue
    const parts = []
    if (added.length > 0) parts.push(`新增 ${added.map(x => `\`${x}\``).join(', ')}`)
    if (removed.length > 0) parts.push(`移除 ${removed.map(x => `\`${x}\``).join(', ')}`)
    diffLines.push(`- **${title}**：${parts.join('；')}`)
  }
  if (diffLines.length > 0) {
    lines.push('### CLI 接口面变化（对比基线）')
    lines.push('')
    lines.push(...diffLines)
    lines.push('')
  }

  const categories = result?.releaseNotes?.categories ?? []
  if (categories.length > 0) {
    lines.push(`### 与本插件相关的发布说明摘要（命中 ${result.releaseNotes.matchedBullets} / ${result.releaseNotes.totalBullets} 条）`)
    lines.push('')
    for (const cat of categories) {
      lines.push(`#### ${cat.label}`)
      for (const item of cat.items) lines.push(`- ${item}`)
      if (cat.truncatedCount > 0) lines.push(`- _（其余 ${cat.truncatedCount} 条见上游完整 Release Notes）_`)
      lines.push('')
    }
  } else {
    lines.push('### 发布说明摘要')
    lines.push('')
    lines.push(`本版本共 ${result?.releaseNotes?.totalBullets ?? 0} 条变更，未命中 ACP / 额度 / 审批 / 认证等高相关关键词；仍建议人工快速扫读上游 Release Notes。`)
    lines.push('')
  }

  if (!checksOnly) {
    lines.push('### 人工复核清单')
    lines.push('')
    lines.push('- [ ] 通读上游 Release Notes，评估 ACP 协议、错误文案、审批或额度接口是否需要适配')
    lines.push('- [ ] 若有代码/文案/命令参考改动，在 `plugin/` 跑通 `npm run build && npm test`')
    lines.push(`- [ ] 适配或确认无需改动后，将 \`scripts/watch-agy-upstream.mjs\` 中的 \`VERIFIED_AGY_BASELINE\` 推进至 \`${version}\`（并同步 \`BASELINE_CLI_SURFACE\` 如有新参数）`)
  }

  const body = lines.join('\n').trim()
  return body.length <= MAX_ISSUE_BODY_CHARS ? body : `${body.slice(0, MAX_ISSUE_BODY_CHARS - 20)}\n\n...(truncated)`
}

async function fetchJson(url, { token, timeoutMs = HTTP_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'dsh-acp-agy-upstream-watch',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  try {
    const response = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${new URL(url).pathname}`)
    }
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchUpstreamReleases({ token, limit = RELEASE_FETCH_LIMIT, fetchImpl = globalThis.fetch } = {}) {
  const url = `https://api.github.com/repos/${UPSTREAM_REPO}/releases?per_page=${limit}`
  return await fetchJson(url, { token, fetchImpl })
}

export async function fetchUpstreamReleaseByTag(tag, { token, fetchImpl = globalThis.fetch } = {}) {
  const safeTag = encodeURIComponent(tag)
  const url = `https://api.github.com/repos/${UPSTREAM_REPO}/releases/tags/${safeTag}`
  return await fetchJson(url, { token, fetchImpl })
}

export async function listAllRepoIssues({ repo, token, fetchImpl = globalThis.fetch }) {
  if (!repo) return []
  const all = []
  for (let page = 1; page <= 10; page += 1) {
    const url = `https://api.github.com/repos/${repo}/issues?state=all&per_page=100&page=${page}`
    const batch = await fetchJson(url, { token, fetchImpl })
    if (!Array.isArray(batch) || batch.length === 0) break
    all.push(...batch)
    if (batch.length < 100) break
  }
  return all
}

export async function resolveOptionalTriageLabels({ repo, token, failed = false, fetchImpl = globalThis.fetch }) {
  if (!repo) return []
  try {
    const existing = await fetchJson(`https://api.github.com/repos/${repo}/labels?per_page=100`, { token, fetchImpl })
    const names = new Set(Array.isArray(existing) ? existing.map(item => item?.name).filter(Boolean) : [])
    const labels = []
    if (names.has('upstream')) labels.push('upstream')
    if (failed && names.has('bug')) labels.push('bug')
    else if (!failed && names.has('enhancement')) labels.push('enhancement')
    return labels
  } catch {
    return []
  }
}

export async function createRepoIssue({ repo, token, title, body, labels = [], fetchImpl = globalThis.fetch }) {
  if (!repo || !token) throw new Error('缺少 GITHUB_REPOSITORY 或 GITHUB_TOKEN，无法创建 Issue')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS)
  timer.unref?.()
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/issues`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'dsh-acp-agy-upstream-watch',
      },
      body: JSON.stringify({ title, body, ...(labels.length > 0 ? { labels } : {}) }),
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`创建 Issue 失败：HTTP ${response.status}`)
    }
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

async function checkUpdaterManifests({ fetchImpl = globalThis.fetch } = {}) {
  const results = []
  for (const platform of WATCHED_MANIFEST_PLATFORMS) {
    const url = `${DEFAULT_MANIFEST_BASE_URL}/${platform}.json`
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS)
      timer.unref?.()
      let payload
      try {
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: { Accept: 'application/json', 'User-Agent': 'dsh-acp-agy-upstream-watch' },
          signal: controller.signal,
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        payload = await res.json()
      } finally {
        clearTimeout(timer)
      }
      const parsed = parseManifest(payload)
      results.push({ platform, ok: true, version: parsed.version })
    } catch {
      results.push({ platform, ok: false, version: null })
    }
  }
  return results
}

async function downloadFileWithSha256(url, destPath, { expectedSha256 = null, fetchImpl = globalThis.fetch } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  timer.unref?.()
  const hash = createHash('sha256')
  let total = 0
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { 'User-Agent': 'dsh-acp-agy-upstream-watch' },
      redirect: 'follow',
      signal: controller.signal,
    })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
    const out = createWriteStream(destPath)
    try {
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.length
        if (total > MAX_ARCHIVE_BYTES) throw new Error('归档大小超出插件允许上限')
        hash.update(buf)
        if (!out.write(buf)) {
          await new Promise(resolveDrain => out.once('drain', resolveDrain))
        }
      }
      await new Promise((resolveEnd, rejectEnd) => {
        out.once('error', rejectEnd)
        out.once('close', resolveEnd)
        out.end()
      })
    } catch (error) {
      out.destroy()
      throw error
    }
    const actualSha256 = hash.digest('hex')
    if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
      throw new Error('下载归档 SHA-256 与 GitHub Release 摘要不一致')
    }
    return { bytes: total, sha256: actualSha256, digestVerified: Boolean(expectedSha256) }
  } finally {
    clearTimeout(timer)
  }
}

function runIsolatedCliCommand(binaryPath, args, sandboxHome) {
  return new Promise((resolveCmd, rejectCmd) => {
    execFile(
      binaryPath,
      args,
      {
        cwd: sandboxHome,
        timeout: HELP_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          HOME: sandboxHome,
          XDG_CONFIG_HOME: join(sandboxHome, '.config'),
          XDG_CACHE_HOME: join(sandboxHome, '.cache'),
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
          NO_COLOR: '1',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectCmd(new Error(`执行 ${args.join(' ')} 失败（exit ${error.code ?? 'signal'}）`))
          return
        }
        resolveCmd({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

async function plan() {
  const mode = env.MODE || 'watch'
  const override = env.BASELINE?.trim() || undefined
  const baseline = normalizeExactVersion(override ?? VERIFIED_AGY_BASELINE)
  const target = env.TARGET?.trim() || ''
  const github = { repo: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN }
  const releases = await fetchUpstreamReleases({ token: github.token })
  if (!Array.isArray(releases) || releases.length === 0) {
    throw new Error('未能从上游 GitHub API 获取 Release 列表')
  }
  const publish = mode === 'watch' && env.PUBLISH === 'true'
  let entries = makePlan({ mode, baseline: override, target, releases })
  const found = entries.length
  if (publish && found > 0) {
    const issues = await listAllRepoIssues(github)
    entries = makePlan({ mode, baseline: override, target, releases, issues })
  }
  const data = { baseline, mode, entries }
  const outputs = {
    plan: JSON.stringify(data),
    versions: JSON.stringify(entries.map(item => item.version)),
    publish: String(publish),
  }
  if (env.GITHUB_OUTPUT) {
    for (const [key, value] of Object.entries(outputs)) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
  }
  const latestStable = releases.find(r => r && !r.draft && !r.prerelease)?.tag_name ?? '-'
  summary(
    `## Antigravity CLI ${mode === 'watch' ? '上游巡检' : '只读契约审计'} · ${publish ? '自动开单' : '只读'}\n\n` +
    `已验证基线：\`${baseline}\` · 上游最新正式版：\`${latestStable}\` · 已追踪跳过 ${found - entries.length} · 待探测 ${entries.length}`,
  )
}

export async function probe(rawVersion) {
  const version = normalizeExactVersion(rawVersion)
  const token = env.GITHUB_TOKEN
  const result = {
    version,
    probeError: null,
    assets: { found: [], missing: [] },
    manifests: [],
    archive: { ok: false, digestVerified: false, reason: '' },
    cli: { versionOk: false, parsedVersion: null, versionReason: '', contracts: null },
    releaseNotes: { totalBullets: 0, matchedBullets: 0, categories: [] },
  }
  let workDir = null
  try {
    let release
    try {
      release = await fetchUpstreamReleaseByTag(version, { token })
    } catch {
      release = await fetchUpstreamReleaseByTag(`v${version}`, { token })
    }
    const assets = Array.isArray(release.assets) ? release.assets : []
    const assetByName = new Map(assets.filter(a => typeof a?.name === 'string').map(a => [a.name, a]))
    result.assets.found = EXPECTED_RELEASE_ASSETS.filter(name => assetByName.has(name))
    result.assets.missing = EXPECTED_RELEASE_ASSETS.filter(name => !assetByName.has(name))
    result.releaseNotes = extractRelevantReleaseNotes(release.body ?? '')
    result.manifests = await checkUpdaterManifests()

    const linuxAsset = assetByName.get('agy_cli_linux_x64.tar.gz')
    const expectedDownloadPrefix = `https://github.com/${UPSTREAM_REPO}/releases/download/`
    if (!linuxAsset || typeof linuxAsset.browser_download_url !== 'string' || !linuxAsset.browser_download_url.startsWith(expectedDownloadPrefix)) {
      result.archive = { ok: false, digestVerified: false, reason: '缺少或非预期的 agy_cli_linux_x64.tar.gz 下载链接' }
    } else {
      workDir = mkdtempSync(join(tmpdir(), 'agy-watch-'))
      const sandboxHome = join(workDir, 'home')
      mkdirSync(sandboxHome, { recursive: true })
      const archivePath = join(workDir, 'agy_cli_linux_x64.tar.gz')
      const binaryPath = join(workDir, 'agy')
      const digestMatch = typeof linuxAsset.digest === 'string' ? /^sha256:([0-9a-f]{64})$/i.exec(linuxAsset.digest.trim()) : null
      const dl = await downloadFileWithSha256(linuxAsset.browser_download_url, archivePath, {
        expectedSha256: digestMatch ? digestMatch[1] : null,
      })
      await extractBinaryFromTarGz(archivePath, binaryPath)
      chmodSync(binaryPath, 0o755)
      result.archive = { ok: true, digestVerified: dl.digestVerified, reason: '' }

      const verOut = await runIsolatedCliCommand(binaryPath, ['--version'], sandboxHome)
      const parsedVersion = parseVersionOutput(verOut.stdout)
      result.cli.parsedVersion = parsedVersion
      result.cli.versionOk = parsedVersion === version
      if (!result.cli.versionOk) {
        result.cli.versionReason = `预期 ${version}，实际解析 ${parsedVersion ?? 'null'}`
      }

      const [rootHelp, acpHelp, usageHelp, convHelp, cleanHelp] = await Promise.all([
        runIsolatedCliCommand(binaryPath, ['--help'], sandboxHome),
        runIsolatedCliCommand(binaryPath, ['acp', '--help'], sandboxHome),
        runIsolatedCliCommand(binaryPath, ['usage', '--help'], sandboxHome),
        runIsolatedCliCommand(binaryPath, ['conversations', '--help'], sandboxHome),
        runIsolatedCliCommand(binaryPath, ['conversations', 'clean', '--help'], sandboxHome),
      ])
      result.cli.contracts = evaluateCliContracts({
        root: parseCliHelp(rootHelp.stdout || rootHelp.stderr),
        acp: parseCliHelp(acpHelp.stdout || acpHelp.stderr),
        usage: parseCliHelp(usageHelp.stdout || usageHelp.stderr),
        conversations: parseCliHelp(convHelp.stdout || convHelp.stderr),
        conversationsClean: parseCliHelp(cleanHelp.stdout || cleanHelp.stderr),
      })
    }
  } catch (error) {
    result.probeError = error instanceof Error ? error.message : '探测过程出现异常'
  } finally {
    if (workDir) {
      try { rmSync(workDir, { recursive: true, force: true }) } catch {}
    }
  }
  writeFileSync(`probe-agy-${version}.json`, JSON.stringify(result, null, 2))
  return result
}

function readProbeFile(version) {
  const path = join('reports', `probe-agy-${version}.json`)
  if (!existsSync(path)) return { missing: true }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { missing: true }
  }
}

export async function report(
  planData,
  {
    publish = false,
    load = readProbeFile,
    github = { repo: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN },
    runUrl = env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `https://github.com/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : '',
    listIssues = listAllRepoIssues,
    resolveLabels = resolveOptionalTriageLabels,
    createIssue = createRepoIssue,
    writeSummary = summary,
  } = {},
) {
  const { mode, entries = [], baseline } = planData
  if (publish && mode !== 'watch') throw new Error('audit 模式禁止写入 Issue')
  const existingIssues = publish ? await listIssues(github) : []
  let failed = false
  const rows = [
    '## Antigravity CLI 上游巡检汇总',
    '',
    '| 版本 | 资产 | 自更新清单 | 解压与版本 | 核心契约 | 相关变更 | 结论 |',
    '|---|---|---|---|---|---|---|',
  ]
  const details = []
  const createdIssues = []

  for (const release of entries) {
    const version = normalizeExactVersion(release.version)
    const result = load(version)
    const verdict = assessProbe(version, result)
    failed ||= verdict.failed
    const assetsText = result?.missing ? '—' : `${result.assets?.found?.length ?? 0}/${EXPECTED_RELEASE_ASSETS.length}`
    const manifestText = result?.missing || !Array.isArray(result.manifests)
      ? '—'
      : `${result.manifests.filter(m => m.ok).length}/${result.manifests.length}`
    const archiveVerText = result?.missing
      ? '—'
      : (result.archive?.ok && result.cli?.versionOk ? '通过' : '失败')
    const contractText = result?.missing || !result.cli?.contracts
      ? '—'
      : (result.cli.contracts.missing.length === 0 ? '通过' : `缺 ${result.cli.contracts.missing.length}`)
    const notesText = result?.missing
      ? '—'
      : `${result.releaseNotes?.matchedBullets ?? 0}/${result.releaseNotes?.totalBullets ?? 0}`
    rows.push(`| ${version} | ${assetsText} | ${manifestText} | ${archiveVerText} | ${contractText} | ${notesText} | ${verdict.label} |`)

    const info = { release, baseline, result, verdict, runUrl }
    if (mode === 'watch' && publish && !hasExistingIssueForVersion(existingIssues, version)) {
      const labels = await resolveLabels({ ...github, failed: verdict.failed })
      const created = await createIssue({
        ...github,
        title: issueTitleFor(version),
        body: formatUpstreamIssueBody(info),
        labels,
      })
      createdIssues.push(created)
      existingIssues.push({ title: issueTitleFor(version), body: issueMarkerFor(version) })
      details.push(`已创建追踪 Issue：[#${created.number}](${created.html_url})`)
    }
    details.push(`<details><summary>${version} · 巡检详情</summary>\n\n${formatUpstreamIssueBody({ ...info, checksOnly: true })}\n\n</details>`)
  }

  writeSummary(
    `${rows.join('\n')}\n\n` +
    '🔵 表示契约通过但命中了插件关注域变更或 CLI 参数增删，建议人工评估是否适配；🟠/🔴 会使汇总任务失败；脚本永不自动修改基线。\n\n' +
    details.join('\n\n'),
  )
  return { ok: !failed, createdIssues }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  switch (process.argv[2]) {
    case 'plan':
      await plan()
      break
    case 'probe':
      await probe(env.VERSION)
      break
    case 'report': {
      const outcome = await report(JSON.parse(env.PLAN), { publish: env.PUBLISH === 'true' })
      if (!outcome.ok) process.exitCode = 1
      break
    }
    default:
      throw new Error('用法：node scripts/watch-agy-upstream.mjs <plan|probe|report>')
  }
}
